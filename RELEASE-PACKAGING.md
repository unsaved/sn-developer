# Standard npm publication

Run **plain `npm publish` from this repository root**. npm builds and publishes the package itself. No tarball argument, release wrapper, SDK bundle, or consumer install hook is required.

## One-time verification of this change

On the publishing workstation, with the intended source changes applied:

```bash
npm ci && npm run test:packaging
```

The test uses a disposable copy of the checkout and a loopback-only registry. It does not publish to npmjs or Nexus, read registry credentials, authenticate to ServiceNow, or change your source checkout. Its temporary directory and diagnostic log paths are printed. It verifies:

1. Ordinary `npm pack` produces the SDK-free, repaired AJV bundle and restores the original dependency files.
2. Plain `npm publish` sends the same package payload to the local test registry, with the original dependency tree already restored before transmission.
3. A deliberately failed tarball write leaves a recoverable backup, and `pack:restore` restores the original dependency bytes.

Both publisher scripts are linted first using this checkout's ESLint configuration. Real URI, AJV and ESLint runtime checks run inside each preparation. No test bypass is provided by the production helper.

Success is the final line:

```text
PASS: standard npm publishing workflow verified locally
```

This is publisher-side validation, not proof that Nexus will serve a new release. The next patch must still pass the real publication, Nexus installation and existing integration runner.

## Release sequence

Commit the implementation changes first. The next release remains a **patch in the current minor line**. From a clean checkout, using remote `origin` and the default `v` tag prefix:

```bash
npm version patch &&
releaseVersion=$(node -p 'require("./package.json").version') &&
git push origin HEAD "v$releaseVersion" &&
npm publish
```

`npm version` creates the version commit and tag. `npm publish` uses your normal configured registry and authentication. No command in the packaging helper publishes to any registry.

Reserve the next minor `x.y.0` until the patch has passed **plain publication -> Nexus download/install -> existing automated integration checks**, with the SDK remaining external. Keep global `sn-developer` as the primary supported installation and project-local installation as a supported alternative. Permanent workstation changes stay deferred until that release work is complete.

## What the hooks do

`prepack` stages the existing installed dependencies, checks the source manifest/lock agreement and SDK exclusion, and applies the already-required repair to AJV 6.15.0. AJV's URI resolver uses `uri-js-replace` 1.0.3 under that package's real name; the old `uri-js` payload and unrebuilt browser bundles are excluded. Real URI/AJV/ESLint regression checks and npm's dependency/file-list checks must pass.

The hook then temporarily swaps the verified generated `node_modules` tree into place so **npm's own pack operation** reads it. It does not rewrite `package.json`, `package-lock.json`, command sources, or dependency versions. `SN-DEVELOPER-BUNDLE.json` carries the repair provenance in the publication; it replaces the old staged-manifest-only provenance field.

`postpack` restores the original `node_modules` and removes the generated report. npm runs this hook after packing and before registry transmission. The backup and staged files are excluded from both Git and publication. Hooks do not execute for ordinary registry installs by end users.

Internal `npm pack` calls are offline dry-run file-list checks with lifecycle scripts disabled to prevent recursion. They neither create the release artifact nor publish it. Never disable lifecycle scripts on the outer `npm pack` or `npm publish` command.

## Interrupted packaging

Do not run concurrent installs, builds, packs or publishes in the same checkout. A preparation error triggers immediate restoration. If npm fails after preparation or a process is interrupted before `postpack`, stop any running pack/publish process and run:

```bash
npm run pack:restore
```

The recovery hook is idempotent. Do not delete `.sn-pack-state` manually: it may contain the original dependency tree. A subsequent pack refuses an existing backup rather than guessing whether another packaging operation is active.

## Source changes and compatibility

The submitted source is version **3.11.7**. This change does not bump that version, change the dependency lockfile, or modify runtime command code. It replaces `pack:release` with standard `prepack`/`postpack` hooks and `test:packaging`. The old `test:external-sdk` script entry was removed because its target `testExternalSdk/test.mjs` is absent from the submitted HEAD archive; no runtime code or existing test file was removed.

The publishing workstation reports Node **26.8.2** and npm **12.0.2**. Run the one verification command above there. The secure-workstation Node/npm/SDK setup does not need upgrading for this publisher-only change.

## References

- npm lifecycle documentation: https://docs.npmjs.com/cli/v12/using-npm/scripts/
- npm 12.0.2 pack implementation: https://github.com/npm/cli/blob/v12.0.2/workspaces/libnpmpack/lib/index.js
- npm 12.0.2 publish implementation: https://github.com/npm/cli/blob/v12.0.2/lib/commands/publish.js
