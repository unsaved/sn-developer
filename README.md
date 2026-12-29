#Development Workstation Utility scripts for ServiceNow Developers

## Description
Major components
* **snUpload**  Uploads locally edited or managed scripts to target ServiceNow instance.
                Displays difference from previous version on the instance.
                Has option to fetch the current version from the instance (for example to revert).
                Can only be invoked for a single script.
* **snMultiUpload**  Invokes snUpload with same switches (or none) for multiple files.
                For sample switch -l you could run like:  snMultiUpload -l -- path/1.js sub/dir
                Processes all of the files, then exits with 1 if any was rejected or failed.
* **snLintHtmlReport**  Lints multiple files and writes one merged HTML report to stdout.
* **snVersions**  Displays versions of records for the specified SN-version-tracked table;
                  or displays delta between two specified versions for specified field of the table.
* **suxList**  Displays sys_update_xml records with the crucial attributes for the specified local
               Update Set XML file(s).
* **snLint**  Executes ESLint against one specified ServiceNow JavaScript scriptlet file.
              (This is actually provided by module @admc.com/eslint-plugin-sn.
              Details about that below).
* **Update Set**  This contains the instance-side service to support script uploading, and settings
              to accommodate ES6 client scripting and TinyMCE linting, as much as possible.
              The implementation component scriptlets are available in the ``resources`` subdirectory.

## Installation
See [doc/release-notes.md](doc/release-notes.md) for what changes when you upgrade.

To install globally (accessible to all npm projects):
```
    npm i -g @admc.com/sn-developer
```
UNIX users will need root privileges, so run this as root or under sudo.

To use just with your own project, install locally:
```
    npm init -y  # If a ``./package.json`` or ``./node_modules/`` is not already present
    npm i @admc.com/sn-developer
```
(Without a ``./package.json`` or ``./node_modules/`` present, npm may install the package to
another cascade directory).

To defeat incompetent OOTB validation, update sys_script_validator records on your instance.
We provide samples that you can just copy in.  See file "doc/scriptValidators.txt".

### Updating
Update your global installation regularly with this command, which is the same as the one to
install it:
```
    npm i -g @admc.com/sn-developer
```
Don't use `npm up -g @admc.com/sn-developer` for this. It keeps the installed `eslint-plugin-sn` as
long as that satisfies the minimum version, so you would miss lint corrections and enhancements.
`npm i -g` gets the newest compatible `eslint-plugin-sn`, even if there is no new version of
`sn-developer`.

### Transport and Authentication
`snUpload` and `snMultiUpload` use one of two transport configurations:
* **ServiceNow CLI (`snc`)** with a saved CLI profile (`SN_CLI_PROFILE`).
* **ServiceNow Scripted REST API** with **ServiceNow SDK OAuth** credentials
  (`SN_DEVELOPER_INST`). The SDK supplies the OAuth bearer token; no Basic-auth
  username or password is needed for this transport.

Set **only one** of `SN_CLI_PROFILE` and `SN_DEVELOPER_INST`.

`snVersions` retains its legacy NetRC/password REST authentication or `snc` profile transport;
it does not use the external SDK OAuth path. Its verbose option can disclose credentials.

#### ServiceNow CLI Transport
To use ServiceNow CLI as transport, ensure that the `record` command group works with your
chosen profile. For example:

```
    snc -p default record query -t sys_properties -q name=instance_name --fields=value
```

Set `SN_CLI_PROFILE` to that profile name, and leave `SN_DEVELOPER_INST` unset.

#### Scripted REST API Transport (ServiceNow SDK OAuth)
The `resources/` directory contains the Update Set export
`sn-developer_service-US.xml`, which installs the sample Scripted REST API `sndev`.
This server-side API **is still required for uploads**; OAuth changes how the client
*authenticates*, not which endpoint processes the update. Read/compare operations use
ServiceNow's Table API. Both types of request use the SDK's OAuth bearer token.

The sample API requires the `sndev` role for users without `admin`; grant that role to
non-admin developer accounts. It runs in global scope so it can update records in other
scopes. Restrict its use to approved non-production instances, as appropriate.
The operation code is in `resources/update-wsop.js`.

Install `@servicenow/sdk` separately in the application or standalone OAuth work area,
using that area's approved npm overrides. `sn-developer` neither installs nor bundles SDK.
This requirement applies to SDK OAuth operations, not lint-only or `SN_CLI_PROFILE` use.

`snUpload` searches `node_modules/@servicenow/sdk` from its **working directory upward**,
using the nearest installation. It does not search its own dependencies, `PATH`, or `NODE_PATH`.
For VS Code tasks, set the task working directory to the application directory.
A `now.config.json` file is not required for standalone OAuth use.

