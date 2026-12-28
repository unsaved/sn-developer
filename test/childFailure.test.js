"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("child_process");
const path = require("path");
const { describe, test } = require("node:test");
const childFailure = require("../lib/childFailure");
const pluginFile = require("../lib/pluginFile");
const { makeWorkArea, pluginDir } = require("./support/harness");

const runNode = code => spawnSync(process.execPath, ["-e", code]);

test("childFailure is only about children that didn't complete", () => {
    assert.equal(childFailure(runNode("")), undefined);
    assert.equal(childFailure(runNode("process.exit(3)")), undefined);
    assert.match(childFailure(spawnSync("nosuch-command")), /nosuch-command ENOENT/);
    if (process.platform !== "win32") assert.equal(
      childFailure(runNode("process.kill(process.pid, 'SIGKILL')")),
      "Terminated by signal SIGKILL");
});

test("plugin files come from our own dependencies first", () => {
    for (const name of ["snLint.js", "mergeEslintHtml.js"])
        assert.equal(pluginFile(name), path.join(pluginDir, name));
    assert.throws(() => pluginFile("nosuch.js"), /'nosuch.js'.* not found/);
});

describe("a missing 'snc' is named as the cause", { concurrency: true }, () => {
    for (const [script, ...args] of [
        ["snUpload.js", "-n", "src/Good.js"],
        ["snVersions.js", "-p", "nobody", "sys_script_include", "Good"],
    ]) test(script, async t => {
        const { dir, run } = makeWorkArea(t);
        const { status, stderr } = await run(script, args,
          { env: { SN_DEVELOPER_INST: undefined, SN_CLI_PROFILE: "fake", PATH: dir } });
        assert.notEqual(status, 0);
        assert.match(stderr, /spawnSync snc ENOENT/);
    });
});
