#!/usr/bin/env node

"use strict";

// We never run two cycles at once, so nothing else can modify a cycle while we await
/* eslint-disable require-atomic-updates */

const fs = require("fs");
const { z } = require("zod");
const axios = require("axios");
const { Agent: HttpsAgent } = require("node:https");
const { AppErr, mkAppThrowableHandler, getAppVersion, isPlainObject } =
  require("@admc.com/apputil");
const UploadMap = require("./lib/UploadMap");
const childFailure = require("./lib/childFailure");
const pluginFile = require("./lib/pluginFile");
const { REJECTED_STATUS } = require("./lib/exitValues");
const { format, stripVTControlCharacters } = require("util");
const path = require("path");
const os = require("os");
const child_process = require("child_process"); // eslint-disable-line camelcase
const MULTI_SCRIPT_TABLES = [
  "catalog_ui_policy",
  "sp_widget",
  "sys_ui_policy",
  "sys_ui_page",
  "sys_ui_action",
  "sys_atf_step_config"
];

// We keep a copy of the yargs instance so we can invoke methods on it like .help().
const yargs = require("yargs")(process.argv.slice(2)).
  strictOptions().
  usage(`SYNTAX:
$0 [-dnqv] [-m POLL_MS] file.ext        Lint and upload
$0 -c [-dqv] [-m POLL_MS] file.ext      Compare
$0 -l|L [-dq] [-m POLL_MS] file.ext     Lint only
$0 -f|F|r|R [-dqv] file.ext             Fetch or retrieve
$0 -e|h|u|--version
Honored environmental variables.  Either a or b variables are required, except
for lint only:
    SN_CF_COMMAND:      Comparison command template  (-e to display examples)
  a SN_DEVELOPER_INST:  Short target instance name; also the saved SDK OAuth alias
  b SN_CLI_PROFILE:     ServiceNow CLI profile name for  target instance
    SN_HTTPS_PROXY:     Default proxy URL for SDK and API requests
    SN_NODE_HTTPS_PROXY: Optional Node-only override; leaves shared proxy settings unchanged
    SN_DEVELOPER_SDK_DIR: Optional explicit SDK package directory (overrides local lookup)
    SN_LINT_STRICT:     If set (to anything) then snLint will be invoked with -r switch
  a SN_RESTAPI_SCOPE:   Scope of the WS Op upload resource path after '/api/'
    SN_RESTAPI_NAME:    Name of the WS upload definition name.  Defaults to 'sndev'.
Exit values:
    0    Success, or monitoring stopped with ENTER
    2    Source rejected by lint, so not uploaded
    130  Monitoring stopped with Ctrl-C
    Others are failures.`.
        replace(/ /g, "\u2009")).
  option("e", {
      describe: "display Environment settings for different comparators",
      type: "boolean",
  }).
  option("u", {
      describe: "writes a skeleton 'uploadmap.txt' file to current directory",
      type: "boolean",
  }).
  option("c", { describe: "Compare local to remote.  Don't upload or lint.", type: "boolean", }).
  option("d", { describe: "Debug logging", type: "boolean", }).
  option("f", {
      describe: "Fetch remote file like -r, but save file locally.  " +
        "If local already exists then we will just compare.  Remove local file to replace it.",
      type: "boolean", }).
  option("F", {
      describe:
        "Same as -f switch except if local file does not already exist then write file with UNIX "
        + "newlines.",
      type: "boolean",
  }).
  option("l", {
      describe: "only run snLint on specified file, don't upload.  Needs no target instance.",
      type: "boolean",
  }).
  option("L", { describe: "Same as -l switch except with HTML output", type: "boolean", }).
  option("m", {
      describe: "Monitor the file.  Polls with this period in milliseconds, a positive integer, "
        + "and acts when the content changes.  Does nothing at startup.  Rejected source does not "
        + "stop monitoring, but failures do.  With -L, writes one HTML document per change.",
      requiresArg: true,
      type: "number",
  }).
  option("n", { describe: "No syntax/lint check for *.js file", type: "boolean", }).
  option("q", {
      describe: "Quiet logging by logging only at level WARN and ERROR",
      type: "boolean",
  }).
  option("r", {
      describe:
        "Retrieve to stdout the instance script field value targeted by specified local file path."
       + "  Beware that log messages may be intermixed with normal stdout, such as with -v switch.",
      type: "boolean",
  }).
  option("R", {
      describe:
      "Same as -r switch except output with UNIX newlines instead of preserving instance-side EOLs",
      type: "boolean",
  }).
  option("v", {
      describe: "Verbose request logging (without credentials)",
      type: "boolean",
  }).
  demandCommand(0, 1).
  alias("help", "h").
  group(["e", "help", "u", "version"], "Help and setup:").
  version(getAppVersion(__dirname));
