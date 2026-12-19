# SDK-free sn-developer release preparation

This revision is based on the supplied Git HEAD archive whose package version is 3.11.6.
The version is intentionally unchanged. Assign the intended new version before publishing;
do not publish the modified source as another copy of the existing 3.11.6 release.

## What changed

`sn-developer` no longer depends on or bundles `@servicenow/sdk`. Its SDK-only proxy override
and Windows keyring/Rollup optional dependencies have been removed. The lockfile has been
reconciled by npm without upgrading any retained package version.

`snUpload` selects an external SDK from the working directory and its ancestors, or from the
explicit `SN_DEVELOPER_SDK_DIR` package path. It never searches its own private dependencies,
PATH, or NODE_PATH. Existing token retrieval, alias-to-instance validation, proxy handling,
credential redaction, and non-SDK transports remain in place.

## Why a packaging script remains

The supplied `scripts/pack-release.mjs` is a publisher-side release-preparation script,
not a user-workstation installer or an npm install lifecycle hook. It also corrects AJV 6's
URI backend for ESLint independently of SDK. Deleting it would discard that existing
correction. This revision removes SDK-specific preparation but retains the AJV correction
and its original real-library regression checks.

AJV 6.15.0 remains bundled. The staged copy uses uri-js-replace 1.0.3 instead of uri-js,
and omits AJV's unreconstructed browser bundles. Only the temporary staging copy is changed;
source package.json, package-lock.json, and node_modules are not modified by packaging.
The source lockfile records the upstream inputs, not the patched release output.

## Prepare a test tarball on the publishing workstation

Apply all replacement files, including the reduced packaging script and lockfile. From the
module-development repository, run:

```bash
npm ci &&
npm run test:external-sdk &&
npm run pack:release
```

`npm ci` deliberately replaces this repository's node_modules with the locked inputs.
It uses the configured registry; no registry override or quarantine bypass is supplied.
The fixture tests need no installed dependencies and can also be run directly:

```bash
node --test testExternalSdk/test.mjs
```

The packaging script requires the installed build inputs. It performs real URI/AJV/ESLint
checks in a bounded child process, checks the staged dependency graph, and checks the actual
npm pack file list for SDK or original URI.js payloads/dependency declarations. Failures
block release creation. SDK installation itself is not part of release preparation.

The verified npm package is written to:

```text
release/admc.com-sn-developer-<package-version>.tgz
```

Use that archive for an isolated test installation. It is not interchangeable with a
`git archive` source export. Do not use plain `npm pack` or `npm publish .` to bypass the
staged AJV correction. After acceptance and your normal version increment, rerun packaging
and publish the resulting verified release tarball using your normal registry configuration.

## What the automated fixture tests establish

The tests evaluate the complete snUpload.js source with controlled third-party dependencies,
real temporary filesystem layouts, and real Node subprocesses executing fixture SDK CLIs.
Axios and live SDK authentication are not used. This verifies selection, argument handling,
error boundaries, credential-output handling, and preservation of SDK-independent paths;
it does not certify Windows credential storage, Nexus policy, or an actual SDK release.

Remaining workstation acceptance: install the new archive into a disposable global prefix,
confirm that its tree contains no SDK, then run its snUpload from a work area with your local
SDK. Verify a real read, an actual expired-token refresh, and a missing-SDK failure. Use the
same local installation for independent direct SDK authentication. Retain the normal lint,
upload/download, Windows path/drive, and VS Code tests you already maintain.

## Validation performed with this source update

Node 22.16.0 / npm 10.9.2 were available in the editing environment. SDK discovery and OAuth
boundary fixture tests passed (31 tests), as did JavaScript syntax checks and npm's offline
lockfile dependency-tree check. Real npm query/ls/pack operations also passed twice using
installed-package metadata fixtures with the real-library test deliberately excluded in
that test-only copy; no fixture tarball is a usable release. Runtime dependencies could not be installed here because registry
network access was unavailable. Real-library packaging and Windows/Nexus/live-OAuth tests
must therefore run on the publishing/developer workstation; they are not claimed as passed.
