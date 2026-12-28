# Pre-nowsdk enhancements plan

Written 2026-12-28 against `sn-developer` 3.12.0 (commit `b082009`), to be built on `@admc.com/eslint-plugin-sn` 3.21.0.

This merges two inputs with a review of the current code. For this work, use this file instead of them:

- **Transfer packet**: `sn-developer-implementation-transfer-2026-12-28.md`. IDs like M04 and W01 refer to its acceptance matrix (section 11).
- **Plugin report**: `handback-report-3.21.0.md` in the plugin project's `local/`.

`doc/` is in a public repository and is currently published to npm, so employer, instance and work-area details stay out of this file. They are in the packet.

## 1. Scope

Fixes and small improvements for existing users of `snUpload`, `snMultiUpload` and `snLintHtmlReport`, plus one repeated defect in `snVersions`.

**Not in scope:** anything needed only for nowsdk or an IDE (`sys_module`, Fluent, workspace discovery, editor integration), directory monitoring, automatic network retries, ESLint 10, `snVersions` OAuth, and changes to the `uploadmap.txt` format.

**Must keep working:** the external SDK lookup, OAuth alias and instance check, proxy handling, credential redaction, `snc` transport, `uploadmap.txt` matching, newline handling, `-f` overwrite protection, and the AJV packaging repair.

## 2. Confirmed defects

"Ran" means reproduced on 2026-12-28 in a scratch copy with plugin 3.21.0 and a stubbed transport. "Read" means found in the code only.

| # | Defect | Evidence |
|---|---|---|
| 1 | `-m 0` and `-m abc` do a one-shot **upload** | Ran |
| 2 | `-l -n` **uploads**, and skips lint. `-l -c` does a remote compare, and skips lint | Ran |
| 3 | `-f` and `-F` are missing from the mutual-exclusion check, so `-f -l`, `-F -r` and `-m -f` are accepted | Ran |
| 4 | `-m` can't be combined with `-l` or `-L` | Read |
| 5 | With `-n -m`, removing the file **re-uploads the old content on every poll** (5 uploads in 4 seconds) | Ran |
| 6 | With `-c -m`, removing the file repeats the remote compare on every poll | Ran |
| 7 | A lint rejection, or removal of the file, ends a default monitor | Ran |
| 8 | A default monitor lints on every poll, even if nothing changed | Read |
| 9 | Source is read separately for lint, upload and compare, so what was linted may not be what is uploaded | Read |
| 10 | Polls aren't held back while a request is pending. An overlapping cycle overwrites the shared `localFileText` and `fileHasCRs` | Read |
| 11 | Rejected source and a failed linter both give "Lint check failed" and exit 10 | Ran |
| 12 | Launch failures print `undefined`: `pObj.message` should be `pObj.error.message`. 3 places in `snUpload`, 3 in `snVersions` | Ran (the Node behavior) |
| 13 | A comparator that can't be found gives exit 0 | Ran |
| 14 | `snMultiUpload` exits 0 when a file fails | Ran |
| 15 | `snLintHtmlReport` treats a failed lint run like a report, then fails in the merger with a stack trace | Ran |
| 16 | `snLintHtmlReport` looks for the plugin in the opposite order from `snUpload`, so the two can use different versions | Read |
| 17 | Lint-only use demands an instance and REST scope, contrary to the README | Ran |
| 18 | ENTER, the normal way to stop a monitor, exits 1 | Ran |
| 19 | Help omits `-c`, `-l`, `-f`, `-F`, `-L`, `-R` and `--version` from the syntax, and has the typos the packet lists | Read |

**Not in either input:**

| # | Defect | Evidence |
|---|---|---|
| 20 | The first Ctrl-C in a terminal doesn't stop a monitor. It only closes the ENTER prompt, and monitoring continues | Ran |
| 21 | `-d` writes debug lines to stdout, ahead of the HTML from `-L`. The monitor prompt also goes to stdout | Ran / Read |
| 22 | A poll can catch a file while an editor is still writing it, and act on an empty or partial file | Read |
| 23 | `-m` above 2147483647 overflows Node's timer, which then fires continuously | Read |
| 24 | `npm run snLint` and `uploadmap.txt` name four validator scripts that are no longer in `resources/` | Read |