To select an SDK explicitly, set `SN_DEVELOPER_SDK_DIR` to the absolute **package directory**
ending in `node_modules/@servicenow/sdk`, not to its CLI file or `.bin` directory.
On Windows, use a native absolute path such as `C:/work/app/node_modules/@servicenow/sdk`.
An explicit setting takes precedence; an invalid setting fails rather than falling back.
Unset it to restore automatic working-directory lookup. Use `snUpload -v` to report the
selected SDK version and manifest path without displaying credentials.
The SDK must support `auth --print ALIAS --format env`; no SDK-version migration is performed.

1. Create an OAuth credential with the **ServiceNow SDK CLI**. The alias must be the
   **short instance hostname**, matching `SN_DEVELOPER_INST` (not the full URL):

   ```bash
   nowsdk auth --add https://mydev.service-now.com --type oauth --alias mydev
   nowsdk auth --list
   ```

   The examples use `nowsdk` as a user-defined launcher for your separately installed
   `@servicenow/sdk` CLI, normally `./node_modules/.bin/now-sdk` in the work area.
   Use the same SDK installation that `snUpload -v` reports.
   The SDK stores the credentials and manages access-token refresh. You do not need to
   place a password or bearer token in your environment script.

2. Set the transport environment variables. For Git Bash or another POSIX shell:

   ```bash
   export SN_DEVELOPER_INST=mydev
   export SN_RESTAPI_SCOPE=your_api_scope
   export SN_RESTAPI_NAME=sndev   # Optional; sndev is the default
   unset SN_CLI_PROFILE
   ```

   `SN_RESTAPI_SCOPE` is required: it is the API namespace appearing immediately after
   `/api/` in the Scripted REST endpoint URL. `SN_RESTAPI_NAME` identifies the API
   name. `SN_DEVELOPER_INST` selects the SDK OAuth alias **and** the instance host;
   the alias must therefore refer to `https://mydev.service-now.com` in this example.
   The SDK's *default* alias is not used to choose the instance for `snUpload`.

3. If your network requires a proxy, optionally export `SN_NODE_HTTPS_PROXY` or
   `SN_HTTPS_PROXY` with the proxy URL. `snUpload` prefers `SN_NODE_HTTPS_PROXY` when both
   are defined and passes the selected proxy to its SDK token request and REST requests.
   Standalone `nowsdk` commands may also need `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1`.

The SDK OAuth login is separate from the older ServiceNow CLI (`snc`) profile mechanism.
Do not set both transport selectors at once.

## Setup and Usage

