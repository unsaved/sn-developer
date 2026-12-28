"use strict";

// Prints both files, and like 'diff' exits with 1 if they differ
const fs = require("fs");
const [remote, local] = process.argv.slice(2).map(file => fs.readFileSync(file, "utf8"));
console.info(JSON.stringify({ remote, local }));
process.exitCode = remote === local ? 0 : 1;
