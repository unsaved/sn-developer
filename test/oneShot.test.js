"use strict";

// One-shot snUpload behavior that must survive the pre-nowsdk enhancements
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { describe, test } = require("node:test");
const { makeWorkArea, SOURCES, until } = require("./support/harness");

const uploaded = name => SOURCES[name].trimEnd();  // Final line delimiter isn't uploaded

describe("one-shot snUpload", { concurrency: 4 }, () => {
    test("uploads accepted source, then shows the difference", async t => {
        const { run, requests } = makeWorkArea(t);
        const { status, stdout, stderr } = await run("snUpload.js", ["src/Good.js"]);
        assert.equal(status, 0, stderr);
        const [request, ...others] = requests();
        assert.equal(others.length, 0);
        assert.equal(request.method, "patch");
        assert.equal(request.url, "https://fakeinst.service-now.com"
          + "/api/fakescope/sndev/sys_script_include/script");
        assert.deepEqual(request.params, { query: "name=Good", appscope: "global" });
        assert.equal(request.content, uploaded("src/Good.js"));
        assert(stdout.includes(
          JSON.stringify({ remote: "old content\n", local: SOURCES["src/Good.js"] })), stdout);
    });

    for (const name of ["src/RuleError.js", "src/ParseError.js"])
        test(`doesn't upload ${name}`, async t => {
            const { run, requests } = makeWorkArea(t);
            const { status, stdout } = await run("snUpload.js", [name]);
            assert.equal(status, 2);
            assert.match(stdout, /✖ \d+ problem/);
            assert.deepEqual(requests(), []);
        });

    test("-n uploads without lint", async t => {
        const { run, requests } = makeWorkArea(t);
        const { status, stderr } = await run("snUpload.js", ["-n", "src/RuleError.js"]);
        assert.equal(status, 0, stderr);
        assert.deepEqual(requests().map(({ content }) => content),
          [uploaded("src/RuleError.js")]);
    });

    test("a mapping without lint_alt uploads without lint", async t => {
        const { run, requests } = makeWorkArea(t);
        const { status, stderr } = await run("snUpload.js", ["src/noLint.js"]);
        assert.equal(status, 0, stderr);
        assert.deepEqual(requests().map(({ content }) => content), [uploaded("src/noLint.js")]);
    });

    test("-l refuses a mapping without lint_alt", async t => {
        const { run, requests } = makeWorkArea(t);
        const { status, stderr } = await run("snUpload.js", ["-l", "src/noLint.js"]);
        assert.notEqual(status, 0);
        assert.match(stderr, /lint_alt/);
        assert.deepEqual(requests(), []);
    });

    test("-l lints without a request", async t => {
        const { run, requests } = makeWorkArea(t);
        const { status, stderr } = await run("snUpload.js", ["-l", "src/Good.js"]);
        assert.equal(status, 0, stderr);
        assert.deepEqual(requests(), []);
    });

    test("-c only retrieves and compares", async t => {
        const { run, requests } = makeWorkArea(t);
        const { status, stdout, stderr } = await run("snUpload.js", ["-c", "src/RuleError.js"]);
        assert.equal(status, 0, stderr);
        assert.deepEqual(requests().map(({ method }) => method), ["get"]);
        assert(stdout.includes(JSON.stringify(SOURCES["src/RuleError.js"])), stdout);
    });

    test("-R writes the remote content to stdout", async t => {
        const { run } = makeWorkArea(t);
        const { status, stdout } = await run("snUpload.js", ["-R", "src/Good.js"],
          { http: { remote: "line 1\r\nline 2" } });
        assert.equal(status, 0);
        assert.equal(stdout, "line 1\nline 2\n");
    });

    test("-F creates a missing file, but never overwrites one", async t => {
        const { dir, run } = makeWorkArea(t);
        const file = path.join(dir, "src/Fetched.js");
        assert.equal((await run("snUpload.js", ["-F", "src/Fetched.js"])).status, 0);
        assert.equal(fs.readFileSync(file, "utf8"), "old content\n");
        const { status } = await run("snUpload.js", ["-F", "src/Fetched.js"],
          { http: { remote: "new content" } });
        assert.equal(status, 0);
        assert.equal(fs.readFileSync(file, "utf8"), "old content\n");
    });

    test("a lint run that fails isn't a rejection", async t => {
        const { dir, run, requests } = makeWorkArea(t);
        fs.unlinkSync(path.join(dir, "sneslintrc.json"));
        const { status, stderr } = await run("snUpload.js", ["src/Good.js"]);
        assert.equal(status, 10);
        assert.match(stderr, /'sneslintrc.json' does not exist/);
        assert.match(stderr, /Lint did not complete[.] {2}Exit value 254/);
        assert.deepEqual(requests(), []);
    });

    test("strict mode rejects warnings", async t => {
        const { dir, run, requests } = makeWorkArea(t);
        fs.writeFileSync(path.join(dir, "src/Good.js"),
          `/* eslint no-warning-comments: "warn" */\n// TODO\n${SOURCES["src/Good.js"]}`);
        assert.equal((await run("snUpload.js", ["-l", "src/Good.js"])).status, 0);
        const { status } =
          await run("snUpload.js", ["src/Good.js"], { env: { SN_LINT_STRICT: "1" } });
        assert.equal(status, 2);
        assert.deepEqual(requests(), []);
    });

    test("compares what it uploaded, even if the file changes meanwhile", async t => {
        const { dir, start, requests } = makeWorkArea(t);
        const { done } = start("snUpload.js", ["src/Good.js"], { http: { delay: 500 } });
        await until("request", () => requests().length > 0);
        fs.writeFileSync(path.join(dir, "src/Good.js"), "newer content\n");
        const { status, stdout } = await done;
        assert.equal(status, 0);
        assert(stdout.includes(JSON.stringify(SOURCES["src/Good.js"])), stdout);
        assert(!stdout.includes("newer content"), stdout);
    });

    test("-L -d keeps debug messages out of the HTML", async t => {
        const { run } = makeWorkArea(t);
        const { status, stdout, stderr } = await run("snUpload.js", ["-L", "-d", "src/Good.js"]);
        assert.equal(status, 0);
        assert.match(stdout, /^<!DOCTYPE html>/);
        assert.match(stderr, /Checking local file/);
    });

    for (const [http, message] of [
        [{ status: 409 }, undefined],
        [{ errorCode: "ENOTFOUND" }, undefined],
        [{ status: 504 }, /we don't know whether it took effect/],
        [{ errorCode: "ECONNRESET" }, /we don't know whether it took effect/],
    ]) test(`says if the outcome is unknown: ${JSON.stringify(http)}`, async t => {
        const { run } = makeWorkArea(t);
        const { stderr } = await run("snUpload.js", ["-n", "src/Good.js"], { http });
        if (message) assert.match(stderr, message);
        else assert.doesNotMatch(stderr, /took effect/);
    });

    for (const http of [{ status: 409 }, { status: 401 }, { errorCode: "ECONNRESET" }])
        test(`fails on ${JSON.stringify(http)}, without a retry or the token`, async t => {
            const { run, requests } = makeWorkArea(t);
            const { status, stdout, stderr } = await run("snUpload.js", ["src/Good.js"], { http });
            assert.equal(status, 1);
            assert.equal(requests().length, 1);
            assert(!`${stdout}${stderr}`.includes("fakeToken"));
        });
});