## 3. Design

### 3.1 Switches

Checked on what the user typed, before any switch is derived from another and before any other work:

- At most one of `-f`, `-F`, `-l`, `-L`, `-r`, `-R`.
- `-m` is refused with `-f`, `-F`, `-r`, `-R`. It is allowed alone and with `-n`, `-c`, `-l`, `-L`.
- `-l` and `-L` are refused with `-n` or `-c`.
- `-m` must be an integer from 1 to 2147483647. The test is whether it was given, not whether it is truthy.

`-l` and `-L` skip the instance, scope, SDK and comparator setup entirely. They still require a mapping with `lint_alt`. This is a small local change, so the packet's optional item is included.

### 3.2 One snapshot for each cycle

Read the file once, as a buffer. Lint input, change detection, upload payload and the local side of the comparison all come from it. Keep it in a per-cycle object instead of the present module-level variables.

**Lint through stdin:** `snLint -p -t TABLE [-a ALT] path < snapshot`. The path is only a label, so reports show the real file name. In 12 combinations (accepted, rule errors, parse error; text and HTML; with and without `-r`), stdout matched file mode exactly, apart from the HTML timestamp.

**This changes the exit contract.** The plugin report's "1 means rejected" applies to file mode. With `-p` the value is the number of findings:

| `snLint -p` result | Meaning | Action |
|---|---|---|
| 0 | Accepted | Continue |
| 1-250 | Source rejected | Don't upload. A monitor continues |
| Anything else, a signal, or a launch error | Lint didn't complete | Don't upload. Report a tool failure and stop |

**Comparison:** pass the live path if its content still equals the snapshot, otherwise a temporary copy. Always passing a copy would break custom comparators in which people edit the local file.

### 3.3 Monitor loop

Replace `setInterval` with a loop that waits, runs one full cycle, and only then waits again. Cycles can't overlap or queue, so no busy flag is needed. This requires `transfer()` and both transports to return promises that settle when the work is really finished.

Each cycle:

1. Read the file. If that fails, retry twice within about 2 seconds, then stop with the path and cause.
2. If the content equals the last evaluated content, do nothing more.
3. Read again after about 100 ms, until two reads in a row match (defect 22).
4. Record the content as evaluated, so a rejected revision is reported only once.
5. Run the selected action: lint and upload, `-n` upload, `-c` compare, or `-l`/`-L` lint.

Startup still only records a baseline. It doesn't lint, compare or upload.

| Event | Monitor |
|---|---|
| Source rejected | Continues |
| Brief read failure | Retries, then continues |
| Lasting read failure; tool, configuration, authentication or remote failure | Stops |
| Upload succeeded but comparison failed | Stops, and says that the **upload succeeded** |

There are no automatic retries of uploads. Because a restart takes a new baseline, a failure message says that restarting won't send the saved revision, and to run `snUpload` once without `-m`. If a request was sent but no response came, it says to check the instance first.

**Stopping:** ENTER or Ctrl-C lets the current cycle finish, then exits. A second one exits at once, and warns if an upload may already have been sent.

### 3.4 Comparator

A nonzero exit usually just means "different", so it can't be the test for failure. Treat these as failures: launch error, signal, status 126, 127 or 9009, and status above 1 from the two default commands. In other cases, output on stderr stays a warning, as now. Delete temporary files on every path.

### 3.5 Shared code

Two small modules, each with more than one user: one that finds the plugin's files (nested first, then sibling, as `snUpload` does now), and one that describes a child-process failure. Everything else stays in the existing scripts. `snVersions` gets only the defect 12 fix.

## 4. Decisions

Approved by Blaine on 2026-12-28.

| | Question | Decision |
|---|---|---|
| A | How do callers tell rejected source from a failure? Both are 10 now | `snUpload` exits **2** for rejected source. 10 and 1 keep their present uses. `snLintHtmlReport` needs this distinction |
| B | `snMultiUpload` exit value if any file fails | **1**, after processing all files. 11 stays for its own errors |
| C | Exit value for a deliberate stop | ENTER **0**, Ctrl-C **130** |
| D | `-m -L` writes a new HTML document to stdout after each change, so a redirected file will hold several | Allow it, as agreed in the packet, and say so in the help |
| E | `snLintHtmlReport` if one file's lint run fails | Try all files, name the failures, write **no** merged report, exit 11. Rejected source still gives a full report and exit 0 |

