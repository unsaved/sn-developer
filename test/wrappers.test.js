"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { describe, test } = require("node:test");
const { makeWorkArea, SOURCES } = require("./support/harness");

const NO_TARGET = { SN_DEVELOPER_INST: undefined, SN_RESTAPI_SCOPE: undefined };

/** Makes lint of src/Broken.js fail, as opposed to rejecting its source */
const addBrokenMapping = dir => {
    const mapFile = path.join(dir, "uploadmap.txt");
    fs.writeFileSync(mapFile, `src/Broken.js sys_script_include script name < global nosuchalt
${fs.readFileSync(mapFile, "utf8")}`);
    fs.writeFileSync(path.join(dir, "src/Broken.js"), SOURCES["src/Good.js"]);
};

describe("snMultiUpload", { concurrency: 3 }, () => {
    test("succeeds if every file does", async t => {
        const { dir, run, requests } = makeWorkArea(t);
        fs.copyFileSync(path.join(dir, "src/Good.js"), path.join(dir, "src/Other.js"));
        const { status, stderr } =
          await run("snMultiUpload.js", ["-n", "--", "src/Good.js", "src/Other.js"]);
        assert.equal(status, 0, stderr);
        assert.deepEqual(requests().map(({ params }) => params.query), ["name=Good", "name=Other"]);
    });

    test("processes all files, and remembers a rejection and a failure", async t => {
        const { dir, run, requests } = makeWorkArea(t);
        addBrokenMapping(dir);
        const { status, stderr } =
          await run("snMultiUpload.js", ["src/RuleError.js", "src/Broken.js", "src/Good.js"]);
        assert.equal(status, 1);
        assert.match(stderr, /Source of 'src[/]RuleError.js' rejected/);
        assert.match(stderr, /'src[/]Broken.js' failed[.] {2}Exit value 10/);
        assert.match(stderr, /^2 of 3 files rejected or failed$/m);
        assert.deepEqual(requests().map(({ params }) => params.query), ["name=Good"]);
    });

    test("fails by itself for a missing input", async t => {
        const { run } = makeWorkArea(t);
        assert.equal((await run("snMultiUpload.js", ["src/nosuch.js"])).status, 11);
    });
});

describe("snLintHtmlReport", { concurrency: 3 }, () => {
    test("merges accepted and rejected files, without a target instance", async t => {
        const { run, requests } = makeWorkArea(t);
        const { status, stdout, stderr } = await run("snLintHtmlReport.js",
          ["src/Good.js", "src/RuleError.js", "src/ParseError.js"], { env: NO_TARGET });
        assert.equal(status, 0, stderr);
        assert.equal(stdout.match(/<!DOCTYPE html>/g).length, 1);
        assert.match(stdout, /<[/]html>\s*$/);
        const names = [...stdout.matchAll(/(src[/\\]\w+[.]js)/g)].map(([, name]) => name);
        assert.deepEqual([...new Set(names)],
          ["Good", "RuleError", "ParseError"].map(name => path.join("src", `${name}.js`)));
        assert.match(stdout, /1:33/);  // The position in the user's file
        assert.deepEqual(requests(), []);
    });

    test("gives the total of all files", async t => {
        const { dir, run } = makeWorkArea(t);
        fs.copyFileSync(path.join(dir, "src/RuleError.js"), path.join(dir, "src/Other.js"));
        const { stdout } = await run("snLintHtmlReport.js", ["src/RuleError.js", "src/Other.js"]);
        assert.match(stdout, /[1-9]\d* errors [+] 0 warnings/);
    });

    test("total includes files with just one error",
      { todo: "mergeEslintHtml.js of eslint-plugin-sn 3.21.0 ignores '1 error'" }, async t => {
          const { run } = makeWorkArea(t);
          const { stdout } = await run("snLintHtmlReport.js",
            ["src/RuleError.js", "src/ParseError.js"]);
          assert.equal(stdout.match(/(\d+) errors [+]/)[1], "3");
      });

    test("gives no report if a file can't be linted", async t => {
        const { dir, run } = makeWorkArea(t);
        addBrokenMapping(dir);
        const { status, stdout, stderr } = await run("snLintHtmlReport.js",
          ["src/Broken.js", "src/Good.js"]);
        assert.equal(status, 11);
        assert.equal(stdout, "");
        assert.match(stderr, /Failed to lint 'src[/]Broken.js'[.] {2}Exit value 10/);
        assert.match(stderr, /could not be linted:\nsrc[/]Broken.js\n/);
    });

    test("handles a report of more than 1 MiB", async t => {
        const { dir, run } = makeWorkArea(t);
        fs.writeFileSync(path.join(dir, "src/Large.js"), "undefinedOne();\n".repeat(5000));
        const { status, stdout, stderr } = await run("snLintHtmlReport.js", ["src/Large.js"]);
        assert.equal(status, 0, stderr);
        assert(stdout.length > 1048576, `Only ${stdout.length}`);
    });
});