const yargsDict = yargs.argv;
const MAX_TIMER_MS = 2147483647;  // Node.js fires timers with longer periods continuously
const progName = yargsDict.$0.replace(/^.*[\\/]/, "");
const INTERRUPTED_STATUS = 130;
const MAX_REJECTIONS_STATUS = 250;  // Higher snLint exit values mean that it didn't complete
const NOT_EXECUTED_STATUSES = [126, 127, 9009];  // From UNIX shells and Windows
const READ_RETRY_DELAYS_MS = [1000, 1000];
const SETTLE_MS = 100;
// We can't have sent anything if we got one of these
const NOT_SENT_CODES = ["EAI_AGAIN", "ECONNREFUSED", "ENOTFOUND"];
const DEFAULT_CF_CMD_UNIX = "diff --color=always -U3 '%s' '%s'";
const DEFAULT_CF_CMD_WIN = 'fc "%s" "%s"';

// Never write debug messages to stdout, because that is for reports and retrieved content
console.debug = yargsDict.d ? console.error : () => {};
if (yargsDict.q) console.debug = console.log = console.info = () => {};

if (yargsDict.e) {
    process.stdout.write(fs.readFileSync(path.join(__dirname,
      "resources/SN_CF_COMMANDS-examples.txt"), "utf8"));
    process.exit(0);
}
// This must precede the derivation of any switch from another
const usageProblem = findUsageProblem();
if (usageProblem) {
    console.error(usageProblem);
    yargs.showHelp();
    process.exit(9);
}
// Derived switch vals:
if (yargsDict.L) yargsDict.l = true;
if (yargsDict.F) yargsDict.f = yargsDict.R = true;
if (yargsDict.R || yargsDict.f) yargsDict.r = true;
if (yargsDict.u) {
    if (fs.existsSync("uploadmap.txt")) {
        console.error("Refusing to write 'uploadmap.txt' because one already exists here.");
        process.exit(8);
    }
    fs.copyFileSync(path.join(__dirname, "resources/uploadmap.txt"), "uploadmap.txt");
    process.exit(0);
}
if (yargsDict._.length < 1) {
    console.error("file.ext argument is required");
    yargs.showHelp();
    process.exit(9);
}

let file, comparatorCmd;
const isUnixShell = process.env.SHELL !== undefined;
const lintStrict = process.env.SN_LINT_STRICT !== undefined;
let profile, instName, uploadEntry;
let apiScope, apiName;  // Variables only used in SN_DEVELOPER_INST mode

const inFile = yargsDict._.shift();
try {
    z.tuple([z.string()]).parse([inFile]);
    file = inFile;
    if (!yargsDict.l) readTargetSettings();
    if (yargsDict.f || !yargsDict.r) {
        console.debug(`Checking local file '${file}'`);
        if (fs.existsSync(file)) {
            if (!fs.statSync(file).isFile()) throw new AppErr("Not a regular file:", file);
            try {
                fs.accessSync(file, fs.constants.R_OK);
            } catch (_dummyNestE) {
                throw new AppErr(`Can't read file: [${file}]`);
            }
            if (process.env.SN_CF_COMMAND === undefined) {
                comparatorCmd = isUnixShell ? DEFAULT_CF_CMD_UNIX : DEFAULT_CF_CMD_WIN;
            } else {
                comparatorCmd = process.env.SN_CF_COMMAND;
            }
            console.debug("comparatorCmd", comparatorCmd);
        } else if (!yargsDict.f) {
            throw new AppErr("File is missing:", file);
        }
    }

    uploadEntry = new UploadMap().validate().getEntry(file);
    if (uploadEntry === null)
        throw new AppErr(`You must add an entry for '${file}' in a 'uploadmap.txt' file.`);
    if (yargsDict.l && !uploadEntry.doLint) throw new AppErr(
      `Add sys_scope and lint_alt values for the '${file}' entry your 'uploadmap.txt' file.`);
} catch (err) {
    mkAppThrowableHandler(10)(err);
}

// Members are only for monitoring.  'wake' ends the current pause.
const stopping = { status: undefined, wake: () => {} };
let currentCycle;  // Undefined when no cycle is active
if (yargsDict.m) monitor().then(exitAfterOutput, err => fail(err, currentCycle));
else runOnce();

async function runOnce() {
    let cycle;
    try {
        // Only for fetch and retrieve may the file be missing
        cycle = newCycle(yargsDict.r && !fs.existsSync(file) ? undefined : fs.readFileSync(file));
        if (!await runCycle(cycle)) process.exitCode = REJECTED_STATUS;
    } catch (err) {
        fail(err, cycle);
    }
}

/**
 * Runs one full cycle at a time for as long as the file changes, until user stops us
 *
 * @returns Promise for the exit status.  Rejects upon failure.
 */
async function monitor() {
    let evaluated = fs.readFileSync(file);  // Content that we have already seen, not uploaded
    let isEmpty = false;
    process.stdin.on("data", data => { if (data.includes("\n")) requestStop(0); });
    process.on("SIGINT", () => requestStop(INTERRUPTED_STATUS));
    console.error(`Monitoring '${file}'.  Hit ENTER to exit.`);
    while (await pause(yargsDict.m)) {
        const bytes = await readSettledFile(evaluated);
        if (!bytes) continue;
        // Would pass lint, but more likely an editor is slow than that user wants to upload it
        const wasEmpty = isEmpty;
        isEmpty = !bytes.toString("utf8").trim() && !bytes.equals(evaluated);
        if (isEmpty && !wasEmpty) console.warn(
          `'${file}' is empty.  Ignoring that.  Run once without -m if you really want it.`);
        if (isEmpty || bytes.equals(evaluated)) continue;
        evaluated = bytes;
        currentCycle = newCycle(bytes);
        if (!await runCycle(currentCycle)) console.error(`Still monitoring '${file}'.`);
        currentCycle = undefined;
    }
    return stopping.status;
}