## 5. Work steps

Each step is one commit, with its tests. Status: steps 1 to 8 are implemented. Steps 4 and 5 share a commit because they rework the same functions.

| Step | Work | Defects | Packet cases |
|---|---|---|---|
| 1 | Require `eslint-plugin-sn` `^3.21.0` and update the lock file. Add the test harness and `npm test`. Exclude tests and this plan from the npm package | | P01 |
| 2 | Shared modules; subprocess error messages | 12, 16 | W02 |
| 3 | Switch validation, lint-only prerequisites, help | 1-4, 17, 19, 23 | V01-V05, P04 |
| 4 | Snapshot, lint through stdin, exit values | 9, 11, 21 | M05, M15, M21 |
| 5 | Monitor loop, read retries, stopping | 5-8, 10, 18, 20, 22 | M01-M14, M16, M17, M19, M20, M22 |
| 6 | Comparator and temporary files | 13 | M18, W06 |
| 7 | `snMultiUpload` and `snLintHtmlReport` | 14, 15 | W01, W03-W05 |
| 8 | README, release notes, stale validator entries | 24 | |
| 9 | Packaging tests, release, acceptance | | P02, P03 |

Step 3 comes early because defects 1 and 2 cause unintended uploads.

**Release notes must cover:** the new exit values; switch combinations that are now refused; and, from plugin 3.21.0, refusal of `global-es12` where the platform ignores it (PRB1971520). Affected users must change `lint_alt` to `global`, and anyone with an instance older than Brazil must set `SN_LINT_RESTRICT_ES_OVERRIDE`.

## 6. Tests

Use Node's built-in `node:test`, running the real scripts as child processes. No debugging hooks are needed in the product:

- **HTTP:** a file preloaded with `node -r` replaces `axios`, and can delay, reject or drop responses.
- **OAuth:** `SN_DEVELOPER_SDK_DIR` points to a fake SDK package.
- **`snc` and comparators:** small fake commands.
- **Lint:** the real plugin, plus a fake one for launch errors and signals.

The scratch reproduction already used the first two this way. Test files are independent and run in parallel, with short poll periods. Ctrl-C needs a pseudo-terminal, so that test is skipped on Windows.

**Added during implementation:** a monitor ignores a file that becomes empty, because empty source passes lint and an editor may be slow to write.

**Open in other code:**

- `mergeEslintHtml.js` of `eslint-plugin-sn` 3.21.0 matches "N errors" and "N warnings" but not "1 error" and "1 warning", so merged totals are too low. The rows are right. A `todo` test in `test/wrappers.test.js` reproduces it.
- The Update Set export `resources/sn-developer_service-US.xml` has an older version of `resources/update-wsop.js`, which works the same. During the live check: upload the script with `snUpload`, test an upload through it, then export the Update Set again. Don't edit the XML by hand, because its records have payload hashes.

## 7. Release and acceptance

By the rule in `RELEASE-PACKAGING.md`, release a patch (**3.12.1**) first, and **3.13.0** only after registry and integration acceptance. Record each of these separately, since passing one doesn't show another:

1. `npm test`, `npm run lint`, `npm run test:packaging`
2. Global and project-local installs from the packed tarball, checking which plugin version is really used
3. Publication
4. Corporate registry: install without specifying a version, then check the versions of both packages. This is also still open for plugin 3.21.0
5. Live monitor check on a nonproduction instance: rejected then corrected source, upload and readback, brief file removal, target restored

Upgrading a standalone global plugin doesn't change the copy nested in `sn-developer`. With the `^3.21.0` requirement, `npm up -g @admc.com/sn-developer` will have to replace an older nested copy.

**Not tested so far:** Windows. The `fc` exit values, status 9009, Ctrl-C and stdin lint need a check there before 3.13.0.
