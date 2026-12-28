"use strict";

/**
 * Tells whether a child process ran to completion, which says nothing about its success.
 * If it didn't, then its status, stdout and stderr may be null.
 *
 * @param result from child_process.spawnSync
 * @returns undefined if child exited by itself, otherwise a description of what went wrong
 */
module.exports = ({ error, signal, status }) => {
    if (error) return error.message;
    if (signal) return `Terminated by signal ${signal}`;
    return Number.isInteger(status) ? undefined : "No exit value";
};