/**
 * The first request lets the current cycle finish.  The second doesn't.
 */
function requestStop(status) {
    if (stopping.status === undefined) {
        stopping.status = status;
        if (currentCycle) console.error("Stopping after the current operation.");
        stopping.wake();
        return;
    }
    if (currentCycle) console.error(["Stopped without waiting for the current operation.",
      ...uploadAdvice(currentCycle)].join("\n"));
    process.exit(INTERRUPTED_STATUS);
}

/**
 * @returns Promise for whether to continue, false if user wants to stop
 */
async function pause(milliseconds) {
    if (stopping.status === undefined) await new Promise(resolve => {
        const timer = setTimeout(resolve, milliseconds);
        stopping.wake = () => { clearTimeout(timer); resolve(); };
    });
    return stopping.status === undefined;
}

/**
 * An editor may be writing the file when we read it.  So if the file has changed then we read it
 * until it stays the same.
 *
 * @returns Promise for Buffer, or for undefined if user wants to stop
 */
async function readSettledFile(knownBytes) {
    let bytes = await readFileWithRetries();
    while (bytes && !bytes.equals(knownBytes)) {
        if (!await pause(SETTLE_MS)) return undefined;
        const nextBytes = await readFileWithRetries();
        if (nextBytes?.equals(bytes)) return bytes;
        bytes = nextBytes;
    }
    return bytes;
}

/**
 * Editors and network drives can make a file unavailable for a moment
 *
 * @returns Promise for Buffer, or for undefined if user wants to stop
 */
async function readFileWithRetries() {
    for (const delay of READ_RETRY_DELAYS_MS) {
        try {
            return fs.readFileSync(file);
        } catch (readE) {
            console.debug(`Will retry: ${readE.message}`);
        }
        if (!await pause(delay)) return undefined;
    }
    try {
        return fs.readFileSync(file);
    } catch (readE) {
        throw new AppErr(`Can't read monitored file '${file}': ${readE.message}`);
    }
}

/**
 * Everything that a cycle does with the local file must use this, and not read the file again,
 * so that what we upload and compare is what we linted.
 *
 * @param bytes Buffer with file content, or undefined if there is no local file
 */
function newCycle(bytes) {
    const text = bytes?.toString("utf8");
    // If there is no local file then this is about what we INTEND to write
    const hasCRs = text === undefined ? !yargsDict.R && os.EOL === "\r\n" : text.includes("\r");
    return {
        bytes,
        text,
        hasCRs,
        // Always has \r\n and no final line delimiter
        payload: (hasCRs ? text : text?.replace(/\n/g, "\r\n"))?.replace(/\r\n$/, ""),
        upload: undefined,  // "sent" while outcome is unknown, "done" once instance confirmed it
        failureStatus: 10,  // Exit value for if this cycle fails
    };
}

/**
 * @returns Promise for whether the source was accepted
 */
async function runCycle(cycle) {
    if (!yargsDict.r && !yargsDict.n && !yargsDict.c && uploadEntry.doLint) {
        if (!lint(cycle.bytes)) {
            console.error(`Source of '${file}' rejected.${yargsDict.l ? "" : "  Not uploaded."}`);
            return false;
        }
        console.warn("ESLint success");  // Warn level so does not intermix with stdout
    }
    if (!yargsDict.l) await transfer(cycle);
    return true;
}

/**
 * Lints the given content, which snLint labels as 'file'
 *
 * @returns boolean for whether the source was accepted
 * @throws if lint didn't complete
 */
function lint(bytes) {
    const pseudoTable = MULTI_SCRIPT_TABLES.includes(uploadEntry.table)
      ? `${uploadEntry.table}.${uploadEntry.dataField}` : uploadEntry.table;
    const lintSnArgs = [
        pluginFile("snLint.js"),
        "-p",
        "-t",
        pseudoTable,
    ];
    if (lintStrict) lintSnArgs.push("-r");
    if (yargsDict.L) lintSnArgs.push("-H");
    if (yargsDict.d) lintSnArgs.push("-d");
    if (uploadEntry.lintAlt) {
        lintSnArgs.push("-a");
        lintSnArgs.push(uploadEntry.lintAlt);
    }
    lintSnArgs.push(file);
    // eslint-disable-next-line camelcase
    const result = child_process.spawnSync(process.execPath, lintSnArgs,
      { input: bytes, stdio: ["pipe", "inherit", "inherit"] });
    // If snLint gave up before reading its input then its exit value says more than the error
    const exitedByItself = Number.isInteger(result.status) && result.error?.code === "EPIPE";
    const failure = exitedByItself ? undefined : childFailure(result);
    // With -p switch, exit value of snLint is the number of findings
    if (failure || result.status > MAX_REJECTIONS_STATUS)
        throw new AppErr(`Lint did not complete.  ${failure || `Exit value ${result.status}`}`);
    return result.status === 0;
}

