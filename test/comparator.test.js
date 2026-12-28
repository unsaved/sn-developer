"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { describe, test } = require("node:test");
const { makeWorkArea, SOURCES } = require("./support/harness");

const OPTIONS = { concurrency: 4, skip: process.platform === "win32" };
const nodeCommand = code => `"${process.execPath}" -e "${code}" "%s" "%s"`;

describe("snUpload comparator", OPTIONS, () => {
    /** Runs a comparison with a private temporary directory, which must end up empty */
    const compare = async (testContext, command, http) => {
        const { dir, run } = makeWorkArea(testContext);
        const TMPDIR = path.join(dir, "tmp");
        fs.mkdirSync(TMPDIR);
        const result = await run("snUpload.js", ["-c", "src/Good.js"],
          { env: { SN_CF_COMMAND: command, SHELL: "/bin/sh", TMPDIR }, http });
        assert.deepEqual(fs.readdirSync(TMPDIR), []);
        return result;
    };

    test("default command, same and different content", async t => {
        const same = await compare(t, undefined, { remote: SOURCES["src/Good.js"].trimEnd() });
        assert.deepEqual([same.status, same.stderr], [0, ""]);
        const different = await compare(t, undefined);
        assert.equal(different.status, 0, different.stderr);
        assert.match(different.stdout, /-old content/);
    });

    test("default command that fails", async t => {
        const { dir, run } = makeWorkArea(t);
        const binDir = path.join(dir, "bin");
        fs.mkdirSync(binDir);
        fs.writeFileSync(path.join(binDir, "diff"), "#!/bin/sh\necho trouble >&2\nexit 2\n",
          { mode: 0o755 });
        const { status, stderr } = await run("snUpload.js", ["-c", "src/Good.js"], { env: {
            SN_CF_COMMAND: undefined,
            SHELL: "/bin/sh",
            PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        } });
        assert.equal(status, 1);
        assert.match(stderr, /Comparator failed with exit value 2.\ntrouble/);
    });

    test("custom command may exit with any value and use stderr", async t => {
        const { status, stderr } =
          await compare(t, nodeCommand("console.error('note'); process.exit(5)"));
        assert.equal(status, 0, stderr);
        assert.match(stderr, /Did the comparator fail[?]\nnote/);
    });

    test("command that doesn't exist, or is killed", async t => {
        const missing = await compare(t, "nosuch-command '%s' '%s'");
        assert.equal(missing.status, 1);
        assert.match(missing.stderr, /Comparator failed with exit value 127/);
        const killed = await compare(t, `kill -9 $$; true '%s' '%s'`);
        assert.equal(killed.status, 1);
        assert.match(killed.stderr, /Terminated by signal SIGKILL/);
    });
});
