"use strict";

// The parts of the snLint contract that our scripts depend on
const assert = require("node:assert/strict");
const { spawnSync } = require("child_process");
const path = require("path");
const { test } = require("node:test");
const { makeWorkArea, pluginDir, projectDir, SOURCES } = require("./support/harness");

const OPTIONS = { concurrency: true };
const lintStdin = (dir, name, alt = "scoped-es12") => spawnSync(process.execPath, [
    path.join(pluginDir, "snLint.js"), "-p", "-t", "sys_script_include", "-a", alt, name,
], { cwd: dir, input: SOURCES[name], encoding: "utf8" });

test("the required plugin version has the exit value contract and pseudopaths", () => {
    const { dependencies } = require(path.join(projectDir, "package.json"));
    const { version } = require(path.join(pluginDir, "package.json"));
    assert.equal(dependencies["@admc.com/eslint-plugin-sn"], "^3.21.2");
    const [major, minor, patch] = version.split(".").map(Number);
    assert(major === 3 && (minor > 21 || minor === 21 && patch >= 2),
      `Resolved plugin version is ${version}`);
});

test("snLint of stdin", OPTIONS, async t => {
    const { dir } = makeWorkArea(t);
    await t.test("accepted source gives 0", () => {
        assert.equal(lintStdin(dir, "src/Good.js").status, 0);
    });
    await t.test("rejected source gives the number of findings, and the pseudopath", () => {
        const { status, stdout } = lintStdin(dir, "src/RuleError.js");
        assert.equal(status, 2);
        assert.match(stdout, /^sys_script_include[/]scoped-es12[/]RuleError[.]js$/m);
        assert.match(stdout, /1:33 .*'undefinedOne' is not defined/);
    });
    await t.test("a parse error is rejected source", () => {
        assert.equal(lintStdin(dir, "src/ParseError.js").status, 1);
    });
    await t.test("a failed run gives a value above 250", () => {
        const { status, stderr } = lintStdin(dir, "src/Good.js", "nosuchalt");
        assert.equal(status, 254);
        assert.match(stderr, /nosuchalt/);
    });
});
