"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const projectDir = path.join(__dirname, "../..");
const pluginDir = path.join(projectDir, "node_modules/@admc.com/eslint-plugin-sn");
const supportFile = name => path.join(__dirname, name);
const quoted = file => `"${file.replace(/\\/g, "/")}"`;

const SOURCES = {
    "src/Good.js": "class Good { go() { this.x = 1; return this.x; } }\n",
    "src/RuleError.js": "class RuleError { go() { return undefinedOne; } }\n",
    "src/ParseError.js": "class ParseError { go( { }\n",
    "src/noLint.js": "undefinedOne(;\n",
};
const UPLOAD_MAP = `src/noLint.js sys_script_include script name < global
/^src[/].+[.]js$/ sys_script_include script name < global scoped-es12
`;

/**
 * Makes a temporary work area that is removed when the test ends
 *
 * @param testContext from node:test
 * @returns object with 'dir' and functions 'start', 'run' and 'requests'
 */
function makeWorkArea(testContext) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sn-developer-test-"));
    const children = [];
    testContext.after(async () => {
        for (const { child, done } of children) {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            await done;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const requestLog = path.join(dir, "requests.log");
    fs.mkdirSync(path.join(dir, "src"));
    for (const name in SOURCES) fs.writeFileSync(path.join(dir, name), SOURCES[name]);
    fs.writeFileSync(path.join(dir, "uploadmap.txt"), UPLOAD_MAP);
    fs.copyFileSync(path.join(pluginDir, "resources/sneslintrc.json"),
      path.join(dir, "sneslintrc.json"));
    fs.cpSync(path.join(pluginDir, "resources/snglobals"), path.join(dir, "snglobals"),
      { recursive: true });

    // The developer's own settings must affect neither the tests nor a real instance
    const baseEnv = Object.fromEntries(Object.entries(process.env).
      filter(([name]) => !/^(SN_|NODE_OPTIONS$|MULTI_UPLOAD_|FORCE_COLOR$)/i.test(name)));
    Object.assign(baseEnv, {
        HOME: dir,
        USERPROFILE: dir,
        NODE_OPTIONS: `--require ${quoted(supportFile("fakeAxios.js"))}`,
        SN_CF_COMMAND:
          `${quoted(process.execPath)} ${quoted(supportFile("fakeComparator.js"))} "%s" "%s"`,
        SN_DEVELOPER_INST: "fakeinst",
        SN_RESTAPI_SCOPE: "fakescope",
        SN_DEVELOPER_SDK_DIR: supportFile("fakeSdk"),
        SN_TEST_REQUEST_LOG: requestLog,
    });

    /**
     * Starts a script of this project.  Env values that are undefined remove the variable.
     *
     * @returns object with 'child', 'output' (updated as it arrives), and 'done', a Promise
     */
    const start = (script, args, { env = {}, http = {} } = {}) => {
        const childEnv = { ...baseEnv, SN_TEST_HTTP: JSON.stringify(http), ...env };
        for (const name in childEnv) if (childEnv[name] === undefined) delete childEnv[name];
        const child = spawn(process.execPath, [path.join(projectDir, script), ...args],
          { cwd: dir, env: childEnv, windowsHide: true });
        const output = { stdout: "", stderr: "" };
        for (const stream of ["stdout", "stderr"]) {
            child[stream].setEncoding("utf8");
            child[stream].on("data", text => { output[stream] += text; });
        }
        const done = new Promise((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (status, signal) => resolve({ status, signal, ...output }));
        });
        children.push({ child, done });
        return { child, output, done };
    };

    /** Runs a script to completion, with nothing on stdin */
    const run = (...params) => {
        const { child, done } = start(...params);
        child.stdin.end();
        return done;
    };

    /** @returns Array of the requests to and responses from the fake instance, in order */
    const events = () => fs.existsSync(requestLog) ? fs.readFileSync(requestLog, "utf8").
      trim().split("\n").map(line => JSON.parse(line)) : [];

    /** @returns Array of what was sent to the fake instance */
    const requests = () => events().filter(({ event }) => event === "request");

    return { dir, start, run, events, requests };
}

/** Resolves after the given time */
const sleep = milliseconds => new Promise(resolve => { setTimeout(resolve, milliseconds); });

/** Resolves once the function returns something truthy */
const until = async (description, isDone) => {
    const deadline = Date.now() + 20000;
    while (!isDone()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${description}`);
        await sleep(20);
    }
};

module.exports = { makeWorkArea, pluginDir, projectDir, sleep, SOURCES, until };
