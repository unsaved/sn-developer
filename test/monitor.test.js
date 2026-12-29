"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { describe, test } = require("node:test");
const { makeWorkArea, sleep, SOURCES, until } = require("./support/harness");

const NO_TARGET = { SN_DEVELOPER_INST: undefined, SN_RESTAPI_SCOPE: undefined };
const SEVERAL_POLLS_MS = 600;
const good = n => `class Good { go() { this.x = ${n}; return this.x; } }`;
const BAD = "class Good { go() { return undefinedOne; } }";
const count = (text, re) => [...text.matchAll(re)].length;
const isWindows = process.platform === "win32";

/** Starts a monitor of src/Good.js, and waits until it is monitoring */
const monitor = async (testContext, switches = [], settings = {}) => {
    const area = makeWorkArea(testContext);
    const file = path.join(area.dir, "src/Good.js");
    const { child, output, done } =
      area.start("snUpload.js", ["-m", "50", ...switches, "src/Good.js"], settings);
    await until("start", () => output.stderr.includes("Monitoring 'src/Good.js'"));
    return {
        ...area, child, output, done, file,
        save: code => fs.writeFileSync(file, `${code}\n`),
        sent: () => area.requests().map(({ content }) => content),
        /** Asserts that user can still stop it normally */
        stop: async () => {
            assert.equal(child.exitCode, null, output.stderr);
            child.stdin.write("\n");
            assert.equal((await done).status, 0, output.stderr);
        },
    };
};

