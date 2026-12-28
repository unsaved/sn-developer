"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { describe, test } = require("node:test");
const { makeWorkArea } = require("./support/harness");

const NO_TARGET = { SN_DEVELOPER_INST: undefined, SN_RESTAPI_SCOPE: undefined };
const ACTIONS = ["-f", "-F", "-l", "-L", "-r", "-R"];
const actionPairs = ACTIONS.flatMap((first, i) =>
    ACTIONS.slice(i + 1).map(second => [first, second]));

/** Asserts that every one of the switch lists is refused before any request */
const assertRefused = async (testContext, switchLists, message) => {
    const { run, requests } = makeWorkArea(testContext);
    await Promise.all(switchLists.map(async switches => {
        const { status, stderr } = await run("snUpload.js", [...switches, "src/Good.js"]);
        assert.equal(status, 9, switches.join(" "));
        assert.match(stderr, message, switches.join(" "));
    }));
    assert.deepEqual(requests(), []);
};

describe("snUpload switches", { concurrency: 2 }, () => {
    test("actions are mutually exclusive", t => assertRefused(t, actionPairs,
      /^Switches -f, -F, -l, -L, -r, -R are all mutually exclusive$/m));

    test("lint only contradicts -n and -c", t => assertRefused(t,
      [["-l", "-n"], ["-l", "-c"], ["-L", "-n"], ["-L", "-c"], ["-l", "-n", "-m", "50"]],
      /^Switches -l and -L can't be used with -n or -c$/m));

    test("-m can't be used with fetch or retrieve", t => assertRefused(t,
      ["-f", "-F", "-r", "-R"].map(action => ["-m", "50", action]),
      /^Switch -m can't be used with -[fFrR]$/m));

    test("-m requires a usable period", t => assertRefused(t,
      ["0", "-5", "1.5", "abc", "Infinity", "2147483648"].map(value => [`-m=${value}`]),
      /^Switch -m value is not an integer from 1 to 2147483647: /m));

    test("-m requires a value", async t => {
        const { run, requests } = makeWorkArea(t);
        for (const option of ["-m", "-m="])  // yargs refuses these
            assert.equal((await run("snUpload.js", ["src/Good.js", option])).status, 1);
        assert.deepEqual(requests(), []);
    });

    for (const [action, report] of [["-l", /no-undef/], ["-L", /^<!DOCTYPE html>/]])
        test(`${action} needs no target instance`, async t => {
            const { run } = makeWorkArea(t);
            const accepted = await run("snUpload.js", [action, "src/Good.js"], { env: NO_TARGET });
            assert.equal(accepted.status, 0, accepted.stderr);
            const rejected =
              await run("snUpload.js", [action, "src/RuleError.js"], { env: NO_TARGET });
            assert.notEqual(rejected.status, 0);
            assert.match(rejected.stdout, report);
        });

    test("every other action needs a target instance", async t => {
        const { run } = makeWorkArea(t);
        await Promise.all([[], ["-n"], ["-c"], ["-r"], ["-f"], ["-m", "50"]].map(async args => {
            const { status, stderr } =
              await run("snUpload.js", [...args, "src/Good.js"], { env: NO_TARGET });
            assert.equal(status, 10, args.join(" "));
            assert.match(stderr, /specify the target ServiceNow instance/);
        }));
    });

    test("help and setup need no settings or file", async t => {
        const { dir, run } = makeWorkArea(t);
        const [help, version, examples] = await Promise.all(["-h", "--version", "-e"].
          map(option => run("snUpload.js", [option], { env: NO_TARGET })));
        assert.deepEqual([help, version, examples].map(({ status }) => status), [0, 0, 0]);
        assert.equal(version.stdout.trim(), require("../package.json").version);
        const names = [...help.stdout.matchAll(/^ +(?:-(\w)|--(version))\b/gm)].
          map(([, short, long]) => short || long);
        assert.deepEqual(names, ["e", "h", "u", "version",
            "c", "d", "f", "F", "l", "L", "m", "n", "q", "r", "R", "v"]);

        const mapFile = path.join(dir, "uploadmap.txt");
        const original = fs.readFileSync(mapFile, "utf8");
        assert.equal((await run("snUpload.js", ["-u"])).status, 8);
        assert.equal(fs.readFileSync(mapFile, "utf8"), original);
        fs.unlinkSync(mapFile);
        assert.equal((await run("snUpload.js", ["-u"], { env: NO_TARGET })).status, 0);
        assert(fs.existsSync(mapFile));
    });
});