/**
 * Reports the error and exits
 */
function fail(err, cycle) {
    mkAppThrowableHandler()(err);
    for (const line of cycle ? uploadAdvice(cycle) : []) console.error(line);
    if (yargsDict.m) {
        console.error(`No longer monitoring '${file}'.`);
        if (cycle && !yargsDict.c && !yargsDict.l && cycle.upload !== "done") console.error(
          "Restarting will not upload what you have already saved.  Run once without -m for that.");
    }
    // Ctrl-C also interrupts our child processes, so give its handler the chance to run
    setTimeout(() => exitAfterOutput(stopping.status === INTERRUPTED_STATUS ?
      INTERRUPTED_STATUS : cycle?.failureStatus ?? 10), 50);
}

/**
 * @returns Array of lines about what became of the upload, if there is anything to say
 */
function uploadAdvice({ upload }) {
    if (upload === "done") return ["The upload itself succeeded.  Only a later step failed."];
    if (upload === "sent") return ["The upload was sent, but we don't know whether it took effect."
      + "  Check the instance before you retry."];
    return [];
}

/**
 * Exits once stdout and stderr have been written, which process.exit() does not wait for
 */
function exitAfterOutput(status) {
    process.stdout.write("", () => process.stderr.write("", () => process.exit(status)));
}

/**
 * @returns description of what is wrong with the combination or values of switches, or undefined
 */
function findUsageProblem() {
    const actions = ["f", "F", "l", "L", "r", "R"].filter(name => yargsDict[name]);
    if (actions.length > 1)
        return "Switches -f, -F, -l, -L, -r, -R are all mutually exclusive";
    if ((yargsDict.l || yargsDict.L) && (yargsDict.n || yargsDict.c))
        return "Switches -l and -L can't be used with -n or -c";
    if (yargsDict.m === undefined) return undefined;
    if (!Number.isInteger(yargsDict.m) || yargsDict.m < 1 || yargsDict.m > MAX_TIMER_MS)
        return `Switch -m value is not an integer from 1 to ${MAX_TIMER_MS}: ${yargsDict.m}`;
    const remoteAction = actions.find(name => !/l/i.test(name));
    return remoteAction ? `Switch -m can't be used with -${remoteAction}` : undefined;
}

/**
 * Sets the variables about the target instance, from the environment
 */
function readTargetSettings() {
    instName = process.env.SN_DEVELOPER_INST;
    profile = process.env.SN_CLI_PROFILE;
    if (instName === "") instName = undefined;
    if (profile === "") profile = undefined;
    if (!instName && !profile)
        throw new AppErr(
          "You must set an environmental variable to specify the target ServiceNow instance.\n"
          + "Either 'SN_DEVELOPER_INST' and 'SN_RESTAPI_SCOPE' or 'SN_CLI_PROFILE' "
          + "(run -h for descriptions).");
    if (instName && profile)
        throw new AppErr(
          "You must set just one of env. vars 'SN_DEVELOPER_INST' and 'SN_CLI_PROFILE'.\n"
          + "Unset one of them.");
    if (instName) {
        apiScope = process.env.SN_RESTAPI_SCOPE;
        if (apiScope === undefined)
            throw new AppErr("If env var 'SN_DEVELOPER_INST' is set then you must also set "
              + "'SN_RESTAPI_SCOPE' to REST API scope in the resource path (like 'acme')");
        apiName = process.env.SN_RESTAPI_NAME;
        if (apiName === undefined) apiName = "sndev";
    }
}

/**
 * Displays or saves what we got from the instance, and in 'snc' mode also uploads
 */
