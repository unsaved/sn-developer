"use strict";

const assert = require("node:assert/strict");
const { describe, test } = require("node:test");
const { makeWorkArea } = require("./support/harness");

const ARGS = ["-p", "nobody", "-d", "sys_script_include", "Good"];

describe("snVersions settings", { concurrency: true }, () => {
    test("says which transport variables are wrong", async t => {
        const { run } = makeWorkArea(t);
        const both = await run("snVersions.js", ARGS, { env: { SN_CLI_PROFILE: "fake" } });
        assert.match(both.stderr, /Unset one of them/);
        const neither = await run("snVersions.js", ARGS, { env: { SN_DEVELOPER_INST: undefined } });
        assert.match(neither.stderr, /to specify the target ServiceNow instance/);
    });

    test("honors SN_CF_COMMAND, and CF_COMMAND as before", async t => {
        const { dir, run } = makeWorkArea(t);
        const chosen = async env => (await run("snVersions.js", ARGS, { env: {
            SN_DEVELOPER_INST: undefined, SN_CLI_PROFILE: "fake", PATH: dir, ...env,
        } })).stdout.match(/^comparatorCmd (.*)$/m)[1];
        assert.equal(await chosen({ SN_CF_COMMAND: "new", CF_COMMAND: "old" }), "new");
        assert.equal(await chosen({ SN_CF_COMMAND: undefined, CF_COMMAND: "old" }), "old");
    });
});
