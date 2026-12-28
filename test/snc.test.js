"use strict";

const assert = require("node:assert/strict");
const path = require("path");
const { describe, test } = require("node:test");
const { makeWorkArea, SOURCES } = require("./support/harness");

const env = {
    SN_DEVELOPER_INST: undefined,
    SN_CLI_PROFILE: "fake",
    PATH: `${path.join(__dirname, "support/bin")}${path.delimiter}${process.env.PATH}`,
};
const OPTIONS = { concurrency: 4, skip: process.platform === "win32" };

describe("snUpload with 'snc'", OPTIONS, () => {
    test("uploads, then shows the difference", async t => {
        const { run, requests } = makeWorkArea(t);
        const { status, stdout, stderr } = await run("snUpload.js", ["src/Good.js"], { env });
        assert.equal(status, 0, stderr);
        assert.deepEqual(requests().map(({ method, content }) => [method, content]),
          [["query", undefined], ["update", SOURCES["src/Good.js"].trimEnd()]]);
        assert(stdout.includes(
          JSON.stringify({ remote: "old content\n", local: SOURCES["src/Good.js"] })), stdout);
    });

    test("-c only queries", async t => {
        const { run, requests } = makeWorkArea(t);
        assert.equal((await run("snUpload.js", ["-c", "src/Good.js"], { env })).status, 0);
        assert.deepEqual(requests().map(({ method }) => method), ["query"]);
    });

    for (const [name, output, isUnknown] of [
        ["reports a refused update", '{"error": {"message": "refused"}}', false],
        ["says that the outcome of garbled output is unknown", "panic!", true],
    ]) test(name, async t => {
        const { run } = makeWorkArea(t);
        const { status, stderr } = await run("snUpload.js", ["-n", "src/Good.js"],
          { env: { ...env, SN_TEST_SNC_UPDATE: output } });
        assert.equal(status, 1);
        assert.match(stderr, /refused|panic!/);
        assert.equal(/took effect/.test(stderr), isUnknown);
    });
});
