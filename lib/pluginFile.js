"use strict";

const fs = require("fs");
const path = require("path");

const CANDIDATE_DIRS = [
    path.join(__dirname, "../node_modules/@admc.com/eslint-plugin-sn"),
    path.join(__dirname, "../../eslint-plugin-sn"),
];

/**
 * All of our scripts must use this, so that they all use the same installation of the plugin.
 *
 * @param fileName of a file at the top level of module eslint-plugin-sn
 * @returns path of the file in our own dependencies, or else in a sibling module
 */
module.exports = fileName => {
    const filePath = CANDIDATE_DIRS.map(dir => path.join(dir, fileName)).find(fs.existsSync);
    if (!filePath) throw new Error("Installation consistency failure.  "
      + `'${fileName}' from eslint-plugin-sn module not found.`);
    return filePath;
};
