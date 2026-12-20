# Kylin ARM64 offline installation and acceptance

Test the actual `pie-code_<version>_arm64.deb` on a Galaxy Kylin V10 SP1
(2403) ARM64 desktop. Record whether the desktop is an existing installation
or a clean image. Only a clean-image test can establish what a stock system
provides. A Debian 11 smoke test cannot establish Kylin desktop behavior.

Use “Pie Code · Ars longa, vita brevis.” in the release notes and check the
same subtitle in the package description.

## Pie Code 0.24.0 release qualification

After all required issues have been merged and closed, build the candidate
from the `pie-code` maintenance line using the
[dedicated ARM64 Office build](#office-runtime-and-a-self-installed-word-skill).
Run the package inspection with `--with-offline-office`. Keep the build
revision, ARM64 DEB SHA-256, package inspection and any offline dependencies
together. [Issue #58](https://github.com/w4yne00/Pie-Code/issues/58) qualifies
this Kylin ARM64 DEB. The release also includes a general Linux amd64 DEB
built from the same revision. Inspect it with `check-linux-deb.mjs x64` and
run the installed offline smoke test on x86-64. The amd64 package uses the
general Linux runtime. The bundled Office Runtime is available in the Kylin
ARM64 package.

Use that same DEB for both installation paths in UTM with Galaxy Kylin
Desktop V10 SP1 (2403) ARM64, glibc 2.31, and public networking disconnected.
This is the approved environment for the 0.24.0 acceptance in issue #58.
Report the results for the tested UTM guest configuration.

- **Clean installation.** Start with a stock Kylin installation or use a
  disposable system write layer with the old package removed and a new app
  profile. For a reused guest, compare the candidate dependencies with the
  original installation media and record any additional dependency packages.
  Only a stock-image test demonstrates installation on an untouched system.
  Start Pie Code from the UKUI menu and confirm Office Runtime is off by default.
- **In-place upgrade and rollback.** Start from the published 0.23.1 ARM64
  package. In a disposable profile, save a project, a completed session, a
  non-default setting, a self-installed plugin, and a self-installed Skill.
  Record the Office Runtime scope. With Pie Code closed, save the old DEB and
  back up the complete app data, including custom storage locations. Install
  the candidate over 0.23.1 with `dpkg -i` and launch it from UKUI. Verify the
  data, enabled plugin, Skill and Office Runtime scope. On a disposable copy,
  reinstall the old package and restore the pre-upgrade data before launching
  0.23.1. Confirm that the old app starts and the saved project, session,
  settings, plugin and Skill are usable again. Never open the migrated
  database with 0.23.1. The historical `--seed-0.23.0` and `--seed-legacy`
  scenarios exercise different upgrades.

On the installed candidate, run the [offline installation and workbench
checks](#offline-installation-procedure), including local coding with a manual
model ID, a no-key endpoint, and both with and without MCP. Use controlled
endpoints or authorized intranet services. Verify that public login, the
market, automatic updates, online model catalog refresh and hosted search
stay disabled. Compare `ss -lntup` output for the 0.23.1 and 0.24.0 app process
trees at startup and while exercising the workbench with the same fixtures.
Record the address, port and owning process for any listener and confirm the
candidate adds no inbound listeners. Keep test fixture listeners out of the
app comparison. The egress trace below covers outbound traffic separately.

Verify Word, PowerPoint, Excel, PDF and WX with their original self-installed
Skills. Include the Office Runtime scope, Bash permission, temporary resource
cleanup and the separate remote-workspace and system-terminal checks in the
[Office scenarios](e2e/release-and-platform.md#e2e-pie-office-word-offline-word-on-kylin-arm64).
In the offline desktop, open a local PDF in the File Manager preview. Use a
real Chinese IME in the composer to confirm candidates, insert a newline,
delete, undo and redo without submitting early. Capture a screenshot with the
system tool, paste it into the composer and verify it appears as an image
attachment.

Record the build revision, DEB SHA-256, OS build, UTM guest configuration,
starting package state, and results for each scenario as passed, failed or
unverified. Keep the PR open until the
required checks pass, the results have been independently reviewed, and the
maintainer explicitly approves the merge.

After approval and merge, confirm that the merged revision has the same
executable inputs as the recorded build revision, then tag it
`pie-code-v0.24.0`. Publish both previously checked DEBs, their SHA-256 file,
any offline installation dependencies, and the applicable source and license
materials to that GitHub Release. The inherited `v0.24.0` workflow rebuilds a
generic ARM64 installer. Keep the qualified artifacts byte-for-byte.

## Offline installation procedure

1. For the Kylin Offline Office candidate, use the dedicated build below.
   The generic Linux package workflow does not have the approved Office Runtime.
   For generic validation, use the `pie-code-linux-arm64-generic-deb` workflow artifact or
   build on an ARM64 Linux runner with Docker
   using `pnpm --filter @pi-desktop/desktop run dist:linux --linux deb --arm64`.
   Run `node scripts/check-linux-deb.mjs arm64 <package.deb>` on the build
   host, with workspace dependencies installed and `pnpm build:js` completed.
   The packager needs access to models.dev and records the catalog fetch time
   inside the package. Keep the candidate commit, inspection output (including
   the catalog date), and package together.
   The workflow names its downloaded package `*_generic.deb`; use the
   dedicated Office build for Kylin Offline Office qualification.
   The optional microphone binaries are reported separately and are outside this
   candidate's scope.
2. On the target, record `uname -m`, `getconf GNU_LIBC_VERSION`, and
   `dpkg-deb -f pie-code_<version>_arm64.deb Package Version Architecture Depends`.
   Compare the package's Depends and their runtime library providers with
   `dpkg-query -W`. If the target is missing packages, use a separate
   matching Kylin system with access to its package source to obtain the
   actual ARM64 dependency packages, including any missing transitive
   dependencies. Record their names, versions and installation order.
3. Disconnect public networking and ensure no package sources are usable on
   the target. Copy the main package and, if needed, the dependency
   packages. Install the supplied dependencies in the recorded order before
   running `sudo dpkg -i ./pie-code_<version>_arm64.deb`. Confirm `dpkg -s
   pie-code` reports `install ok installed`. Record the exact inputs used,
   or record that this installation required no extra packages.
4. Launch Pie Code from the application menu. Confirm the window renders,
   the local core connects, and the application opens a local project and
   shows a known file from its tree. Save the result with the candidate
   commit, package filename, and target OS image. Do not mark the candidate
   qualified if any step has not run.
5. Install a Kylin-compatible PI-Desktop baseline package on the same test
   machine. Record its source and version alongside the Pie Code candidate;
   distinguish a rebuilt compatible package from an official upstream release.
   Confirm both package identities report `install ok installed` and launch
   both through their system application menu entries. Create a distinct local session and set a
   different theme in each app. Quit both, launch both again, and verify
   that each restores its own settings and session without seeing the other's.
   Use default data directories under a disposable home for this check.
6. Check the Pie Code name and the subtitle “Ars longa, vita brevis.” on the
   startup screen and in About. Switch the app language and confirm the
   subtitle still matches. From the application menu, create a desktop
   shortcut and pin Pie Code to the taskbar. Quit the app and verify that all
   three launchers show the Pie Code icon and reopen the app. Compare the
   desktop shortcut with neighboring apps at the normal, large, and huge
   desktop icon settings. Check the 16, 24, and 32 pixel menu and taskbar icons.
   The Debian package ships native 48, 64, and 96 pixel desktop icons in
   `hicolor`, plus `/usr/share/pixmaps/pie-code.png` when theme lookup fails.
   In both built-in themes, check the primary action, a selected item, and
   the focus indicator when reaching the Settings search by Tab.

7. With public networking still disconnected, use an isolated app profile and
   a disposable Git project. In Settings → Model configuration, confirm the
   bundled catalog shows a model count and the recorded fetch time. Add a
   custom OpenAI-compatible service on the local machine or intranet. Verify
   the discovered IDs are the endpoint's, leave the API key blank for a
   no-auth service, and add another ID the service accepts but does not list.
8. In that project, select the manually entered ID and send a coding task in
   Ask mode. Observe
   model output before the turn finishes. Verify the file is unchanged while
   edit approval is pending; approve the edit and the local test command,
   then inspect the passing test result and the change in the desktop review
   panel. Start a second streaming turn and stop it from the composer. Restart
   the app in the same profile and reopen the first turn and its saved results.
   Verify that no more text appears in the stopped turn after cancellation.
9. For optional intranet MCP, open Settings → MCP → Add and choose HTTP
   endpoint. Enter the name and full MCP URL supplied by the Milku or other
   internal service operator. Save, reopen the server, and choose Test
   connection to see the available tools. In a project session using the
   internal model, choose a harmless tool from the composer's `/mcp:` entries.
   In Ask mode, approve it once and expand the tool row to check its result.
   Steps 7–8 must also work in a profile with no MCP servers configured.

For Pie Code, check the same package identity and architecture when replacing
an existing installation. Quit the app and install the newer internally
distributed package with `sudo dpkg -i ./<newer-package>.deb`. Restart and
verify the version, existing settings, and saved sessions. After signing out
and back in to reload the desktop and panel, verify that the existing desktop
shortcut and taskbar pin show the Pie Code icon without recreating them. The
app does not check GitHub or download its own update.

Run the offline workbench scenario on the installed candidate as a normal
desktop user in a Linux network namespace with only loopback enabled. Prepare
Node.js, the scenario sources and built shared package, and `strace` before
disconnecting. In that namespace, capture socket calls from the desktop and
all children; a TCP connection or datagram send counts even when it fails.
Chromium's UDP route lookup does not send a packet and is reported separately:

```sh
export PI_CODE_E2E_APP_BIN='/opt/Pie Code/pie-code'
export PI_DESKTOP_HOST_BIN='/opt/Pie Code/resources/bin/pi-desktop-host-core'
strace -f -yy -s 0 -e trace=connect,sendto,sendmsg,sendmmsg,write,writev -o /tmp/pie-workbench.trace \
  node scripts/e2e-pie-code-offline.mjs --require-isolated-network
node scripts/e2e-pie-code-offline.mjs --check-egress-trace /tmp/pie-workbench.trace
```

Verify the tracer separately with a direct test connection to the reserved
address `192.0.2.1` in the same isolated namespace; the trace checker must
reject it. Record the two results with the actual candidate package. A
loopback proxy alone can miss direct connections from child processes.

## Office Runtime and a self-installed Word Skill

The dedicated Kylin ARM64 Debian package ships an Office Runtime extension
without any office Skills. To install a
`docx` folder that contains symbolic links, place the complete folder or a link
to it under `~/.agents/skills` or the project Skill directory. If Agent → Skills
finds it in **Scan skills from other tools**, choose **Symlink** and keep the
source in place. **Import Folder** and the scan's **Copy** mode skip symbolic
links inside the folder.

In Extensions, Office Runtime starts disabled, even after upgrading an
enabled legacy Offline Office candidate. Enable it everywhere or choose
local projects. Everywhere includes sessions with no project. Each new
local Bash command resolves the current scope from its session. Linux treats
`project` and `Project` as separate choices. Remote workspaces and system
terminals keep their existing environment. Approved
foreground and background Bash commands search the packaged interpreters
and rendering tools first. CommonJS can resolve `docx` and `pptxgenjs`
through `NODE_PATH`. Packaged Python does not write bytecode caches next to
the user's Skill scripts. The same
Bash permission applies whether a Skill or an ordinary prompt calls it.
An incomplete runtime reports the missing path and how to recover, including
when the launcher exists but its renderer executable is missing. The host
removes temporary rendering profiles after a Bash command exits, times out,
or is stopped.

Stage the approved ARM64 Office Runtime 1.0.2 Python, Python dependencies,
and Node layers on a case-sensitive Linux filesystem, preserving relative
links. Overlay the locked docx 9.16.0 production package tree under
`node/lib/node_modules`. Before building, stage the [PowerPoint](#self-installed-powerpoint-skill),
[Excel](#self-installed-excel-skill), and [PDF and Office export](#self-installed-pdf-skill-and-office-export)
inputs in the same tree. Every scenario uses the same DEB. Place the original
runtime provenance at `metadata/runtime-source.json`. Packaging selects the
interpreters, Python standard library, and approved Office and PDF dependencies and licenses.
It does not ship Skill launchers, templates, WX archives, or unrelated
language packages. This Word
scenario uses the Skill's XML extraction route; optional pandoc-based
conversion, legacy formats, PDF rendering, and tracked-change acceptance
are outside this Word qualification.

```sh
export PI_CODE_OFFICE_RUNTIME_DIR=/absolute/path/to/staged/office-runtime
pnpm --filter @pi-desktop/desktop run dist:kylin
version=$(node -p 'require("./apps/desktop/package.json").version')
deb="apps/desktop/release/kylin-offline-office/pie-code_${version}_arm64.deb"
node scripts/check-linux-deb.mjs arm64 "$deb" --with-offline-office
```

Install that exact DEB with no public route or extra system dependency
installation. Supply the original, complete user Skill separately, then
run the scenario with a built shared package, Node 22+, and a display in
the loopback-only namespace:

```sh
PI_CODE_E2E_APP_BIN='/opt/Pie Code/pie-code' \
PI_CODE_E2E_DOCX_SKILL=/absolute/path/to/original/docx \
  node scripts/e2e-offline-office.mjs
```

The scenario loads the installed Skill from the real Agent tool, approves
Bash and Edit through the existing permission broker, and reads back the
new and edited DOCX files. It uses the Skill's unpack, validate and pack
scripts using the Skill's original Python commands without `-B`, and its
CommonJS docx-js authoring path. It checks that the document, the linked Skill
source and link targets stay unchanged and that no Python cache files are
added. It checks global Bash in an unbound session, then adds and removes two
case-variant folders through the Extensions project picker and checks Bash in
each folder. It checks both projects after switching back to Everywhere, then
restarts with only the Word project selected. It selects each project in the
sidebar, opens a New Task, and verifies the new chat's project. The unselected
and unbound chats load the Skill and run Bash in the same turn. Their
`PATH` and `NODE_PATH` match the baseline recorded with Office Runtime off,
as do the system terminal's. The denial and Word workflow run in the selected
project. After disabling
the runtime, the scenario checks Bash in the existing session and then in a new
session in the same project after another restart. For upgrades, use two
separate disposable installations with the same original docx Skill. Run the
same command with `--seed-0.23.0` against the published 0.23.0 DEB and with
`--seed-legacy` against the old 0.23.1 DEB containing Offline Office. For each
seed, set `PI_CODE_E2E_UPGRADE_STATE` to a path that does not yet exist in
the disposable installation. The harness uses this directory as its
isolated home and keeps it for both invocations. It writes a normal managed
storage preference with non-default locations and seeds a light theme,
browser state, a project file, a completed conversation, and a user Skill.
The legacy seed also enables the old extension for that project. Install
the final DEB over each source and rerun without a seed flag, keeping the
same home, package database, and installation path. The verification checks
the original storage locations and user data in place. The legacy extension
is gone and Office Runtime starts off with its default scope. Keep the
disposable directory until the run output has been recorded.

Run the separate loopback remote-workspace fixture after `pnpm build:js`, using
the inspected package's resources and its matching Host binary:

```sh
export PI_CODE_E2E_OFFICE_RESOURCES='/opt/Pie Code/resources'
PI_HOST_CORE_BINARY="$PI_CODE_E2E_OFFICE_RESOURCES/bin/pi-desktop-host-core" \
  node scripts/e2e-local-agent-remote-tools.mjs
```

The fixture uses the same loopback model, relay and remote Host to compare
remote Bash's `PATH` and `NODE_PATH` before and after enabling Office Runtime
globally on the local Host. It uses a temporary login profile and requires no
external host.

Keep the candidate revision, DEB digest, package inspection, and target
result together. Earlier candidates with built-in Skills are not evidence
for this package.

## Self-installed PowerPoint Skill

Stage these inputs in the same runtime tree before running `dist:kylin`:

| Workflow | Staged input |
| --- | --- |
| Create an editable presentation | PptxGenJS 4.0.1 and its CommonJS runtime dependencies alongside docx-js. Keep the combined `metadata/package-lock.json` and package licenses. |
| Extract text from PPTX | MarkItDown 0.1.9 with the `pptx` extra (python-pptx 1.0.2) and its runtime dependencies, including Magika's model. Keep the Python distributions, their licenses, and `metadata/python-dependencies.json`. |
| Edit and save a copy | The same defusedxml and lxml used by Word, with the unpack, clean, and pack scripts supplied by the user's original Skill. |
| Render a thumbnail | Pillow 12.3.0, AlmaLinux 8.10 LibreOffice Impress 7.1.8.1 and Poppler 20.11.0 with vendor security updates. Stage the headless payload under `libreoffice/` and `poppler/`; the package supplies the launchers. Keep component versions, source references, and license notices in `metadata/native-office/`. |

Stage the headless Impress payload and its libraries, plus only the
`pdftoppm` executable and its libraries from Poppler. Each native RPM represented
in the payload needs its version, exact source RPM reference, and readable
license notices. The shared package check requires `libreoffice-core`,
`libreoffice-writer`, `libreoffice-impress`, `libreoffice-calc`, `poppler`, and `poppler-utils`.

Use an ARM64 renderer build that fits the target's glibc 2.31 and is approved
for redistribution. The earlier LibreOffice 6.4 runtime does not qualify.
Before public distribution, inspect the exact DEB's payload and hand off the
corresponding source RPMs referenced in its `metadata/native-office/sources.json`,
including applicable patches. Check the source files against the recorded
digests and keep the sources and notices with the same release candidate.
Inspect all packaged ELF files with `check-linux-deb.mjs` before testing the
installed DEB. In the same Kylin loopback-only environment used for Word, run:

```sh
PI_CODE_E2E_APP_BIN='/opt/Pie Code/pie-code' \
PI_CODE_E2E_PPTX_SKILL=/absolute/path/to/original/pptx \
  node scripts/e2e-offline-office.mjs --pptx
```

The scenario exercises the original Skill through the local Agent tools and
the existing permission prompt. The Chinese, space-containing source deck
is read without changes; both generated files are read back as editable text
shapes, and the second slide remains in order after editing the first. The
thumbnail must be generated by the packaged tools. Keep the packaged
dependency manifests and the results with the exact tested DEB.

## Self-installed Excel Skill

In the same staging tree, add these Excel dependencies and retain their
distribution metadata, license notices, and source references:

| Workflow | Staged input |
| --- | --- |
| Read and analyze the workbook | pandas 3.1.1 and python-dateutil 2.9.0.post0; reuse NumPy 2.5.3 and six 1.17.0. |
| Read, create, and save an editable XLSX copy | openpyxl 3.1.5 and et-xmlfile 2.0.0. |
| Recalculate the saved file | AlmaLinux 8.10 LibreOffice Calc 7.1.8.1 from the same build and source RPM as the packaged LibreOffice core. The original Skill uses the target's GNU `timeout` and local Unix sockets, which are available on the acceptance image. |

Add the four Python distributions to `metadata/python-dependencies.json`
and the Calc RPM and notices to `metadata/native-office/`. Keep the
dateutil time zone data used by pandas. Overlay the Calc
payload onto the staged LibreOffice tree. Keep LibreOffice's standard
`presets/basic` files so a fresh profile has a registered Basic module.
The user's Skill supplies the recalc script and its macro. No compiler is
needed when local Unix sockets are available.

After creating or saving a copy, run the original Skill's recalc command
on the output with the usual Bash approval:

```sh
python '/absolute/path/to/xlsx/scripts/recalc.py' '另存 工作簿.xlsx'
```

In enabled local Bash sessions, the bundled `python` and `python3` give this
script its own temporary LibreOffice profile. Both Calc calls share it;
ordinary Python commands still use the usual home directory. The Skill's GNU
`timeout` stays in the Bash process group so Stop can end recalculation.
Read formula values back: the script can report success with an empty cache.

Test the installed candidate in the same loopback-only Kylin setup:

```sh
PI_CODE_E2E_APP_BIN='/opt/Pie Code/pie-code' \
PI_CODE_E2E_XLSX_SKILL=/absolute/path/to/original/xlsx \
  node scripts/e2e-offline-office.mjs --xlsx
```

The scenario checks denied and approved Bash, pandas readback, editable
creation and save-as, and independent cache readback of 250 and 260 after
explicit recalculation. It checks representative styles and the untouched
sheet before and after recalculation. The source workbook and complete
Skill must stay unchanged. If the supplied Skill cannot complete a step,
record the failure without changing it or using a replacement.

## Self-installed PDF Skill and Office export

Install the complete, unmodified user `pdf` Skill through the same user
Skill directory as Word and PowerPoint. Enable Office Runtime for the local
session. Use the sample's `pypdf` route to extract text from a regular PDF
and combine documents in the requested order. For PDF export, use the same
packaged headless LibreOffice with Writer, Impress and Calc. Export into a
new output directory and leave the input files in place.

In the staged Python 3.12 runtime, include the `pypdf` 7.1.1 distribution
(BSD-3-Clause) and its license notice. Record the wheel source, version and
digest in `metadata/python-dependencies.json` (`url` and `sha256`). The package
check requires both fields and a nonblank license notice. Add the headless
Writer and Calc filters and their required libraries and registry data from
the same AlmaLinux build as Impress. Keep `libforuilo.so`: Calc links to it even
when exporting without a display. Include the `libreoffice-writer` and
`libreoffice-calc` entries with their source RPM and notices in
`metadata/native-office/sources.json`. Reuse existing system fonts; the
export test checks Chinese text on the target image. No additional PDF
command line tool or PDF Skill file is needed for these workflows.

Run against the inspected and installed Debian package in the same
loopback-only Kylin environment:

```sh
PI_CODE_E2E_APP_BIN='/opt/Pie Code/pie-code' \
PI_CODE_E2E_PDF_SKILL=/absolute/path/to/original/pdf \
  node scripts/e2e-offline-office.mjs --pdf
```

The scenario denies one Bash write and loads the actual user Skill. It checks
that the loaded Skill documents both the pypdf text extraction and ordered merge
recipes in Python examples before approving Bash. The fixture runs those API
operations with its own inputs and reads back the resulting page order. It
creates the DOCX, PPTX and XLSX inputs before the export turn, independently
of the other Office issues. Check all three PDFs for their expected text and confirm that
the Chinese and space-containing sources and the installed Skill are intact.
This qualifies the original PDF sample's plain-text and merge recipes, and
the separate LibreOffice export route. The Excel sample documents formula
recalculation; it does not supply an Excel-to-PDF recipe. PDF table
extraction via pdfplumber, OCR and optional PDF command line alternatives
are outside this qualification.

## Self-installed WX Skill

Extract the complete user-provided Linux ARM64 `wx-doc-format` offline
archive (qualified sample: 0.21.3) into `~/.agents/skills/wx-doc-format`.
Keep its scripts, template and wheel archive together. Use a writable user
directory: the original launcher generates `.deps` and `.deps.lock` on first
use. It leaves the supplied Skill files alone and needs no CheeseAgent link.

Enable Office Runtime for the local session so the Skill's `python3` resolves
to Pie's existing Python 3.12. Run the Skill's documented `sh scripts/run.sh`
workflow with absolute paths and `WX_DOC_FORMAT_RELEASE=1`. Use a separate
output and audit report for each ordinary conversion; run `--review` separately
on the original DOCX with its own report path. The Skill's wheelhouse supplies
its Python packages offline. Pie adds no WX dependency, template, script or
archive to the Debian package.

In the same loopback-only Kylin environment, use the already inspected and
installed DEB and a fresh extraction of the user's offline archive. Pass the
extracted directory itself. The scenario rejects a linked root, absolute links,
and relative links that are broken or resolve outside the copied Skill.
From the checkout supplying the scenario, record the harness commit and its
base separately from the DEB build commit and SHA-256. Record any local
changes and keep the run output with this evidence.

```sh
PI_CODE_E2E_APP_BIN='/opt/Pie Code/pie-code' \
PI_CODE_E2E_WX_SKILL=/absolute/path/to/original/wx-doc-format \
  node scripts/e2e-offline-office.mjs --wx
```

The scenario discovers and loads the original Skill, denies a Bash write,
and checks that `.deps`, `.deps.lock`, and conversion outputs are absent.
It then approves Markdown and DOCX conversion with the packaged Python
and checks that the launcher created the offline dependencies. It reads
the output text, WX style, and public conversion audits back through Bash,
and reads the independent review score and remediation through the Agent's
Read tool. Both inputs and all supplied Skill files must stay unchanged.
Expand the same DEB and inspect its resources and `app.asar` contents,
including nested archives, for WX launchers, `wx-doc-format`,
`wx_template.docx`, and the WX wheel archive.
Record their absence alongside the package's runtime and license checks.

## Pie Code 0.24.0 UTM acceptance record — 2026-12-05

Issue #58 qualification ran in `KylinV10` on UTM with four vCPUs and 8 GiB
of RAM. The guest ran Galaxy Kylin Desktop V10 SP1 (2403), build
`20240407/54202`, ARM64, glibc 2.31. Public networking was unavailable in
isolated namespaces. Model, MCP, and remote workspace tests used loopback
fixtures. Clean install, upgrade, and rollback used disposable system write
layers and user profiles. The existing guest installation stayed at 0.23.1.
The release ISO manifest contained every declared runtime dependency, at the
same versions installed in the guest. A direct install into an untouched
stock image was outside this run.

- Candidate commit: `509c369c9960174bded6107717ed0472ae6ecc1e`.
- ARM64 DEB SHA-256 for all candidate tests:
  `7255b1fafd2800e05cf0d217907f56652fee3e28723a27e30e6e3121d7e08933`.
- Published 0.23.1 ARM64 DEB SHA-256:
  `ae9605579a88faa6f54d8602512c9ff5b700dd0fa5f36c0780bebfe978301300`.

| Checks | Result |
| --- | --- |
| Package, clean application install, UKUI menu | Passed. The dependency list was satisfied without installing additional OS packages. Checked 523 ARM64 ELF files at glibc 2.31 or below, excluding seven optional microphone files. The native UKUI menu showed the Pie Code icon and launched the candidate after clicking its result. |
| Offline workbench, listeners, process-tree egress | Passed. A manual model ID and a no-key model completed local coding. MCP required approval and was optional. The workbench verified disabled public services, while both versions had one loopback-only listener at startup. The egress trace found loopback requests and four IPv6 route lookups, and rejected a non-loopback control. |
| Word, PowerPoint, Excel, PDF, WX | Passed with the original self-installed Skills. The Office Runtime defaulted to off. Project and global scoping, Bash denial and approval, and system-terminal isolation passed. A separate candidate-backed loopback fixture verified remote Bash isolation. The temporary rendering profile was removed after both successful and failed Bash commands. |
| In-place upgrade and rollback | Passed. SQLite schema advanced from 33 to 34. The project, completed session, settings, user plugin and Skill, and Office Runtime project scope survived. A separate pre-upgrade data copy was restored before starting 0.23.1. The recovered app started with schema 33 and the saved state was usable. |
| Desktop interaction | Passed. The bundled File Manager rendered an offline PDF, a system screenshot pasted as an image attachment, and the installed Fcitx/Sogou engine committed Chinese text. Newline, trailing-line delete, undo and redo passed. The isolated display needed two Fcitx add-ons disabled and the guest Cairo library preloaded for the input-method probe. |

The separately inspected general Linux amd64 DEB has SHA-256
`21360036071c1295f12266f3affbc9bd921a5089303f82a79370c3d838821849`.
Its x86-64 offline process test passed session persistence, Unicode round-trip,
sidecar error replies and recovery. The Office and UTM checks above cover ARM64.

No physical hardware, optional microphone add-ons, or live intranet services
were used in this run. Merge approval and independent review are recorded
separately from test execution.

## Pie Code 0.25.0 ARM64 offline upgrade baseline — 2026-12-20

Issue #77 revalidated published Pie Code 0.24.0 as the upgrade baseline. The
run reused the previously qualified UTM guest `KylinV10` with four vCPUs and
7.8 GiB of RAM, rather than booting a new match from the ISO. The guest
reported Galaxy Kylin Desktop V10 SP1 (2403), build `20240407/54202`, ARM64,
kernel `5.4.18-110-generic`, and glibc 2.31. The recorded source image was
`Kylin-Desktop-V10-SP1-2403-Release-20240430-arm64.iso`, SHA-256
`99515cbdaf43291d253a451c85f4fe6502185fe879f7e8b8e2583aa933fbb6fc`.

The tested package was `pie-code_0.24.0_arm64.deb`, SHA-256
`7255b1fafd2800e05cf0d217907f56652fee3e28723a27e30e6e3121d7e08933`,
from build commit `509c369c9960174bded6107717ed0472ae6ecc1e`. Raw
acceptance artifacts remain on that guest under `BASELINE_ROOT`, defined here
as `/var/lib/pie-code-upgrade-baselines`.

### Offline installation and normal launch

Inside a network namespace with only loopback up, `dpkg -i` reinstalled that
exact package and `dpkg-query` reported:

```text
install ok installed 0.24.0 arm64
```

No additional dependency package was installed. After the offline reinstall,
the normal `cloud` desktop user opened the UKUI application menu, searched
for `pie code`, confirmed that the result showed the Pie Code icon and name,
and clicked that result. The search and launched-window screenshots are in
`BASELINE_ROOT/evidence/ukui/menu-search.png` (SHA-256
`da92303b7cc6727b9b5810f4519cbcda40b3de843aec56a2ed260a20e2d1908a`)
and `BASELINE_ROOT/evidence/ukui/menu-launched.png`
(SHA-256
`2c03240536a764db9cef07548e94fd22a33a0ec310a508a619ed2da45924ebd4`).
`wmctrl -lx` then reported window class `pie-code.pie-code` and title
`Pie Code`.

The normal launch with no debugger had one TCP listener,
`127.0.0.1:45759`, owned by the main `pie-code` process. It had no wildcard,
LAN, or public listener. The exact command output and process table are in
`BASELINE_ROOT/evidence/offline-install.log`,
`BASELINE_ROOT/evidence/ukui/window.txt`,
`BASELINE_ROOT/evidence/ukui/processes.txt`, and
`BASELINE_ROOT/evidence/ukui/listeners.raw.txt`.
The raw log stays guest-only; its hash and outcome are recorded in
`docs/project/pie-code-0.25.0-kylin-arm64-baseline/evidence.json`.

### Reusable upgrade samples

`scripts/e2e-kylin-upgrade-baseline.mjs` creates isolated default and custom
storage samples. It refuses non-ARM64 Linux, non-loopback network namespaces,
or a different DEB name/digest. For each mode it launches the installed app
twice, completes one real turn against a loopback model fixture, then records
the SQLite schema, plugin enablement and private settings, Office Runtime
scope, settings, browser storage, user Skill, settled session, project, and a
recoverable backup. The desktop launch, clean-quit, and CDP lifecycle is shared
by the baseline, offline workbench, and Office harnesses. The evidence below
applies to task candidate `15e290fb800d8618ce63bd97f204317ad8dd4c36`. Its
baseline harness blob was `054a6175a83181538fdcefd50f27a230093273b7`.

The updated harness claims a fresh sample directory and waits for the desktop's
own process group to exit before copying it. It writes the plugin's private
setting once through the desktop settings IPC and verifies it read-only after
relaunch. Local regression tests cover startup failure, bounded cleanup, and
missing or changed private settings. The updated harness still needs a Kylin
run to regenerate both samples and verify the offline and Office workbenches.

| Mode | Data and browser roots | Sample manifest SHA-256 | Backup |
| --- | --- | --- | --- |
| Default | `sample/home/.pie-code` and `sample/home/.config/Pie Code` | `f908ba9f14cb1c19582227feca70d26fdf89fa7828a30870f745d04a11242d92` | `0.24.0-default/backup` |
| Custom | `sample/custom/data` and `sample/custom/browser`, selected through `storage-location.json` | `18126ff0438f264cf10a9b2cd5ff91ca50fe4ecab9b6e44a2ae8138ca8e3fe6c` | `0.24.0-custom/backup` |

Both samples remain in the UTM guest under `BASELINE_ROOT`. Each has
`manifest.json`, sqlite schema
34, a settled user/assistant turn produced through the app with a loopback
model provider, the `upgrade-baseline-skill` user Skill, a non-default light
theme, browser localStorage state, and a preserved
`baseline-project`. The settled assistant message and its message ID are
recorded in each manifest.

- `e2e.upgrade-baseline-enabled` is enabled for the selected project. Its
  historical fixture could rewrite the private settings marker at startup.
  Regenerate these two samples with the updated fixture before using them to
  validate private settings retention. The historical settings file SHA-256 is
  `18d9339e03259198a5b55b19d096d62b39b3a071ad1b52c1647734a5367a55fc`
  for default and
  `637441be1a83574021dfb1225c74d6ff161e8a1e566c9a9caede1104fdae73f1`
  for custom.
- `e2e.upgrade-baseline-disabled` remains disabled.
- Bundled `pie.office-runtime` is enabled only for the selected project.
- The backups contain the complete isolated home, user project, and, for the
  custom sample, the custom storage root. Their per-root integrity digests and
  restore instructions are in each `manifest.json`.
- The sanitized, machine-independent evidence record is checked in at
  `docs/project/pie-code-0.25.0-kylin-arm64-baseline/evidence.json`.
  Raw manifests, logs, traces, and backups remain guest-only.

### Process-tree listeners and egress

The offline workbench ran against the reinstalled package in the same
loopback-only namespace. Product and harness listeners were separated by
command line and PID:

- `127.0.0.1:39287` was the app's system-proxy relay, shared by the main,
  host-core, and sidecar processes.
- `127.0.0.1:42655` was the harness's explicit
  `--remote-debugging-port=0` listener.
- `127.0.0.1:44963` was the harness's local model/MCP fixture server.
- `127.0.0.1:44825` was the harness's rejecting proxy, passed to Chromium as
  `--proxy-server=http://127.0.0.1:44825`.

Ports are ephemeral per run. The raw `ss -lntup` and process snapshots are in
`BASELINE_ROOT/evidence/workbench/`. No listener bound
to a wildcard or non-loopback address.

`strace 4.26-0.2kylin3k1` was extracted from the Kylin archive package
`strace_4.26-0.2kylin3k1_arm64.deb`, package SHA-256
`f2d80e8c168b82adbc8156c4c99cdd15f58e234860f63188345b858676c293fb`.
The full process tree ran under `strace -f -yy` for connect and send syscalls.
The 1,720,800-byte trace, SHA-256
`62363f045a883de9aff68358068d4c0d40117bd99bbe9613ac3bf16e3dc14c47`,
contained only loopback requests plus three Chromium IPv6 route checks. The
checker reported `PASS process-tree network trace: only loopback requests
(3 IPv6 route checks)`.
This trace covers the instrumented workbench startup and its local model and
MCP workflows. The normal UKUI launch was checked for listeners. Its outbound
activity was not separately traced.

A TCP control to reserved address `192.0.2.1` was rejected with exit status 1.
A connected IPv4 UDP control used a local veth pair and failed the same check
on `write(3<UDP:[192.0.2.2:39712->192.0.2.1:9]>, ...)`, also with exit status
1 and the reported non-loopback array `["192.0.2.1"]`. This covers the
write-without-sockaddr path for both IPv4 and IPv6 sockets; the parser has
seven focused regression tests in `scripts/e2e/egress-trace.test.mjs`. Raw
traces, checker output, and tool provenance remain in
`BASELINE_ROOT/evidence/workbench/`; the two small
negative-control results and hashes are recorded in
`docs/project/pie-code-0.25.0-kylin-arm64-baseline/evidence.json`, without
committing logs, traces, or machine-specific paths.

This baseline used loopback fixtures. A direct install on an untouched stock
image remains unverified. Issue #58 tested a clean application installation
in a disposable system write layer and compared the installed dependency
versions with the source ISO manifest.

## Issue #22: 0.23.1 qualification — 2026-11-27

Build commit and maintenance base: `3a6bc1f35790b278aee228204e420b4ab06f888e`
(`origin/pie-code`). The ARM64 Debian build used Electron 43.6.0 and a
Debian 11 Host toolchain. This change adds acceptance checks and leaves
the packaged application sources unchanged.

- Package: `pie-code_0.23.1_arm64.deb`, 305,255,816 bytes
  (76,043,636 bytes smaller than the 381,299,452-byte reference).
- SHA-256: `ae9605579a88faa6f54d8602512c9ff5b700dd0fa5f36c0780bebfe978301300`.
  This matches the DEB used for the clean install and both upgrades.
- Office harness base: the same maintenance commit. The clean installation
  and both in-place upgrades used the checked-in
  `scripts/e2e-offline-office.mjs` (Git blob
  `21bfd40d8bc2eb6ea8944da6dc0e1857940884db`) and shared package outputs from
  that base. Reproduce with the Word and other Skill commands above.
- Upgrade source SHA-256: published 0.23.0
  `4078e13c28d90123e65440a6ae2808c1d839391297328d26f60721e9ff7e4fbb`;
  legacy 0.23.1 `3770cc9f977d7e33c0b8b3b067ccc0368d80fd6333ffb74ea07a0c95f48d3e44`.
- Target: UTM Kylin Desktop V10 SP1 (2403), build 20240407/54202,
  ARM64, glibc 2.31 and system Python 3.8.10. Installs used disposable
  package databases and read-only application directories during tests.
  No additional operating-system packages were installed. The network
  namespace had only loopback, and no CheeseAgent was available.

| Check | Outcome |
| --- | --- |
| Package inspection | Passed. Checked the actual DEB, `app.asar`, and the nested dateutil time-zone archive. The package carries the disabled Office Runtime extension without contributed Skills, old launchers, templates, or the WX offline archive. Verified 523 ARM64 ELF files at glibc 2.31 or below; optional microphone add-ons are excluded from that count. |
| Office Skills | Passed. All five original Skills ran independently through local Agent sessions with the usual Bash denial and approval flow. Readback covered editable DOCX and PPTX, thumbnails, XLSX formula caches of 250 and 260, ordered PDF merge and all three Office exports, and WX conversion audits and independent review. Inputs and supplied Skill files were preserved. |
| Runtime scope and network | Passed. Verified default off, Everywhere including an unbound session, selected projects and switching, restart, disablement, and matching terminal environment. System Python, glibc, and system-shell PATH matched before and after. The Word process tree made only loopback requests; the checker rejected a separate non-loopback negative control. The remote Bash scope fixture passed in an isolated Debian 11 ARM64 container using this DEB's Host and resources. |
| Upgrades | Passed in place from the published 0.23.0 and a legacy 0.23.1 candidate enabled for a project. Both retained non-default storage locations, browser state, the light theme, the existing project file, completed conversation and original user Skill. The legacy path used a relative state directory through a symbolic link. The old extension was absent, the new runtime started disabled with an empty project list, and Bash in the old project could not see the runtime. |
| User plugins | Passed. Saved a setting from the plugin's configuration sheet, changed and reloaded the development source, and removed the plugin without deleting its source. The native file picker accepted versions 1.0.0 and 1.0.1 of the same local plugin ID; the replacement kept the selected project and stayed enabled. Uninstall removed the installed package from the plugin list. |

Selected rerun output (the three installations printed the same DEB digest
above, and the runner reported no failed steps):

```text
PASS clean-install
PASS word
PASS pptx
PASS xlsx
PASS pdf
PASS wx
PASS seed-0230
PASS upgrade-install-0230
PASS verify-0230
PASS seed-legacy
PASS upgrade-install-legacy
PASS verify-legacy
PASS process-tree network trace: only loopback requests (0 IPv6 route checks)
PASS system-unchanged
```

JavaScript: 9,659 passed, 37 skipped, no failures. Host: 1,329 passed,
one ignored, no failures. Desktop typecheck and lint passed. A pristine
Kylin OS image, physical hardware, the native UKUI launcher, optional
microphone add-ons, and live intranet endpoints were not tested.

The Office payload uses AlmaLinux LibreOffice 7.1.8.1
(`7.1.8.1-3.el8_10.alma.1`) and Poppler 20.11.0
(`20.11.0-14.el8_10`), with packaged notices and source references. The
only Office font is OpenSymbol from that LibreOffice build. KaTeX fonts
remain part of the desktop renderer. The DEB does not include LibreOffice
6.4 or the separate CheeseAgent fonts layer. Release handoff still requires
verification and provision of the complete corresponding source set and
confirmation of redistribution coverage for the staged runtime and fonts.