async function responseHandler(response, cycle) {
    const { hasCRs } = cycle;
    let prevRevData, prevDataHasCRs;
    let sysId;  // Variables only used in SN_CLI_PROFILE mode
    if (profile && typeof response === "object" && Array.isArray(response.result)
      && response.result.length === 1 && typeof response.result[0].sys_id === "string") {
        sysId = response.result[0].sys_id;
        delete response.result[0].sys_id;
    }
    if (profile || yargsDict.r || yargsDict.c) {
        // into new object shoe-horns 'snc' response into axios response format:
        if (profile) response = {data: response};
        z.object({data: z.object({result: z.array(z.object({}).passthrough())})}).
            parse(response);
        if (response.data.result.length < 1) throw new AppErr("Got no records from server");
        if (response.data.result.length > 1)
            throw new AppErr("Got multiple records from server");
        if (!isPlainObject(response.data.result[0]))
            throw new AppErr("Got something other than a plain object from server: %O",
              response.data.result[0]);
        if (Object.keys(response.data.result[0]).length !== 1)
            throw new AppErr(`Object from server has ${
              Object.keys(response.data.result[0]).length} fields instead of just 1`);
        prevRevData = Object.values(response.data.result[0])[0];
        if (typeof prevRevData !== "string") throw new AppErr(
          `Object from server has ${typeof prevRevData} instead of string content`);
        prevDataHasCRs = prevRevData.includes("\r");
        if (yargsDict.r) {
            if (prevDataHasCRs && !hasCRs) prevRevData = prevRevData.replace(/\r/g, "");
            if (!yargsDict.f) {
                process.stdout.write(`${prevRevData}${hasCRs ? "\r\n" : "\n"}`);
                return;
            }
        }
        if (profile && !yargsDict.r && !yargsDict.c) {  // Execute update
            const changes = {};
            changes[uploadEntry.dataField] = cycle.payload;
            cycle.upload = "sent";
            const pObj = require("child_process").spawnSync("snc", [
              "-p",
              profile,
              "--no-verbose",
              "--no-interactive",
              "--output", "json",  // This is global default but may be overridden in profiles
              "record",
              "update",
              "--sysid", sysId,
              "-t", uploadEntry.table,
              "--data", JSON.stringify(changes),
            ], { stdio: ["ignore", "pipe", "pipe"], });
            const updateFailure = childFailure(pObj);
            if (pObj.error?.code === "ENOENT") cycle.upload = undefined;
            if (updateFailure)
                throw new AppErr(`snc update invocation failure.\n${updateFailure}`);
            // Crappy 'snc' returns 0 even if it fails catastrophically, and (incredibly) writes
            // fatal error messages to stdout rather than stderr.  So we can't depend on .status
            // or .stderr.
            if (pObj.status !== 0)  // Will probably never work with 'snc'
                throw new AppErr(
                  `'snc' update invocation failed with value ${pObj.status}.  Stderr:
${pObj.stderr.toString("utf8")}

Stdout:
${pObj.stdout.toString("utf8")}`);
            let uResponse;
            try {
                uResponse = JSON.parse(pObj.stdout.toString("utf8"));
            } catch (eCli) {
                throw new AppErr(
                  `Got non-JSON fetch response from 'snc'.  ${eCli}:
${pObj.stdout.toString("utf8")}`);
            }
            //console.debug(uResponse);
            if (typeof uResponse === "object" && "error" in uResponse) {
                cycle.upload = undefined;
                throw new AppErr(
                  `snc failure for fetch request\n${JSON.stringify(uResponse.error, null, 2)}`);
            }
            z.object({result: z.object({}).passthrough()}).parse(uResponse);
            cycle.upload = "done";
        }
    } else {
        //Can't use validate because retrieval of JSON sys property SOMETIMES gets as an object:
        if (typeof response.data !== "string") {
            // Server is sending a GlideRecord.getValue() with mime type text/plain.
            // I don't know how JSON strings are sometimes making it to use as objects???
            console.warn(`We received a ${typeof response.data} rather than a string.
Due to this, we can't determine or display the delta.`);
            return;
        }
        prevRevData = response.data;
        prevDataHasCRs = prevRevData.includes("\r");
    }
    if (typeof prevDataHasCRs !== "boolean")
        throw new Error("Assertion failed.  Variable 'prevDataHasCRs' is undefined");
    console.debug("Received", prevRevData);
    if (hasCRs) {
        if (!prevDataHasCRs) prevRevData = prevRevData.replace(/\n/g, "\r\n");
    } else if (prevDataHasCRs) prevRevData = prevRevData.replace(/\r/g, "");
    prevRevData = `${prevRevData}${hasCRs ? "\r\n" : "\n"}`;
    if (yargsDict.f) {
        if (!cycle.bytes) {
            // "wx" because we must not overwrite, even if somebody just created the file
            fs.writeFileSync(file, prevRevData, { flag: "wx" });
            return;
        }
        if (cycle.text === prevRevData) {
            console.info("No change");
            return;
        }
    }
    compare(prevRevData, cycle.bytes);
    if (yargsDict.f) console.error(
      `If you wish to overwrite local file '${file}' then remove it yourself and re-run.`);
}

/**
 * Runs the comparator on the remote content and the local content of this cycle
 */
