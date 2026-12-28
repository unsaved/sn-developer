"use strict";

// Preloaded into the scripts under test, so that no request can leave this computer.
// Env variable SN_TEST_REQUEST_LOG is the file to log requests to, one JSON object per line.
// Env variable SN_TEST_HTTP is JSON with these optional members:
//   remote:    current content of the field on the fake instance
//   delay:     milliseconds before responding
//   status:    HTTP status to fail with
//   errorCode: network error to fail with, such as "ECONNRESET"
const fs = require("fs");
const Module = require("module");
const originalLoad = Module._load;
const { remote = "old content", delay = 0, status, errorCode } =
  JSON.parse(process.env.SN_TEST_HTTP || "{}");
const log = entry =>
    fs.appendFileSync(process.env.SN_TEST_REQUEST_LOG, `${JSON.stringify(entry)}\n`);

const fakeRequest = AxiosError => async config => {
    const { method, url, params, data } = config;
    log({ event: "request", method, url, params, content: data?.content });
    await new Promise(resolve => { setTimeout(resolve, delay); });
    log({ event: "response", method });
    if (errorCode) throw new AxiosError(`Fake ${errorCode}`, errorCode, config, {});
    if (status) throw new AxiosError(`Fake HTTP ${status}`, "ERR_BAD_REQUEST", config, {},
      { status, headers: {}, data: { error: { message: "Fake server message" } } });
    return { status: 200, headers: {}, data: method === "get" ?
      { result: [{ [params.sysparm_fields]: remote }] } : remote };
};

Module._load = function(request, ...args) {
    const loaded = originalLoad.call(this, request, ...args);
    if (request !== "axios") return loaded;
    return Object.assign(fakeRequest(loaded.AxiosError), {
        AxiosError: loaded.AxiosError, isAxiosError: loaded.isAxiosError, VERSION: "fake",
    });
};