Run snUpload and snVersions with '-h' switch to learn about environmental variables that you
need to set.
You will probably want to set in a UNIX ~/.profile (don't forget to export) or via Windows
sysdm.cpl or a CMD script.

snLint and snUpload (unless you use -n switch to skip syntax/lint checking)
require setup of ESLint files.
```
    npm exec snLint -- -s
    npm exec snLint -- -g .
```

GOTCHA!  For unknown reason, on Windows with global installation of developer-sn, 'npm exec' can't
find snLint even though it is present.  If you hit this, install eslint-plugin-sn globally:
```
    npm i -g @admc.com/eslint-plugin-sn
```
That is a separate copy, which updating sn-developer doesn't touch.  Run the same command regularly
to update it too.

To get invocation syntax help:
```
    npm exec snUpload -- -h
    npm exec snVersions -- -h
```
Read the syntax messages about required and optional environmental variables.
Of course make a script file, use sysdm.cpl, or similar so you only have to set up the variables
once.

To start managing a new source file with snUpload, it usually makes sense to
1. Make sure it's covered correctly by your sneslintrc.json file.
   Add to overrides/files lists or whatever is necessary.
1. Add an entry to ``uploadmap.txt`` unless already covered by a regex entry
1. Assuming that you don't already have the starting script file locally, run
    ```
    snUpload -r path/to/script.js > path/to/script.js  # for global sn-developer installation
    node_modules/.bin/snUpload -r path/to/script.js > path/to/script.js  # local installs
    ```
    This will give you the code to start with.
1. Check the EOL style of the text file.  -r will give you whatever format the ServiceNow
   instance prefers.  Change the EOL style to what you want to work with (this will not change
   the EOL style on the SN instance).

I find it extremely convenient to put scriptlet files for the same scriptlet type or scope
into dedicated subdirectories, then use one uploadmap RegExp entry per directory, like
```
    /^myapp[/]client[.]d[/][\w-]+[.]js$/ sys_ui_page client_script name < x_admc_jetlib all
```

## Monitoring a file
`snUpload -m 1000 path/to/script.js` checks the file every 1000 milliseconds, and lints and uploads
it whenever its content has changed. Combine `-m` with

* `-n` to upload without lint
* `-c` to compare with the instance, without lint or upload
* `-l` or `-L` to only lint. With `-L`, stdout gets one HTML document per change.

Starting a monitor doesn't lint, compare or upload anything. What you saved before that is
uploaded only when you save another change, or run `snUpload` without `-m`.

| Event | Monitor |
|---|---|
| Lint rejects the source | Displays the findings, and continues |
| File is missing or unreadable | Continues if it's back within about 2 seconds, otherwise stops |
| File is empty | Warns and ignores that. Run without `-m` to upload an empty file |
| Lint itself, sign-in, request or comparator fails | Stops |

It never repeats an upload by itself. If it can't tell whether an upload took effect, it says so;
then check the instance before you retry.

Hit ENTER or Ctrl-C to stop. An operation in progress is completed first, unless you do that twice.

## Exit values of snUpload

| Value | Meaning |
|---|---|
| 0 | Success, or monitoring stopped with ENTER |
| 2 | Lint rejected the source, so it wasn't uploaded |
| 130 | Monitoring stopped with Ctrl-C |
| Other | Failure |

`snMultiUpload` exits with 1 if any file was rejected or failed. `snLintHtmlReport` exits with 0 for
a complete report, even if that has findings, and writes no report if any file couldn't be linted.

## Invocation methods for Local Module Installations
This section is true of bin scripts from any npm module non-global installation,
not just this module
If you installed globally and don't care to know, then ignore this section.
Run commands for either method from the directory into which you installed the module.
Two invocation methods are most convenient.:
1. npm exec binScript [-- -script switches] [scriptArgs]
1. node_modules/.bin/binScript [-script switches] [scriptArgs]

Conceptually, ``npm exec`` sets up a convenient node execution environment, with
``node_modules/.bin`` in the search path, and it adds some indicators to stdout.
If you installed to some other cascaded node_modules, it handles that too.
(You shouldn't be using other non-global node_modules directories unless you understand things
far better than I am covering here, because imperfect setups can lead to confusing resolution
failures).

Notice that when using npm you must add "--" before script switches if you supply any.
Then npm format adds to the actual script output, so don't use this method if you are redirecting
to a file or pipe, or for any other reason you need to output precisely the script output.

There is also 'npm run' which behaves exactly like the 'npm exec' method above, except that
in place of "binScript" you give the name for a "script" defined in your ``package.json`` file.

## Color Output Work-around
As a work-around for a mingw or git-for-windows glitch, if Node.js can't determine tty interactivity
correctly, then you can export env node variable FORCE_COLOR to true.
You can check your system with
```
    node -p process.stdout.isTTY
```

# ServiceNow ESLint Configuration
Due to obvious (typical) coding mistakes made by ServiceNow, and in other cases ignorance (again
typically), by default the platform prevents saving any client script form record when you have an
ES6 construct (such as a 'let' statement or an arrow function).
We have provided 4 override validation scripts that relax the ES5 constrains on client scripts.

Contrary to ServiceNow's Open Source disclosure, the San Diego TinyMCE ESLint editor uses a version
of ESLint between  5.15.0 inclusive and 6.2.0 exclusive (because it supports
``prefer-named-capture-group`` but not ``function-call-argument-newline``).
That is ancient.  When configuring TinyMCE ESLint rules with sys property
glide.ui.syntax_editor.linter.eslint_config, specifying rules before 5.6.0 will cause problems.
See version attribute of rules at https://eslint.org/docs/latest/rules/ .

The provided Update Set sets our suggested value for this system property.
It's non-ideal because ServiceNow uses the old ESLint version, doesn't support critical ESLint
features, allows only one configuration file for all script types, and provides no
hooks to improve the situation.
The settings will give false positive hits when you define a function for say a Script Include
or a client script event function; and it allows global, server-scoped, and client non-isolated
construct anywhere, since is there no way to narrow the rules to specific scriptlet types or
attributes.
For that reason, it's better to use snLint on your desktop or through a service.
I have a snLint service that runs on the MID server and ServiceNow instances use this service from
UI Actions and Remote Update Set preview BR.

## Publishing this module

Use ordinary `npm publish` from the publisher checkout after committing and versioning the
release. Standard `prepack` / `postpack` hooks prepare and validate the SDK-free AJV bundle,
then restore the development dependency tree. No manual tarball publication is required.

Run `npm ci && npm run test:packaging` to verify the publisher workflow without publishing
to an external registry. See [RELEASE-PACKAGING.md](RELEASE-PACKAGING.md) for release gates
and interrupted-pack recovery. Use patch releases to verify Nexus delivery before the
next minor `.0` release; permanent workstation setup remains deferred until then.