function compare(remoteText, localBytes) {
    const tmpPrefix = path.join(os.tmpdir(),
      `${progName.replace(/[.][^.]*$/, "")}-${process.pid}`);
    const tmpSuffix = path.extname(file) || ".txt";
    const prevRevFile = `${tmpPrefix}${tmpSuffix}`;
    const snapshotFile = `${tmpPrefix}-local${tmpSuffix}`;
    try {
        console.debug("Writing prevRevFile file:", prevRevFile);
        fs.writeFileSync(prevRevFile, remoteText);
        // Some people edit the local file in their comparator, so use a copy only if we have to
        let localFile = path.normalize(file);
        if (!isFileContent(localBytes)) {
            console.warn(`'${file}' has changed again.  Comparing a copy of what we read before.`);
            localFile = snapshotFile;
            fs.writeFileSync(snapshotFile, localBytes);
        }
        console.info(`Executing: ${comparatorCmd}`, prevRevFile, localFile);
        const pObj = child_process.spawnSync(  // eslint-disable-line camelcase
          format(comparatorCmd, prevRevFile, localFile), {
            shell: true,
            stdio: ["ignore", "pipe", "pipe"],
          });
        const cfFailure = childFailure(pObj);
        if (cfFailure) throw new AppErr(`Comparator invocation failure: ${cfFailure}`);
        console.info(pObj.stdout.toString("utf8"));
        // Many of the comparators will return non-0 if the files differ, as we intend.  We know
        // the other exit values only of the default ones, and for others can just display stderr.
        const isDefault = [DEFAULT_CF_CMD_UNIX, DEFAULT_CF_CMD_WIN].includes(comparatorCmd);
        const stderr = pObj.stderr.toString("utf8");
        if (NOT_EXECUTED_STATUSES.includes(pObj.status) || isDefault && pObj.status > 1)
            throw new AppErr(`Comparator failed with exit value ${pObj.status}.\n${stderr}`);
        if (stderr) console.error(`Did the comparator fail?\n${stderr}`);
    } finally {
        for (const tmpFile of [prevRevFile, snapshotFile]) try {
            fs.rmSync(tmpFile, { force: true });
        } catch (rmE) {
            console.warn(`Failed to remove temporary file: ${rmE.message}`);
        }
    }
}

/**
 * @returns boolean for whether the local file still has the given content
 */
function isFileContent(bytes) {
    try {
        return fs.readFileSync(file).equals(bytes);
    } catch (_dummyReadE) {
        return false;
    }
}

/**
 * Does the remote work of a cycle.  Resolves when all of it is finished, including the comparison.
 */