describe("snUpload -m", { concurrency: 8 }, () => {
    test("does nothing until content changes", async t => {
        const { save, stop, output, requests } = await monitor(t);
        await sleep(SEVERAL_POLLS_MS);
        save(SOURCES["src/Good.js"].trimEnd());  // Changes the time only
        await sleep(SEVERAL_POLLS_MS);
        await stop();
        assert.deepEqual(requests(), []);
        assert.equal(output.stdout, "");
        assert.doesNotMatch(output.stderr, /ESLint/);
    });

    test("lints and uploads each change once", async t => {
        const { save, stop, sent, output } = await monitor(t);
        save(good(2));
        await until("comparison", () => output.stdout.includes("this.x = 2"));
        await sleep(SEVERAL_POLLS_MS);
        await stop();
        assert.deepEqual(sent(), [good(2)]);
        assert.equal(count(output.stderr, /ESLint success/g), 1);
    });

    test("reports rejected source once, and continues", async t => {
        const { save, stop, sent, output } = await monitor(t);
        for (const code of [BAD, "class Good { go( { }"]) {
            const rejections = count(output.stderr, / rejected\./g);
            save(code);
            await until("rejection", () =>
                count(output.stderr, / rejected\./g) > rejections);
            await sleep(SEVERAL_POLLS_MS);
            assert.equal(count(output.stderr, / rejected\./g), rejections + 1);
        }
        assert.deepEqual(sent(), []);
        save(good(3));
        await until("upload", () => sent().length > 0);
        await until("comparison", () => output.stdout.includes("this.x = 3"));
        await stop();
        assert.deepEqual(sent(), [good(3)]);
        assert.equal(count(output.stdout, /'undefinedOne' is not defined/g), 1);
    });

    test("-n uploads without lint", async t => {
        const { save, stop, sent, output } = await monitor(t, ["-n"]);
        save(BAD);
        await until("comparison", () => output.stdout.includes("undefinedOne"));
        await stop();
        assert.deepEqual(sent(), [BAD]);
        assert.doesNotMatch(output.stderr, /ESLint|rejected/);
    });

    test("-c only compares", async t => {
        const { save, stop, output, requests } = await monitor(t, ["-c"]);
        save(BAD);
        await until("comparison", () => output.stdout.includes("undefinedOne"));
        await sleep(SEVERAL_POLLS_MS);
        await stop();
        assert.deepEqual(requests().map(({ method }) => method), ["get"]);
    });

    for (const [action, report] of [["-l", /no-undef/g], ["-L", /<!DOCTYPE html>/g]])
        test(`${action} only lints, without a target instance`, async t => {
            const { save, stop, output, requests } = await monitor(t, [action], { env: NO_TARGET });
            save(BAD);
            await until("rejection", () => output.stderr.includes("rejected."));
            await sleep(SEVERAL_POLLS_MS);
            assert.equal(count(output.stdout, report), 1);
            save(good(4));
            await until("acceptance", () => output.stderr.includes("ESLint success"));
            await stop();
            assert.deepEqual(requests(), []);
            assert.match(output.stdout,
              action === "-L" ? /^<!DOCTYPE html>/ : /^\s*sys_script_include[/]/);
        });

    for (const action of [undefined, "-n", "-c", "-l"])
        test(`survives brief removal of the file, ${action ?? "default"}`, async t => {
            const { file, save, stop, output, requests } =
              await monitor(t, action ? [action] : []);
            fs.unlinkSync(file);
            await sleep(400);
            assert.deepEqual(requests(), []);
            save(good(5));
            await until("action", () => action === "-l" ?
              output.stderr.includes("ESLint success") : output.stdout.includes("this.x = 5"));
            await stop();
            assert.equal(requests().length, action === "-l" ? 0 : 1);
        });

    for (const action of [undefined, "-n", "-c", "-l"])
        test(`stops if the file stays away, ${action ?? "default"}`, async t => {
            const { file, done, requests } = await monitor(t, action ? [action] : []);
            fs.unlinkSync(file);
            const { status, stdout, stderr } = await done;
            assert.equal(status, 10);
            assert.match(stderr, /Can't read monitored file 'src\/Good.js': ENOENT/);
            assert.equal(stdout, "");
            assert.deepEqual(requests(), []);
        });

    test("stops if the file stays unreadable",
      { skip: isWindows || process.getuid() === 0 }, async t => {
          const { file, done, requests } = await monitor(t);
          fs.chmodSync(file, 0);
          const { status, stderr } = await done;
          assert.equal(status, 10);
          assert.match(stderr, /Can't read monitored file .* EACCES/);
          assert.deepEqual(requests(), []);
      });

    test("waits until the file is completely written", async t => {
        const { file, save, stop, sent, output } = await monitor(t, ["-n"]);
        for (const part of ["", "class Good {", "class Good { go() {"]) {
            fs.writeFileSync(file, part);
            await sleep(30);
        }
        save(good(6));
        await until("comparison", () => output.stdout.includes("this.x = 6"));
        await stop();
        assert.deepEqual(sent(), [good(6)]);
    });

    test("ignores an empty file, and restored content", async t => {
        const { file, save, stop, sent, output } = await monitor(t, ["-n"]);
        fs.writeFileSync(file, "\n");
        await until("warning", () => output.stderr.includes("is empty"));
        await sleep(SEVERAL_POLLS_MS);
        save(SOURCES["src/Good.js"].trimEnd());
        await sleep(SEVERAL_POLLS_MS);
        assert.deepEqual(sent(), []);
        assert.equal(count(output.stderr, /is empty/g), 1);
        save(good(15));
        await until("comparison", () => output.stdout.includes("this.x = 15"));
        await stop();
        assert.deepEqual(sent(), [good(15)]);
    });

    test("stops if comparison fails, and says that the upload succeeded",
      { skip: isWindows }, async t => {
        const { save, done, sent } =
          await monitor(t, ["-n"], { env: { SN_CF_COMMAND: "nosuch-command '%s' '%s'" } });
        save(good(16));
        const { status, stderr } = await done;
        assert.equal(status, 1);
        assert.match(stderr, /Comparator failed with exit value/);
        assert.match(stderr, /The upload itself succeeded/);
        assert.doesNotMatch(stderr, /Restarting/);
        assert.deepEqual(sent(), [good(16)]);
    });

    test("stops if lint doesn't complete", async t => {
        const { dir, save, done, requests } = await monitor(t);
        fs.writeFileSync(path.join(dir, "sneslintrc.json"), "{");
        save(good(7));
        const { status, stderr } = await done;
        assert.equal(status, 10);
        assert.match(stderr, /Lint did not complete/);
        assert.match(stderr, /Restarting will not upload/);
        assert.doesNotMatch(stderr, /rejected\./);
        assert.deepEqual(requests(), []);
    });

    test("stops if OAuth isn't available", async t => {
        const { save, done, requests } =
          await monitor(t, ["-n"], { env: { SN_DEVELOPER_SDK_DIR: "/nosuch" } });
        save(good(8));
        const { status, stderr } = await done;
        assert.equal(status, 10);
        assert.match(stderr, /Cannot read SDK manifest/);
        assert.deepEqual(requests(), []);
    });

    for (const http of [{ status: 409 }, { errorCode: "ECONNRESET" }])
        test(`stops without a retry on ${JSON.stringify(http)}`, async t => {
            const { save, done, sent } = await monitor(t, ["-n"], { http });
            save(good(9));
            const { status, stderr } = await done;
            assert.equal(status, 1);
            assert.match(stderr, /Restarting will not upload/);
            assert.equal(/took effect/.test(stderr), "errorCode" in http);
            assert.deepEqual(sent(), [good(9)]);
        });

    test("doesn't overlap cycles, and doesn't miss the last save", async t => {
        const { save, stop, sent, output, events } =
          await monitor(t, ["-n"], { http: { delay: SEVERAL_POLLS_MS } });
        save(good(10));
        await until("first request", () => sent().length > 0);
        save(good(11));
        await sleep(200);
        save(good(12));
        await until("last comparison", () => output.stdout.includes("this.x = 12"));
        await stop();
        assert.deepEqual(sent(), [good(10), good(12)]);
        assert.deepEqual(events().map(({ event }) => event),
          ["request", "response", "request", "response"]);
        const locals = [...output.stdout.matchAll(/^[{].*[}]$/gm)].
          map(([line]) => JSON.parse(line).local);
        assert.deepEqual(locals, [`${good(10)}\n`, `${good(12)}\n`]);
    });

    test("lets the current cycle finish when stopped", async t => {
        const { save, stop, sent, output } =
          await monitor(t, ["-n"], { http: { delay: SEVERAL_POLLS_MS } });
        save(good(13));
        await until("request", () => sent().length > 0);
        await stop();
        assert.match(output.stdout, /this.x = 13/);
    });

    test("Ctrl-C stops it", { skip: isWindows }, async t => {
        const { child, done } = await monitor(t);
        child.kill("SIGINT");
        assert.equal((await done).status, 130);
    });

    test("a second Ctrl-C doesn't wait", { skip: isWindows }, async t => {
        const { child, done, save, sent, output } =
          await monitor(t, ["-n"], { http: { delay: 60000 } });
        save(good(14));
        await until("request", () => sent().length > 0);
        child.kill("SIGINT");
        await until("message", () => output.stderr.includes("Stopping after"));
        child.kill("SIGINT");
        const { status, stderr } = await done;
        assert.equal(status, 130);
        assert.match(stderr, /we don't know whether it took effect/);
    });
});
