#!/usr/bin/env node

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
    readFileSync, readdirSync, readlinkSync, realpathSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const projectRoot = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const require = createRequire(import.meta.url);
const npmCli = process.env.npm_execpath;
const manifest = JSON.parse(readFileSync(path.join(projectRoot, "package.json"), "utf8"));
const archiveName = `${manifest.name.replace(/^@/, "").replace("/", "-")}-${manifest.version}.tgz`;
const testRoot = mkdtempSync(path.join(tmpdir(), "sn-publisher-test-"));
const checkout = path.join(testRoot, "checkout");
const outputRoot = path.join(testRoot, "artifacts");
const statePath = path.join(checkout, ".sn-pack-state");
let phase = "preflight";
let logFile;
let server;
let receivedPublication;
let registryError;
const readJson = filename => JSON.parse(readFileSync(filename, "utf8"));
const sha256 = value => createHash("sha256").update(value).digest("hex");
const inventory = directory => {
    const entries = {};
    const walk = location => {
        for (const entry of readdirSync(location, { withFileTypes: true })) {
            const filename = path.join(location, entry.name);
            const relative = path.relative(directory, filename).split(path.sep).join("/");
            if (entry.isSymbolicLink()) {
                entries[relative] = `link:${readlinkSync(filename)}`;
                continue;
            }
            if (entry.isDirectory()) {
                walk(filename);
                continue;
            }
            assert(entry.isFile(), `Unexpected filesystem entry: ${relative}`);
            entries[relative] = sha256(readFileSync(filename));
        }
    };
    walk(directory);
    return entries;
};
const originalInputs = root => ({
    manifest: sha256(readFileSync(path.join(root, "package.json"))),
    lock: sha256(readFileSync(path.join(root, "package-lock.json"))),
    dependencies: inventory(path.join(root, "node_modules")),
});
const assertRestored = expected => {
    assert.deepEqual(originalInputs(checkout), expected, "Packaging changed development inputs.");
    assert(!existsSync(statePath), "Packaging backup remains after successful restoration.");
    assert(!existsSync(path.join(checkout, "SN-DEVELOPER-BUNDLE.json")),
      "Generated report was not removed from the development checkout.");
};
const run = (command, args, env, label) => new Promise((resolve, reject) => {
    phase = label;
    logFile = path.join(testRoot, `${label}.log`);
    const destinationLog = logFile;
    writeFileSync(destinationLog, "");
    const child = spawn(command, args, { cwd: checkout, env, windowsHide: true });
    const timer = setTimeout(() => child.kill(), 180000);
    child.stdout.on("data", data => appendFileSync(destinationLog, data));
    child.stderr.on("data", data => appendFileSync(destinationLog, data));
    child.stdin.end();
    child.once("error", error => {
        clearTimeout(timer);
        reject(error);
    });
    child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (signal) {
            reject(new Error(`${label} terminated: ${signal}`));
            return;
        }
        resolve(code);
    });
});
const assertArchive = async (archive, label, env) => {
    const destination = path.join(testRoot, label);
    mkdirSync(destination);
    assert.equal(await run("tar", ["-xzf", archive, "-C", destination], env, label), 0);
    const packedRoot = path.join(destination, "package");
    const packed = readJson(path.join(packedRoot, "package.json"));
    assert.equal(packed.name, manifest.name);
    assert.equal(packed.version, manifest.version);
    const entries = inventory(packedRoot);
    assert(entries["SN-DEVELOPER-BUNDLE.json"], "Missing packaged repair provenance.");
    assert(entries["node_modules/uri-js-replace/dist/index.js"], "Replacement is not bundled.");
    for (const filename of Object.keys(entries)) {
        assert(!filename.startsWith(".sn-pack-state/"), "Packaging backup was included.");
        assert(!/(?:^|\/)node_modules\/(?:@servicenow\/sdk(?:-|\/)|uri-js\/)/.test(filename),
          `Forbidden packaged dependency: ${filename}`);
        assert(!/^node_modules\/ajv\/dist\//.test(filename), "Stale AJV browser bundle.");
        if (!filename.endsWith("package.json")) continue;
        const pkg = readJson(path.join(packedRoot, filename));
        assert(!/^@servicenow\/sdk(?:$|-)/.test(pkg.name || ""));
        assert.notEqual(pkg.name, "uri-js");
        for (const field of ["dependencies", "optionalDependencies", "peerDependencies"])
            for (const [name, spec] of Object.entries(pkg[field] || {}))
                assert(!/^(?:@servicenow\/sdk(?:$|-)|uri-js$)/.test(name) &&
                  !/^npm:(?:@servicenow\/sdk(?:@|$|-)|uri-js(?:@|$))/.test(spec),
                `Forbidden dependency declaration: ${filename}: ${field}.${name}`);
    }
    const ajv = readJson(path.join(packedRoot, "node_modules/ajv/package.json"));
    assert.equal(ajv.version, "6.15.0");
    assert.equal(ajv.dependencies["uri-js-replace"], "1.0.3");
    for (const binFile of Object.values(manifest.bin))
        assert.equal(entries[binFile], sha256(readFileSync(path.join(projectRoot, binFile))),
          `Packaged command changed: ${binFile}`);
    return entries;
};

try {
    assert(npmCli && existsSync(npmCli), "Run npm run test:packaging.");
    assert(!existsSync(path.join(projectRoot, ".sn-pack-state")),
      "Restore interrupted packaging first with npm run pack:restore.");
    assert(!manifest.publishConfig || Object.keys(manifest.publishConfig).every(key =>
      ["access", "tag"].includes(key)),
      "Review publishConfig: the test must use only its loopback registry and test credentials.");
    assert(lstatSync(path.join(projectRoot, "node_modules/ajv/package.json")).isFile(),
      "Install development dependencies with npm ci first.");
    const { ESLint } = require("eslint");
    const eslint = new ESLint({ cwd: projectRoot });
    const lintResults = await eslint.lintFiles([
        "scripts/pack-release.mjs", "scripts/test-packaging.mjs",
    ]);
    const lintReport = await eslint.loadFormatter("stylish");
    writeFileSync(path.join(testRoot, "lint.log"), lintReport.format(lintResults));
    assert(!lintResults.some(result => result.errorCount || result.warningCount),
      `Publisher-script lint failed; see ${path.join(testRoot, "lint.log")}`);
    mkdirSync(outputRoot);
    const sourceInputs = originalInputs(projectRoot);
    cpSync(projectRoot, checkout, {
        recursive: true, verbatimSymlinks: true,
        filter: filename => {
            const relative = path.relative(projectRoot, filename);
            const first = relative.split(path.sep)[0];
            return ![".git", "release", ".sn-pack-state"].includes(first) &&
              path.basename(filename) !== ".npmrc" && !relative.endsWith(".tgz");
        },
    });
    const expectedInputs = originalInputs(checkout);
    // A test registry on loopback captures a real plain npm publish. No production credentials.
    server = createServer(async (request, response) => {
        try {
            const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
            if (request.method === "PUT" && pathname === `/${manifest.name}`) {
                const chunks = [];
                let size = 0;
                for await (const chunk of request) {
                    size += chunk.length;
                    assert(size < 32 * 1024 * 1024, "Unexpectedly large publication.");
                    chunks.push(chunk);
                }
                assert(!receivedPublication, "Unexpected second publication.");
                assertRestored(expectedInputs);
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                const attachments = Object.values(body._attachments || {});
                assert.equal(attachments.length, 1, "Expected exactly one published tarball.");
                const [attachment] = attachments;
                assert.equal(body.name, manifest.name);
                assert(attachment?.data, "Missing published tarball.");
                assert(body.versions?.[manifest.version], "Wrong published version.");
                receivedPublication = path.join(outputRoot, "published.tgz");
                writeFileSync(receivedPublication, Buffer.from(attachment.data, "base64"));
                response.writeHead(201, { "Content-Type": "application/json" });
                response.end(JSON.stringify({ ok: true }));
                return;
            }
            response.writeHead(404, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ error: "not_found" }));
        } catch (error) {
            registryError = error;
            writeFileSync(path.join(testRoot, "registry.log"), `${error.stack}\n`);
            response.writeHead(500, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ error: "test_registry_failure" }));
        }
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const registry = `http://127.0.0.1:${server.address().port}/`;
    const userConfig = path.join(testRoot, "user.npmrc");
    const globalConfig = path.join(testRoot, "global.npmrc");
    writeFileSync(userConfig,
      `//127.0.0.1:${server.address().port}/:_authToken=local-packaging-test\n`);
    writeFileSync(globalConfig, "");
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !/^npm_config_/i.test(name)));
    Object.assign(env, {
        npm_config_registry: registry, npm_config_userconfig: userConfig,
        npm_config_globalconfig: globalConfig, npm_config_cache: path.join(testRoot, "npm-cache"),
        npm_config_fetch_retries: "0", npm_config_fetch_timeout: "10000",
        npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false",
        npm_config_proxy: "", npm_config_https_proxy: "",
        NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1",
    });
    console.info(`Packaging test results: ${testRoot}`);
    assert.equal(await run(process.execPath, [npmCli, "pack"],
      { ...env, npm_config_pack_destination: outputRoot }, "pack"), 0, "npm pack failed.");
    assertRestored(expectedInputs);
    const packedEntries = await assertArchive(path.join(outputRoot, archiveName), "packed", env);
    console.info("PASS: ordinary npm pack; SDK-free repaired bundle; development inputs unchanged");

    assert.equal(await run(process.execPath, [npmCli, "publish"], env, "publish"), 0,
      "Plain npm publish to the local test registry failed.");
    assert(!registryError, registryError?.message);
    assert(receivedPublication, "No publication reached the local test registry.");
    assertRestored(expectedInputs);
    assert.deepEqual(await assertArchive(receivedPublication, "published", env), packedEntries,
      "npm publish and npm pack produced different payloads.");
    console.info("PASS: plain npm publish; same payload; inputs restored before transmission");

    const blockedDestination = path.join(testRoot, "blocked-output");
    mkdirSync(path.join(blockedDestination, archiveName), { recursive: true });
    assert.notEqual(await run(process.execPath, [npmCli, "pack"],
      { ...env, npm_config_pack_destination: blockedDestination }, "pack-failure"), 0,
    "The intentionally unwritable tarball destination did not fail.");
    assert(existsSync(statePath), "Failure did not exercise interrupted-pack recovery.");
    assert.equal(await run(process.execPath, [npmCli, "run", "pack:restore"], env, "recovery"), 0);
    assertRestored(expectedInputs);
    assert.deepEqual(originalInputs(projectRoot), sourceInputs, "Source checkout was modified.");
    console.info("PASS: interrupted packaging restored; source checkout unchanged");
    console.info("PASS: standard npm publishing workflow verified locally");
} catch (error) {
    console.error(`FAIL: ${phase}: ${error.message}`);
    if (logFile) console.error(`Diagnostic log: ${logFile}`);
    console.error(`Test files retained: ${testRoot}`);
    process.exitCode = 1;
} finally {
    if (server) await new Promise(resolve => { server.close(resolve); });
}