async function transfer(cycle) {
    const queryStrings = [];
    for (let i = 0; i < uploadEntry.keyFields.length; i++)
        queryStrings.push(`${uploadEntry.keyFields[i]}=${uploadEntry.keyValues[i]}`);
    if (profile) {
        if (uploadEntry.appScope) queryStrings.push(`sys_scope.scope=${uploadEntry.appScope}`);
        if (yargsDict.v) console.info(`Will fetch previous value with profile ${profile}`);
        const pObj = require("child_process").spawnSync("snc", [
          "-p",
          profile,
          "--no-verbose",
          "--no-interactive",
          "--output", "json",  // This is global default but may be overridden in profiles
          "record",
          "query",
          "--displayvalue",
          "--limit", 2,
          "-t", uploadEntry.table,
          "-q", queryStrings.join("^"),
          `--fields=sys_id,${uploadEntry.dataField}`,
        ], { stdio: ["ignore", "pipe", "pipe"], });
        const fetchFailure = childFailure(pObj);
        if (fetchFailure)
            throw new AppErr(`snc fetch invocation failure.\n${fetchFailure}`);
        // Crappy 'snc' returns 0 even if it fails catastrophically, and (incredibly) writes
        // fatal error messages to stdout rather than stderr.  So we can't depend on .status
        // or .stderr.
        if (pObj.status !== 0)  // Will probably never work with 'snc'
            throw new AppErr(
              `'snc' fetch invocation failed with value ${pObj.status}.  Stderr:
${pObj.stderr.toString("utf8")}

Stdout:
${pObj.stdout.toString("utf8")}`);
        let response;
        try {
            response = JSON.parse(pObj.stdout.toString("utf8"));
        } catch (eCli) {
            throw new AppErr(
              `Got non-JSON fetch response from 'snc'.  ${eCli}:
${pObj.stdout.toString("utf8")}`);
        }
        //console.debug(response); // responseHandler will echo it
        if (typeof response === "object" && "error" in response) throw new AppErr(
          `snc failure for fetch request\n${JSON.stringify(response.error, null, 2)}`);
        //validate(response, { result: "object[]" });
        cycle.failureStatus = 1;
        await responseHandler(response, cycle);
    } else {
        const instanceUrl = `https://${instName}.service-now.com`;
        const apiPath = yargsDict.r || yargsDict.c ?
          `/api/now/v2/table/${uploadEntry.table}` :
          `/api/${apiScope}/${apiName}/${uploadEntry.table}/${uploadEntry.dataField}`;
        const url = `${instanceUrl}${apiPath}`;
        if (uploadEntry.appScope && (yargsDict.r || yargsDict.c))
            queryStrings.push(`sys_scope.scope=${uploadEntry.appScope}`);
        const opts = {
            method: yargsDict.r || yargsDict.c ? 'get' : 'patch',
            url,
            params: yargsDict.r || yargsDict.c ? {
              sysparm_query: queryStrings.join("^"),
              sysparm_fields: uploadEntry.dataField,
              sysparm_limit: 2,
            } : {
              query: queryStrings.join("^"),
            },
        };
        if (uploadEntry.appScope && !yargsDict.r && !yargsDict.c)
            opts.params.appscope = uploadEntry.appScope;
        // Resolve only from the work area, never sn-developer, PATH, or NODE_PATH.
        let sdkDirectory = process.env.SN_DEVELOPER_SDK_DIR;
        if (sdkDirectory === undefined) {
            let searchDirectory = process.cwd();
            while (searchDirectory) {
                const candidate = path.join(searchDirectory, "node_modules/@servicenow/sdk");
                if (fs.existsSync(candidate)) {
                    sdkDirectory = candidate;
                    break;
                }
                const parentDirectory = path.dirname(searchDirectory);
                searchDirectory = parentDirectory === searchDirectory ? null : parentDirectory;
            }
        } else if (!sdkDirectory.trim() || !path.isAbsolute(sdkDirectory)) {
            throw new AppErr(
              "SN_DEVELOPER_SDK_DIR must be an absolute SDK package directory path.");
        }
        if (!sdkDirectory)
            throw new AppErr(`OAuth requires a separately installed '@servicenow/sdk'.
No SDK was found in node_modules under the working directory or its ancestors.
Install SDK in your work area using its required overrides, or set SN_DEVELOPER_SDK_DIR
to the absolute path of an existing node_modules/@servicenow/sdk directory.`);
        const sdkManifestPath = path.join(sdkDirectory, "package.json");
        let sdkManifest;
        try {
            sdkManifest = JSON.parse(fs.readFileSync(sdkManifestPath, "utf8"));
        } catch (e) {
            throw new AppErr(`Cannot read SDK manifest '${sdkManifestPath}': ${e.message}`);
        }
        if (sdkManifest?.name !== "@servicenow/sdk")
            throw new AppErr(`Not an '@servicenow/sdk' package: ${sdkManifestPath}`);
        const sdkBin = typeof sdkManifest.bin === "string" ?
          sdkManifest.bin : sdkManifest.bin?.["now-sdk"];
        if (typeof sdkBin !== "string" || !sdkBin)
            throw new AppErr(`SDK has no 'now-sdk' CLI entry: ${sdkManifestPath}`);
        const sdkCliPath = path.resolve(sdkDirectory, sdkBin);
        if (!fs.existsSync(sdkCliPath) || !fs.statSync(sdkCliPath).isFile())
            throw new AppErr(`SDK CLI entry is missing or not a file: ${sdkCliPath}`);
        if (yargsDict.v) {
            console.warn(`OAuth SDK ${sdkManifest.version}: ${sdkManifestPath}`);
            console.warn(`Runtime: Node ${process.version}; Axios ${axios.VERSION}`);
        }

        // A Node-only override avoids changing proxy settings shared with other tools.
        const proxyEnvName = process.env.SN_NODE_HTTPS_PROXY === undefined ?
          "SN_HTTPS_PROXY" : "SN_NODE_HTTPS_PROXY";
        const proxyUrl = process.env[proxyEnvName];
        // Copy settings for SDK and request-local proxying; do not change process.env.
        const sdkEnv = {...process.env};
        const ignoredAuthEnv = [
            "SN_SDK_INSTANCE_URL", "SN_SDK_SESSION_BEARER_TOKEN",
            "SN_SDK_SESSION_TOKEN", "SN_SDK_SESSION_COOKIE",
            "SN_OAUTH_TOKEN", "SN_OAUTH_INSTANCE",
        ];
        for (const name of Object.keys(sdkEnv)) {
            if (ignoredAuthEnv.includes(name.toUpperCase()) ||
              proxyUrl !== undefined && /^(HTTPS_PROXY|NODE_USE_ENV_PROXY)$/i.test(name))
                delete sdkEnv[name];
        }
        if (proxyUrl !== undefined) {
            sdkEnv.HTTPS_PROXY = proxyUrl;
            sdkEnv.NODE_USE_ENV_PROXY = "1";
            // Axios 1.21.1 detects proxyEnv; proxy:false would force a direct connection.
            opts.httpsAgent = new HttpsAgent({ proxyEnv: sdkEnv });
        }
        // Use the selected SDK for sign-in, not npm exec's working-directory/package lookup.
        // Quote paths for Bash, including Git for Windows; never resolve another SDK via npm.
        const loginCommand = [
            ...proxyUrl === undefined ? [] : [
                `HTTPS_PROXY="$${proxyEnvName}" https_proxy="$${proxyEnvName}"`,
                "NODE_USE_ENV_PROXY=1",
            ],
            ...[process.execPath, sdkCliPath].map(filename => {
                const shellPath = process.platform === "win32" ?
                  filename.replace(/\\/g, "/").
                    replace(/^([A-Za-z]):/, (_dummyM, drive) => `/${drive.toLowerCase()}`) :
                  filename;
                return `'${shellPath.replace(/'/g, "'\\''")}'`;
            }),
            `auth --add ${instanceUrl}`,
            `--type oauth --alias ${instName}`,
        ].join(" \\\n  ");
        // eslint-disable-next-line camelcase
        const authResult = child_process.spawnSync(process.execPath, [
            sdkCliPath,
            "auth", "--print", instName, "--format", "env",
        ], {
            env: sdkEnv,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 60000,
            windowsHide: true,
        });
        if (authResult.error || authResult.signal)
            throw new AppErr(`SDK token retrieval for '${instName}' could not complete: ${
              authResult.error?.code || authResult.signal}. No API request sent.`);
        if (authResult.status !== 0) {
            const sdkError = stripVTControlCharacters(authResult.stderr || "").
              replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 [redacted]").
              replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@").
              replace(/\b([\w-]*token|client_secret|password)(["']?\s*[:=]\s*)\S+/gi,
                "$1$2[redacted]");
            const networkError = sdkError.match(
              /\b(?:EACCES|ECONN\w+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b/i) ||
              sdkError.match(
              /\b(?:EHOSTUNREACH|ENETUNREACH|EPROTO|CERT_\w+|ERR_TLS_\w+)\b/i) ||
              sdkError.match(
              /\b(?:DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)\b/i) ||
              sdkError.match(
              /\bUNABLE_TO_(?:VERIFY_LEAF_SIGNATURE|GET_ISSUER_CERT_LOCALLY)\b/i) ||
              sdkError.match(
              /(?:proxy authentication|certificate|TLS connection|\b407\b)/i);
            if (networkError)
                throw new AppErr(`Token retrieval for '${instName}' failed: ${networkError[0]}.
Check proxy/network access and CA trust; this is not evidence of a bad login.`);
            const missingCredential = /(?:credential|alias|authentication)/i.test(sdkError) &&
              !/(?:keychain|decrypt|encryption|credential manager)/i.test(sdkError) &&
              (/(?:\bno\b|missing|not (?:found|exist|configured|authenticated|be found))/i.
                test(sdkError) || /(?:cannot|could not|unable to) find/i.test(sdkError));
            if (/\b(?:invalid_grant|access_denied|invalid_token)\b/i.test(sdkError) ||
              missingCredential)
                throw new AppErr(`OAuth sign-in is missing or invalid for '${instName}'.
Run this command, then retry:
${loginCommand}`);
            const sdkCause = sdkError.match(/^\s*Caused by:\s*(.+)$/m)?.[1] || sdkError.trim();
            // Never expose SDK stdout: it is a credential channel, even on failure.
            throw new AppErr(`SDK token retrieval failed for '${instName}' (${
              authResult.status}). No API request sent.\n${sdkCause || "No SDK diagnostic."}`);
        }
        // Parse the two documented exports as data. Never eval shell output.
        const printedInstance = authResult.stdout.match(
          /^export SN_SDK_INSTANCE_URL=(["']?)(https:\/\/[^\s"';]+)\1;?\r?$/m);
        const printedToken = authResult.stdout.match(
          /^export SN_SDK_SESSION_BEARER_TOKEN=(["']?)([A-Za-z0-9._~+/-]+=*)\1;?\r?$/m);
        if (!printedInstance || !printedToken)
            throw new AppErr(
              `SDK did not return OAuth credentials for '${instName}'.
Use an SDK with 'auth --print' support and sign in:
${loginCommand}`);
        if (printedInstance[2].replace(/\/$/, "") !== instanceUrl)
            throw new AppErr(
              `Saved SDK alias '${instName}' belongs to a different instance.
No API request sent. Correct the saved login:
${loginCommand}`);
        const bearerToken = printedToken[2];
        const authOpts = {
            auth: null, // Do not let inherited Axios Basic-auth defaults override the header.
            headers: { Authorization: `Bearer ${bearerToken}` },
        };
        if (yargsDict.v)
            console.warn(`Will send request to: ${url}\nwith method and params:`, {
                method: opts.method,
                params: opts.params,
            }); // Warn level so does not intermix with stdout; never log authOpts.
        if (!yargsDict.r && !yargsDict.c) opts.data = { "content": cycle.payload };
        const isUpload = !yargsDict.r && !yargsDict.c;
        let response;
        cycle.failureStatus = 1;
        if (isUpload) cycle.upload = "sent";
        try {
            response = await axios({...opts, ...authOpts});
        } catch (e) {
            if (!axios.isAxiosError(e)) throw e;
            // A gateway may give a 5xx status even though the instance did the work
            if (NOT_SENT_CODES.includes(e.code) || e.response?.status < 500)
                cycle.upload = undefined;
            const responseData = e.response?.data;
            const serverMessage = typeof responseData === "string" ? responseData :
              [responseData?.error?.message, responseData?.error?.detail].
                filter(value => typeof value === "string").join("\n");
            const responseInfo = e.response ?
              `Response: HTTP ${e.response.status}; server=${
                e.response.headers?.server || "unspecified"}; content-type=${
                e.response.headers?.["content-type"] || "unspecified"}` : "";
            const failureMessage = e.response?.status === 401 ?
              `OAuth authorization was rejected by '${instName}'.
Sign in, then rerun the operation:
${loginCommand}` : `Request to '${instName}' failed: ${e.message}
${responseInfo}
${serverMessage}`;
            // Redact before truncation; never pass Axios config/request objects to logging.
            throw new AppErr(stripVTControlCharacters(failureMessage).
              replaceAll(bearerToken, "[redacted]").
              replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 [redacted]").
              replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@").
              replace(/\b([\w-]*token|client_secret|password)(["']?\s*[:=]\s*)\S+/gi,
                "$1$2[redacted]").slice(0, 2000));
        }
        if (isUpload) cycle.upload = "done";
        await responseHandler(response, cycle);
    }
}
