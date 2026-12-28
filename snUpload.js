#!/usr/bin/env node

"use strict";

const fs = require("fs");
const { z } = require("zod");
const axios = require("axios");
const { Agent: HttpsAgent } = require("node:https");
const { AppErr, mkAppThrowableHandler, getAppVersion, isPlainObject } =
  require("@admc.com/apputil");
const UploadMap = require("./lib/UploadMap");
const childFailure = require("./lib/childFailure");
const pluginFile = require("./lib/pluginFile");
const { format, stripVTControlCharacters } = require("util");
const checksum = require("checksum");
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
$0 -l|L [-dq] file.ext                  Lint only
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
    SN_RESTAPI_NAME:    Name of the WS upload definition name.  Defaults to 'sndev'.`.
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
        + "and acts when the content changes.  Does not upload or compare at startup.",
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
const DEFAULT_CF_CMD_UNIX = "diff --color=always -U3 '%s' '%s'";
const DEFAULT_CF_CMD_WIN = 'fc "%s" "%s"';

if (!yargsDict.d) console.debug = () => {};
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

let file, fileExt, fileHasCRs, comparatorCmd, lastChecksum;
const isUnixShell = process.env.SHELL !== undefined;
const lintStrict = process.env.SN_LINT_STRICT !== undefined;
let profile, instName, uploadEntry, localFileText;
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
            fileExt = file.replace(/.*[.]/, "");
            if (fileExt === "") fileExt = null;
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
    if (yargsDict.m) {
        lastChecksum = checksum(fs.readFileSync(file, "utf8"));
        if (!lastChecksum) throw new Error("Assertion failed.  First checksum empty.");
        setInterval(() => {
            try {
                transfer();
            } catch (err) {
                mkAppThrowableHandler(10)(err);
            }
        }, yargsDict.m);
    } else {
        transfer();
    }
} catch (err) {
   mkAppThrowableHandler(10)(err);
}
if (yargsDict.m) {
    const rl = require("readline").createInterface({
        input: process.stdin,
        output: process.stdout
    });
    rl.question(`Monitoring '${file}'.  Hit ENTER to exit.\n`,
      () => { rl.close(); process.exit(1); });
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
    return actions.length > 0 ? `Switch -m can't be used with -${actions[0]}` : undefined;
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

async function responseHandler(response) {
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
            if (prevDataHasCRs && !fileHasCRs) prevRevData = prevRevData.replace(/\r/g, "");
            if (!yargsDict.f) {
                process.stdout.write(`${prevRevData}${fileHasCRs ? "\r\n" : "\n"}`);
                return;
            }
        }
        if (profile && !yargsDict.r && !yargsDict.c) {  // Execute update
            const changes = {};
            changes[uploadEntry.dataField] = localFileText;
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
            if (typeof uResponse === "object" && "error" in uResponse)
                throw new AppErr(
                  `snc failure for fetch request\n${JSON.stringify(uResponse.error, null, 2)}`);
            z.object({result: z.object({}).passthrough()}).parse(uResponse);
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
    // fileHasCRs has obvious meaning if 'file' exists.  If not then we INTEND to have CRs.
    if (typeof fileHasCRs !== "boolean")
        throw new Error("Assertion failed.  Variable 'fileHasCRs' is undefined");
    console.debug("Received", prevRevData);
    const prevRevFile = yargsDict.f && !fs.existsSync(file) ? file : format("%s-%i.%s",
      path.join(os.tmpdir(), progName.replace(/[.][^.]*$/, "")),
      process.pid, fileExt === null ? "txt" : fileExt);
    if (fileHasCRs) {
        if (!prevDataHasCRs) prevRevData = prevRevData.replace(/\n/g, "\r\n");
    } else if (prevDataHasCRs) prevRevData = prevRevData.replace(/\r/g, "");
    console.debug("Writing prevRevFile file:", prevRevFile);
    fs.writeFileSync(prevRevFile, `${prevRevData}${fileHasCRs ? "\r\n" : "\n"}`);
    if (!comparatorCmd) return;  // get this if yargsDict.f and 'file' does not exist
    // If -f mode then check for no-change
    // It's just easier to compare the same files we would comparatorCmd rather than transform
    // yet again to compare in memory.
    if (yargsDict.f && fs.readFileSync(file, "utf8") === fs.readFileSync(prevRevFile, "utf8")) {
        fs.unlinkSync(prevRevFile);
        console.info("No change");
        return;
    }

    console.info(`Executing: ${comparatorCmd}`, prevRevFile, path.normalize(file));
    const pObj = child_process.spawnSync(  // eslint-disable-line camelcase
      format(comparatorCmd, prevRevFile, path.normalize(file)), {
        shell: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    const cfFailure = childFailure(pObj);
    if (cfFailure) throw new AppErr(`Comparator invocation failure: ${cfFailure}`);
    // Many of the comparators will return non-0 if the files differ, as
    // we intend.  So use stderr Buffer rather than .status to determine success.
    if (pObj.stderr.length > 0)
        console.error(`Did the comparator fail?\n${pObj.stderr.toString("utf8")}`);
    console.info(pObj.stdout.toString("utf8"));
    if (yargsDict.f) console.error(
      `If you wish to overwrite local file '${file}' then remove it yourself and re-run.`);
    fs.unlinkSync(prevRevFile);
}

function transfer() {
    const pseudoTable = MULTI_SCRIPT_TABLES.includes(uploadEntry.table)
      ? `${uploadEntry.table}.${uploadEntry.dataField}` : uploadEntry.table;
    if (!yargsDict.r && !yargsDict.n && !yargsDict.c && uploadEntry.doLint) {
        const lintSnArgs = [
            pluginFile("snLint.js"),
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
        try {
            // eslint-disable-next-line camelcase
            child_process.execFileSync(process.execPath, lintSnArgs, { stdio: "inherit" });
        } catch (_dummyNext) {
            throw new AppErr("Lint check failed");
        }
        console.warn("ESLint success");  // Warn level so does not intermix with stdout
        if (yargsDict.l) return;
    }

    if (fs.existsSync(file)) {
        // localFileText will always have \r\n and no final line delimiter
        localFileText = fs.readFileSync(file, "utf8");
        if (lastChecksum) {
            // Only and always runs when in monitor mode
            const newChecksum = checksum(localFileText);
            if (newChecksum === lastChecksum) return;
            lastChecksum = newChecksum;
        }
        fileHasCRs = localFileText.includes("\r");
        if (!fileHasCRs) localFileText = localFileText.replace(/\n/g, "\r\n");
        if (localFileText.endsWith("\r\n")) localFileText = localFileText.slice(0, -2);
    } else {
        fileHasCRs = yargsDict.R ? false : os.EOL === "\r\n";
    }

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
        responseHandler(response);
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
        if (!yargsDict.r && !yargsDict.c) opts.data = { "content": localFileText };
        axios({...opts, ...authOpts}).
          then(responseHandler).
          catch(e => {
              if (!axios.isAxiosError(e)) {
                  mkAppThrowableHandler(1)(e);
                  return;
              }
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
              mkAppThrowableHandler(1)(new AppErr(stripVTControlCharacters(failureMessage).
                replaceAll(bearerToken, "[redacted]").
                replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 [redacted]").
                replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@").
                replace(/\b([\w-]*token|client_secret|password)(["']?\s*[:=]\s*)\S+/gi,
                  "$1$2[redacted]").slice(0, 2000)));
          });
    }
}
