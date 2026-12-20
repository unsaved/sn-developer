#!/usr/bin/env node

import assert from "node:assert/strict";
import {
    cpSync, existsSync, lstatSync, mkdirSync, readFileSync,
    readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

// SDK is supplied externally. Retain only the existing AJV 6 URI-backend correction.
const projectRoot = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const stateRoot = path.join(projectRoot, ".sn-pack-state");
const bundleReport = "SN-DEVELOPER-BUNDLE.json";
const uriPath = "node_modules/uri-js";
const uriReplacementName = "uri-js-replace";
const uriReplacementVersion = "1.0.3";
const uriReplacementPath = `node_modules/${uriReplacementName}`;
const readJson = filename => JSON.parse(readFileSync(filename, "utf8"));
const writeJson = (filename, value) => {
    writeFileSync(filename, `${JSON.stringify(value, null, 2)}\n`);
};
// npm 10/11 return an array; npm 12 returns an object keyed by package name.
const readPackResult = (text, name) => {
    const output = JSON.parse(text);
    assert(output && typeof output === "object", "Unexpected npm pack JSON result.");
    const packed = Array.isArray(output) ? output[0] : output[name];
    assert(packed && Array.isArray(packed.files),
      `npm pack returned no file manifest for '${name}'.`);
    assert.equal(packed.name, name, "Unexpected package name from npm pack.");
    return packed;
};
// Reject original URI.js payloads and installation edges, including embedded browser copies.
const assertUriReplaced = (root, files, uriUsers) => {
    for (const file of files) {
        assert(!/(?:^|\/)node_modules\/uri-js(?:\/|$)/.test(file.path),
          `Original uri-js payload would be published: ${file.path}`);
        assert(!uriUsers.some(location => file.path.startsWith(`${location}/dist/`)),
          `Unrebuilt AJV browser bundle would be published: ${file.path}`);
        if (file.path !== "package.json" &&
          !/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(file.path)) continue;
        const pkg = readJson(path.join(root, file.path));
        assert.notEqual(pkg.name, "uri-js", `Original URI.js package found: ${file.path}`);
        for (const field of ["dependencies", "optionalDependencies", "peerDependencies"])
            for (const [name, spec] of Object.entries(pkg[field] || {}))
                assert(name !== "uri-js" && !/^npm:uri-js(?:@|$)/.test(spec),
                  `Original uri-js dependency remains: ${file.path}: ${field}.${name}`);
    }
    const packedFiles = new Set(files.map(file => file.path));
    for (const required of [
        `${uriReplacementPath}/package.json`, `${uriReplacementPath}/dist/index.js`,
        ...uriUsers.map(location => `${location}/lib/compile/resolve.js`),
    ]) assert(packedFiles.has(required), `URI replacement file missing: ${required}`);
};
// Run real installed libraries in a bounded child, so a broken resolver cannot hang publishing.
const checkUriRuntime = (root, uriUsers) => {
    const result = spawnSync(process.execPath, ["--max-old-space-size=192", "-e", String.raw`
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");
const [root, ...uriUsers] = process.argv.slice(1);
const uri = require(path.join(root, "node_modules/uri-js-replace"));
for (const segment of ["\u2028x", "\u2029x", "\rx", "\nx"]) {
    const inputPath = ["/foo/", segment].join("");
    const result = uri.resolveComponents(
        { scheme: "http", host: "example.test", path: "/a" }, { path: inputPath }, {}, true);
    assert.equal(result.path, inputPath);
    const normalized = uri.normalize(["http://example.test", inputPath].join(""), { iri: true });
    assert.equal(typeof normalized, "string");
    assert.equal(typeof uri.resolve("http://example.test/a", inputPath, { iri: true }), "string");
}
for (const [relative, expected] of [
    ["g", "http://a/b/c/g"], ["./g", "http://a/b/c/g"], ["../g", "http://a/b/g"],
    ["../../g", "http://a/g"], ["/g", "http://a/g"], ["?y", "http://a/b/c/d;p?y"],
    ["#s", "http://a/b/c/d;p?q#s"], ["g/../h", "http://a/b/c/h"],
]) assert.equal(uri.resolve("http://a/b/c/d;p?q", relative), expected);
for (const location of uriUsers) {
    const localRequire = createRequire(path.join(root, location, "package.json"));
    assert.equal(localRequire("uri-js-replace/package.json").version, "1.0.3");
    const Ajv = require(path.join(root, location));
    const ajv = new Ajv({ allErrors: true });
    ajv.addSchema({ $id: "https://example.test/defs/integer.json", type: "integer" });
    const validate = ajv.compile({
        $id: "https://example.test/main.json", type: "object",
        properties: { value: { $ref: "defs/integer.json" } }, required: ["value"],
        additionalProperties: false,
    });
    assert.equal(validate({ value: 7 }), true);
    assert.equal(validate({ value: "7" }), false);
    assert.equal(validate({}), false);
    assert.equal(validate({ value: 7, extra: true }), false);
    const escaped = ajv.compile({
        definitions: { "a/b~c": { type: "integer" } }, $ref: "#/definitions/a~1b~0c",
    });
    assert.equal(escaped(7), true);
    assert.equal(escaped("7"), false);
    const recursive = ajv.compile({ type: "object", properties: { child: { $ref: "#" } } });
    assert.equal(recursive({ child: {} }), true);
    assert.equal(recursive({ child: 1 }), false);
    assert.throws(() => ajv.compile({ type: 42 }));
}
for (const location of ["node_modules/eslint"]) {
    const localRequire = createRequire(path.join(root, location, "package.json"));
    assert.equal(localRequire("ajv/package.json").version, "6.15.0",
        ["ESLint resolved the wrong AJV", location].join(": "));
    const eslint = require(path.join(root, location));
    const major = Number(require(path.join(root, location, "package.json")).version.split(".")[0]);
    assert([8, 9].includes(major));
    const linter = new eslint.Linter();
    const config = major === 8 ? { parserOptions: { ecmaVersion: 2020 } } :
        { languageOptions: { ecmaVersion: 2020 } };
    config.rules = { "no-undef": "error" };
    assert.equal(linter.verify("const value = 1;", config).length, 0);
    assert(linter.verify("missingName();", config).some(message => message.ruleId === "no-undef"));
}
console.info("URI regression, AJV reference validation, and ESLint smoke checks passed.");
`, root, ...uriUsers], {
        cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0,
      `URI/AJV/ESLint checks failed. No publication allowed.\n${result.stderr || result.stdout}`);
    console.warn(result.stdout.trim());
};
// Check package identities as well as paths, including aliases and dependency declarations.
const assertSdkExcluded = (root, files) => {
    const isSdk = name => /^@servicenow\/sdk(?:$|-)/.test(name);
    for (const file of files) {
        assert(!/(?:^|\/)node_modules\/@servicenow\/sdk(?:\/|-)/.test(file.path),
          `SDK payload would be published: ${file.path}`);
        if (file.path !== "package.json" &&
          !/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(file.path)) continue;
        const pkg = readJson(path.join(root, file.path));
        assert(!isSdk(pkg.name || ""), `SDK package would be published: ${file.path}`);
        for (const field of ["dependencies", "optionalDependencies", "peerDependencies"])
            for (const [name, spec] of Object.entries(pkg[field] || {}))
                assert(!isSdk(name) && !/^npm:@servicenow\/sdk(?:@|$|-)/.test(spec),
                  `SDK dependency remains in ${file.path}: ${field}.${name}`);
    }
};
// The backup is generated dependency state, never a tracked source/lockfile rewrite.
const restore = () => {
    if (!existsSync(stateRoot)) return;
    const state = readJson(path.join(stateRoot, "state.json"));
    assert.equal(state.root, projectRoot, "Packaging backup belongs to a different checkout.");
    const backup = path.join(stateRoot, "original-node_modules");
    if (existsSync(backup)) {
        rmSync(path.join(projectRoot, "node_modules"), { recursive: true, force: true });
        renameSync(backup, path.join(projectRoot, "node_modules"));
    }
    if (state.reportOwned)
        rmSync(path.join(projectRoot, bundleReport), { force: true });
    rmSync(stateRoot, { recursive: true });
    console.warn("Restored original node_modules; tracked package files were not changed.");
};
const action = process.argv[2] || "prepare";
assert(process.argv.length <= 3 && ["prepare", "restore"].includes(action),
  "Use npm pack, npm publish, or npm run pack:restore.");
if (action === "restore") {
    try {
        restore();
    } catch (error) {
        console.error(`Packaging restoration failed: ${error.message}`);
        process.exitCode = 1;
    }
    process.exit(process.exitCode || 0);
}
let ownsState = false;
try {
    assert(!existsSync(stateRoot),
      "Active/interrupted packaging: stop other pack/publish jobs, then npm run pack:restore.");
    assert(!existsSync(path.join(projectRoot, bundleReport)),
      `Unexpected generated file: ${bundleReport}. Preserve it and resolve before packing.`);
    const manifest = readJson(path.join(projectRoot, "package.json"));
    const lock = readJson(path.join(projectRoot, "package-lock.json"));
    const npmCli = process.env.npm_execpath;
    assert(npmCli && existsSync(npmCli), "Run through npm pack or npm publish.");
    assert.equal(manifest.name, "@admc.com/sn-developer", "Unexpected project.");
    assert.equal(lock.lockfileVersion, 3, "Expected a version-3 package-lock.json.");
    assert.equal(lock.version, manifest.version, "Package and lockfile versions differ.");
    for (const field of ["dependencies", "devDependencies", "optionalDependencies",
        "bundleDependencies"])
        assert.deepEqual(lock.packages[""][field], manifest[field],
          `Package and lockfile ${field} differ; finish the development installation first.`);
    assert(!Object.keys(lock.packages).some(location =>
      /(?:^|\/)node_modules\/@servicenow\/sdk(?:$|\/|-)/.test(location)),
      "SDK is still in the lockfile; finish the SDK-free dependency installation first.");
    assert.equal(manifest.scripts?.prepack, "node scripts/pack-release.mjs");
    assert.equal(manifest.scripts?.postpack, "node scripts/pack-release.mjs restore");
    assert(!["prepare", "prepublish", "prepublishOnly", "publish", "postpublish"].some(name =>
      manifest.scripts?.[name]), "Review added publishing lifecycle hooks before packing.");
    assert(!manifest.overrides && !manifest.packageExtensions && !manifest.patchedDependencies,
      "Review added root-only dependency policies before packing.");
    assert(!existsSync(path.join(projectRoot, "npm-shrinkwrap.json")),
      "Remove the obsolete shrinkwrap before preparing the release.");
    assert.equal(manifest.dependencies?.ajv, "6.15.0",
      "Bundle the application's AJV with npm i -P -E -B ajv@6.15.0 before preparation.");
    assert(manifest.bundleDependencies.includes("ajv"),
      "The application's AJV must be bundled so ESLint cannot restore upstream URI.js.");
    assert.equal(manifest.devDependencies?.[uriReplacementName], uriReplacementVersion,
      "Install the build input with npm i -D -E uri-js-replace@1.0.3 before preparation.");
    assert.equal(lock.packages[uriReplacementPath]?.version, uriReplacementVersion,
      "The URI replacement lock entry is missing or changed.");
    assert.equal(lock.packages[uriPath]?.version, "4.4.1",
      "Review the upstream URI.js version.");
    for (const [location, pkg] of Object.entries(lock.packages)) {
        if (!pkg.dependencies?.["uri-js"]) continue;
        assert(location.endsWith("/ajv") && pkg.version === "6.15.0" &&
          pkg.dependencies["uri-js"] === "^4.2.2" && pkg.inBundle,
          `Review this URI.js consumer before replacement: ${location}`);
    }
    const replacementManifest =
      readJson(path.join(projectRoot, uriReplacementPath, "package.json"));
    assert.equal(replacementManifest.name, uriReplacementName, "Unexpected URI replacement.");
    assert.equal(replacementManifest.version, uriReplacementVersion,
      "Unexpected replacement version.");
    assert.equal(replacementManifest.main, "dist/index.js",
      "URI replacement entry point changed.");
    assert.equal(Object.keys(replacementManifest.dependencies || {}).length, 0,
      "URI replacement gained runtime dependencies; review packaging.");
    assert.equal(Object.keys(replacementManifest.optionalDependencies || {}).length, 0,
      "URI replacement gained optional dependencies; review packaging.");

    // Check installed release inputs without reinstalling or changing the development tree.
    for (const [location, locked] of Object.entries(lock.packages)) {
        if (!locked.inBundle) continue;
        assert(!locked.link, `Linked bundle dependency is unsupported: ${location}`);
        const directory = path.join(projectRoot, location);
        const packageFile = path.join(directory, "package.json");
        assert(existsSync(packageFile), `Missing installed bundle dependency: ${location}`);
        assert.equal(path.relative(directory, realpathSync(directory)), "",
          `Bundle dependency has a linked directory: ${location}`);
        assert(!lstatSync(packageFile).isSymbolicLink(), `Linked manifest: ${location}`);
        assert.equal(readJson(packageFile).version, locked.version,
          `Installed version differs from package-lock.json: ${location}`);
    }

    // Exclusive ownership prevents two simultaneous packs from swapping each other's tree.
    mkdirSync(stateRoot);
    const state = { root: projectRoot, reportOwned: false };
    writeJson(path.join(stateRoot, "state.json"), state);
    ownsState = true;
    const stageRoot = path.join(stateRoot, "prepared");
    console.warn("Preparing ordinary npm pack/publish: external SDK; retained AJV correction.");
    mkdirSync(stageRoot);
    const copyOptions = {
        recursive: true,
        verbatimSymlinks: true,
        filter: source => {
            const relative = path.relative(projectRoot, source);
            const first = relative.split(path.sep)[0];
            // Retain .npmignore/.gitignore so npm still controls which source files are packed.
            return ![".git", "release", ".sn-pack-state"].includes(first) &&
              ![".npmrc", ".package-lock.json"].includes(path.basename(source)) &&
              !(relative === first && relative.endsWith(".tgz")) &&
              !["package.json", "package-lock.json"].includes(relative);
        },
    };
    for (const entry of readdirSync(projectRoot))
        cpSync(path.join(projectRoot, entry), path.join(stageRoot, entry), copyOptions);

    const runNpm = (args, cwd = stageRoot, config = {}) => {
        const result = spawnSync(process.execPath, [npmCli, ...args], {
            cwd,
            env: { ...process.env, npm_config_offline: "true", ...config },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            maxBuffer: 32 * 1024 * 1024,
        });
        if (result.error) throw result.error;
        if (result.status !== 0)
            throw new Error(`npm ${args[0]} failed (${result.signal || result.status}).\n${
              result.stderr || result.stdout}`);
        return result.stdout;
    };
    writeJson(path.join(stageRoot, "package.json"), manifest);
    // Use the installed graph: npm can change the number and locations of deduplicated copies.
    const installedAjv = JSON.parse(runNpm([
        "query", "[name=ajv]:not(:extraneous)",
    ]));
    assert(Array.isArray(installedAjv), "Unexpected npm query result for AJV.");
    const uriUsers = installedAjv.filter(pkg => pkg.version.startsWith("6.")).map(pkg => {
        assert.equal(pkg.version, "6.15.0", `Unexpected AJV 6 version at ${pkg.location}`);
        assert(/^node_modules\/(?:[^/]+\/)*ajv$/.test(pkg.location) &&
          !pkg.location.split("/").includes(".."), "Unsafe AJV package location.");
        return pkg.location;
    });
    assert(uriUsers.includes("node_modules/ajv"), "The application's AJV 6 is missing.");
    // Keep AJV 6's API; replace only its URI backend and omit its stale browser-only bundles.
    for (const location of uriUsers) {
        const packageFile = path.join(stageRoot, location, "package.json");
        const pkg = readJson(packageFile);
        assert.equal(pkg.name, "ajv", `Unexpected URI consumer at ${location}`);
        assert.equal(pkg.version, "6.15.0", `Unexpected AJV version at ${location}`);
        assert.equal(pkg.main, "lib/ajv.js", `Unexpected AJV entry point at ${location}`);
        assert(pkg.dependencies?.["uri-js"] === "^4.2.2" ||
          !pkg.dependencies?.["uri-js"] &&
          pkg.dependencies?.[uriReplacementName] === uriReplacementVersion,
          `Unexpected URI dependency in ${location}`);
        const resolverFile = path.join(stageRoot, location, "lib/compile/resolve.js");
        const resolver = readFileSync(resolverFile, "utf8");
        const oldImport = /require\((['"])uri-js\1\)/g;
        const newImport = /require\((['"])uri-js-replace\1\)/g;
        const oldCount = [...resolver.matchAll(oldImport)].length;
        const newCount = [...resolver.matchAll(newImport)].length;
        assert(oldCount === 1 && newCount === 0 || oldCount === 0 && newCount === 1,
          `Review the AJV URI import at ${resolverFile}`);
        writeFileSync(resolverFile, resolver.replace(oldImport, 'require("uri-js-replace")'));
        delete pkg.dependencies["uri-js"];
        pkg.dependencies[uriReplacementName] = uriReplacementVersion;
        writeJson(packageFile, pkg);
        rmSync(path.join(stageRoot, location, "dist"), { recursive: true, force: true });
    }
    rmSync(path.join(stageRoot, uriPath), { recursive: true, force: true });
    checkUriRuntime(stageRoot, uriUsers);

    // Remove only staged orphaned dependencies after replacing the URI backend.
    // Inspect the actual graph offline, then remove only extraneous directories in staging.
    const extraneous = JSON.parse(runNpm(["query", ":extraneous"]));
    assert(Array.isArray(extraneous), "Unexpected npm query result for extraneous packages.");
    const extraneousLocations = extraneous.map(pkg => {
        assert(typeof pkg.location === "string" && pkg.location.startsWith("node_modules/") &&
          !pkg.location.split("/").some(part => ["", ".", ".."].includes(part)),
          "Unsafe extraneous package location.");
        const target = path.join(stageRoot, pkg.location);
        assert.equal(path.relative(target, realpathSync(target)), "",
          `Linked extraneous package: ${pkg.location}`);
        return pkg.location;
    });
    const removedStagingPaths = extraneousLocations.filter(location =>
      !extraneousLocations.some(parent => location.startsWith(`${parent}/`)));
    for (const location of removedStagingPaths)
        rmSync(path.join(stageRoot, location), { recursive: true });
    console.warn(`Removed ${removedStagingPaths.length} extraneous staging package trees.`);

    const report = {
        sdk: "external; not included or installed by this package",
        uriReplacement: {
            original: { name: "uri-js", version: "4.4.1" },
            replacement: { name: uriReplacementName, version: uriReplacementVersion },
            sourceIntegrity: lock.packages[uriReplacementPath].integrity,
            consumers: uriUsers,
            removedBrowserBundles: uriUsers.map(location => `${location}/dist`),
        },
    };
    writeJson(path.join(stageRoot, bundleReport), report);

    console.warn("Checking the staged dependency tree.");
    runNpm(["ls", "-a"], stageRoot, { npm_config_omit: "dev" });
    // This is an offline file-list check, not a recursive publish or a release tarball.
    const packConfig = {
        npm_config_json: "true", npm_config_dry_run: "true", npm_config_ignore_scripts: "true",
    };
    const packed = readPackResult(runNpm(["pack"], stageRoot, packConfig), manifest.name);
    assert.equal(packed.version, manifest.version, "Unexpected package version from npm pack.");
    assertSdkExcluded(stageRoot, packed.files);
    assertUriReplaced(stageRoot, packed.files, uriUsers);
    assert(!packed.files.some(file => removedStagingPaths.some(location =>
      file.path.startsWith(`${location}/`))), "An extraneous dependency would be published.");
    assert(packed.files.some(file => file.path === "snUpload.js"), "snUpload.js missing.");
    assert(packed.files.some(file => file.path === bundleReport), "Bundle report missing.");
    // npm itself packs this checkout after prepack returns. Only generated files are swapped.
    renameSync(path.join(projectRoot, "node_modules"),
      path.join(stateRoot, "original-node_modules"));
    renameSync(path.join(stageRoot, "node_modules"), path.join(projectRoot, "node_modules"));
    state.reportOwned = true;
    writeJson(path.join(stateRoot, "state.json"), state);
    cpSync(path.join(stageRoot, bundleReport), path.join(projectRoot, bundleReport));

    // Verify the actual tree npm will pack, including the unchanged source lockfile's effects.
    const actual = readPackResult(runNpm(["pack"], projectRoot, packConfig), manifest.name);
    assertSdkExcluded(projectRoot, actual.files);
    assertUriReplaced(projectRoot, actual.files, uriUsers);
    const fileSet = files => files.map(file => file.path).sort();
    assert.deepEqual(fileSet(actual.files), fileSet(packed.files),
      "Actual publication file list differs from the verified staged list.");
    console.warn("SDK exclusion and URI/AJV checks passed; npm will pack the prepared tree.");
    console.warn("postpack restores the original dependency tree before registry publication.");
} catch (error) {
    console.error(`Publish preparation failed: ${error.stack || error.message}`);
    process.exitCode = 1;
    if (ownsState) {
        try {
            restore();
        } catch (restoreError) {
            console.error(`Recovery required: npm run pack:restore. ${restoreError.message}`);
        }
    }
}
