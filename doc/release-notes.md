# Release notes

## 3.12.2 (2026-12-29)

- **Script names in lint reports.** Reports identify each script by its pseudopath again, with the table and alt, like `sys_script_include/scoped-es12/Testing.js`. With `eslint-plugin-sn` 3.21.0 and 3.21.1 they showed only the file name as you typed it, which was a mistake. Line and column numbers are still those of your own file. `eslint-plugin-sn` 3.21.2 or later is now required.
- **Updating.** Update with `npm i -g @admc.com/sn-developer`, not `npm up -g`, which can leave you with an old `eslint-plugin-sn`. See [Updating](../README.md#updating).

## 3.12.1 (2026-12-28)

### What you may have to change

- **Exit values.** `snUpload` exits with 2 if lint rejects the source. That was 10, which now only means a failure. `snMultiUpload` exits with 1 if any file was rejected or failed. That was 0.
- **Refused switches.** `snUpload` now refuses contradictory switches, some of which used to upload: `-l` or `-L` with `-n` or `-c`; more than one of `-f`, `-F`, `-l`, `-L`, `-r`, `-R`; `-m` with `-f`, `-F`, `-r` or `-R`; and `-m` with anything but a positive integer.
- **Alt `global-es12`.** `eslint-plugin-sn` 3.21.1 or later is now required. Since 3.21.0, its lint refuses this alt for global scripts whose ES12 toggle the platform ignores (PRB1971520). If you get that message, change `lint_alt` to `global` in your `uploadmap.txt`. If any of your instances is older than Brazil, set environment variable `SN_LINT_RESTRICT_ES_OVERRIDE`. See the README of `eslint-plugin-sn`.
- **Debug messages.** `snUpload -d` writes them to stderr instead of stdout.

### Monitoring (`snUpload -m`)

- Works with `-l` and `-L`.
- Lints only when the content has changed, and continues after rejected source.
- Tolerates brief absence of the file. It no longer uploads old content when the file is missing.
- Ignores a file that becomes empty, and waits until a file is completely written.
- Never runs two operations at once, and always handles the last change.
- ENTER exits with 0, and one Ctrl-C is enough.

### Other changes

- `snUpload` uploads and compares exactly what it linted, even if the file changes meanwhile.
- `-l`, `-L` and `snLintHtmlReport` need no target instance.
- Failures of lint, `snc` and comparators are reported with their real cause, and after a failed request you are told if the upload may have taken effect.
- `snLintHtmlReport` gives correct totals. Files with exactly one error or one warning were left out of them.
- `snLintHtmlReport` names the files that it could not lint, and handles reports of more than 1 MiB.
- `snVersions` honors `SN_CF_COMMAND`, as documented. `CF_COMMAND` still works.
