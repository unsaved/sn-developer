"use strict";

// One-shot snUpload behavior that must survive the pre-nowsdk enhancements
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { describe, test } = require("node:test");
const { makeWorkArea, SOURCES } = require("./support/harness");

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
            assert.notEqual(status, 0);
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

    for (const http of [{ status: 409 }, { status: 401 }, { errorCode: "ECONNRESET" }])
        test(`fails on ${JSON.stringify(http)}, without a retry or the token`, async t => {
            const { run, requests } = makeWorkArea(t);
            const { status, stdout, stderr } = await run("snUpload.js", ["src/Good.js"], { http });
            assert.equal(status, 1);
            assert.equal(requests().length, 1);
            assert(!`${stdout}${stderr}`.includes("fakeToken"));
        });
});
