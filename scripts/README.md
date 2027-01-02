# scripts

Repository automation. Every script here is invoked from a `package.json`
script, from a GitHub workflow, or by hand during a release; the alias column
gives the invocation the rest of the documentation quotes.

## Release gates

These are the checks that block a release. `release.mjs` runs the
release-documentation gate itself and refuses to tag while any version surface
disagrees, so a green `check:release-docs` is a precondition, not a substitute.

| Script | Alias | Purpose |
|---|---|---|
| `release.mjs` | `node scripts/release.mjs <version> [--tag]` | Bump every workspace version surface, commit, and optionally create the `vX.Y.Z` tag the Release workflow builds from |
| `check-release-docs.mjs` | `pnpm check:release-docs` | Verify the models.dev catalog, changelog and test list, `APP_VERSION`, workspace versions, Cargo versions, and both README release lines agree |
| `check-agent-policy-sync.mjs` | `pnpm check:agent-policy` | Verify `AGENTS.md` and `CLAUDE.md` share the same `Policy-Sync` token, cross-references, and non-negotiable policy anchors, quote only paths that exist, and fit the agent runtime's instruction budget |
| `check-marketplace-catalog.mjs` | `pnpm check:marketplace -- --url <url> --plugin <id>` | Marketplace catalog preflight; rejects missing package metadata and reports missing, blank, or non-string `author` fields separately |
| `check-style-tokens.mjs` | run by the desktop `lint` script | Fail renderer styles that hardcode values instead of design-system tokens |

## Packaging

| Script | Alias | Purpose |
|---|---|---|
| `notarize-and-staple-macos-release-dmg.sh` | `scripts/notarize-and-staple-macos-release-dmg.sh [release-dir]` | Submit the single DMG a native macOS job produced to Apple's notary service (`xcrun notarytool submit --wait`), require `status: Accepted`, then attach and validate the ticket (`xcrun stapler staple` / `validate`); run by the Release workflow when `sign_macos` is set. electron-builder only notarizes the `.app`, so the DMG needs this separate submission |
| `macos-stapler-retry-shim.sh` | injected by `macos-signing-watchdog.mjs` when `PI_STAPLER_MAX_ATTEMPTS` is set; also called by the DMG notarization and release verification scripts | Retry `xcrun stapler staple` and `xcrun stapler validate` up to the configured bound; all other `xcrun` commands pass through unchanged |
| `verify-macos-release.sh` | `scripts/verify-macos-release.sh [release-dir]` | Fail unless the one `PI-Desktop.app` and DMG under the release directory are Developer ID-signed, notarized, and stapled; run by the Release workflow after stapling |
| `macos-signing-diagnostics.sh` | `scripts/macos-signing-diagnostics.sh [--require-identity]` | Print the non-secret signing baseline before packaging (system, `codesign`, keychain identities/list/default, Xcode notary tools, Apple timestamp reachability). Informational by default, because the Developer ID identity is imported from `CSC_LINK` during packaging; `--require-identity` makes a missing Developer ID fatal |
| `macos-bundle-inventory.mjs` | `node scripts/macos-bundle-inventory.mjs <app-or-release-dir>` | Count what the signing phase has to touch: entries, Mach-O binaries, `.dylib`/`.node`/frameworks/nested bundles, per-directory cost, and the largest binaries (`signing-candidates`). Informational; run after every macOS package build |
| `macos-signing-watchdog.mjs` | `node scripts/macos-signing-watchdog.mjs [options] -- <command>` | Run a long silent phase (`electron-builder` signing, `notarytool submit --wait`) with a heartbeat, phase tracking, stall diagnostics (last file, `ps` state, codesign log tail), per-file codesign timings, optional bounded app stapler retries, and a hard timeout that fails instead of hanging; it forwards the child output and exit code unchanged and redacts `CSC_KEY_PASSWORD`/`APPLE_APP_SPECIFIC_PASSWORD`/`CSC_LINK` values plus `--password` arguments |
| `macos-codesign-shim.sh` | used by `macos-signing-watchdog.mjs` | PATH shim that timestamps every `codesign` invocation and then executes the real `codesign`; inert unless `PI_CODESIGN_LOG` is set |
| `export-linux-asar.mjs` | `node scripts/export-linux-asar.mjs` | Copy the Linux `linux-unpacked/resources/app.asar` into the versioned release asset used for system-Electron repackaging |
| `build-desktop-release.mjs` | called by the desktop `dist` / `dist:*` scripts | Build the native runner target without publishing; Windows runs separate NSIS, ZIP and portable EXE passes and stamps their updater distribution metadata |
| `../apps/desktop/build/verify-windows-distribution.cjs` | electron-builder `afterPack` hook | Fail a Windows build whose packed `app.asar` carries another target's `piDistribution` marker |
| `check-linux-host-glibc.mjs` | `node scripts/check-linux-host-glibc.mjs [bin]` | Fail a Linux host-core binary whose needed glibc is above 2.35 |
| `install-aiuo-host.sh` | `scripts/install-aiuo-host.sh [--systemd] [--version <ver>] [--archive <file>] [--mirror <prefix>]` | One-click Linux server installer for `aiuo-host`: verifies glibc >= 2.35 and SHA-256 checksums, runs the bundled verified `install.sh`, creates the `aiuo-host` CLI wrapper, and optionally registers `aiuo-host.service` under systemd |
| `make-icon.py` | `python3 scripts/make-icon.py` | Derive the package PNG, the macOS tray template, and the iconset/ICNS from the canonical PNG |
| `publish-screenshots.py` | `python3 scripts/publish-screenshots.py` | Publish documentation screenshots |

## Development

| Script | Alias | Purpose |
|---|---|---|
| `dev-electron.mjs` | `pnpm dev`, through `predev` | Launch Electron against the dev server. On macOS it builds and reuses the fingerprinted branded host bundle under `.cache/electron-dev/` |
| `bench-desktop-motion.mjs` | `node scripts/bench-desktop-motion.mjs [new-report.json]` | Check status animation lifecycle in isolated Electron windows; supply a new output file to measure instead (Apple Silicon macOS) |

For a motion comparison, run on the same display, with reduced motion off,
the desktop otherwise quiet and the test window left in control of focus.
The fixture renders the desktop project indicators and Thinking component
with the actual status styles, not live tasks, model output or scrolling.
Each surface runs idle, eight project indicators, additional tool activity,
and visible but unfocused activity. A second blank window takes focus.

After a 1.5 s warmup each row records four 1 s `IOAccelerator` samples
(`deviceGpu` is their mean across the **whole system**). `rendererCpu` and
`gpuProcessCpu` are cumulative process CPU time deltas as percentages of
one core. `fps` counts `Display::DrawAndSwap` trace events per second for
the isolated Electron instance in a separate 2 s interval. Compare those
rates first; changes in unrelated GPU load can swamp the hardware samples.

## End-to-end

Run relevant task-candidate E2E from the dedicated request worktree, reusing
the provisioned host environment as required by `AGENTS.md`. Live providers,
paid APIs, and the user's running desktop require explicit request
authorization. Use isolated profiles and deterministic local fixtures.
The scenarios are specified in
[the E2E test plan](../docs/spec/06-delivery/04-e2e-test-plan.md).

| Script | Alias | Purpose |
|---|---|---|
| `e2e-tool-admission.mjs` | `node scripts/e2e-tool-admission.mjs` | Isolated real-host tool admission: queued Bash burst leaves capacity for another session's Read/Write and recovers all counters |
| `e2e-window-snap.mjs` | `pnpm test:e2e:window-snap [--matrix --artifacts <new-directory>] [--baseline] [--external-pointer] [--prepare <directory>]` | Windows shell snapping, native frame pixels, resize/minimums, maximize/restore and fullscreen through production Main/Host services; [independent replay](../docs/project/windows-native-snap-replay.md) |
| `e2e/run-window-snap.ps1` | Portable fixture `run.ps1 -Matrix -ArtifactDirectory <new-directory>` | Interactive baseline/candidate job with source/binary provenance and retained results, logs and pixel artifacts |
| `e2e-smoke.mjs` | `pnpm test:e2e` | Protocol-level E2E against host-core, plus an optional live model |
| `e2e-plan.mjs` | `pnpm test:e2e:plan` | Plan state, checkpoint artifact, and approval transitions |
| `e2e-transcript-cache.mjs` | `pnpm test:e2e:transcript-cache` | Isolated Host RPC regression for large transcript cache creation, append plus middle Task rewrite, legacy cache recovery, paging, message navigation, invalid UTF-8 recovery, and process restart |
| `e2e-plan-ui.mjs` | `pnpm test:e2e:plan-ui` | Plan approval through the rendered UI |
| `e2e-electron-boot.mjs` | `pnpm test:e2e:boot` | Electron boot probe |
| `e2e-computer-use-device.mjs` | `PI_DESKTOP_COMPUTER_USE_DEVICE=1 node scripts/e2e-computer-use-device.mjs` | Real-device computer-use acceptance against host-core: capabilities, window enumeration and its order, the automatic desktop grant, a real accessibility inspection, a rebind, the self-target/denylist/unknown-window refusals, and the Stop cooldown. Opt-in because it reads the operator's screen; `--act-app "<app>"` dispatches one real action, `--deny "<app>"` proves the denylist, `--titles` prints window titles (withheld by default). macOS only until stage 2 |
| `e2e-provider-client-certificate.mjs` | `pnpm test:e2e:provider-client-certificate` | Isolated Electron 43 model discovery with optional client certificates, authenticated proxy routing, redirects and cancellation |
| `e2e-provider-recovery.mjs` | `node scripts/e2e-provider-recovery.mjs` | Isolated desktop with a localhost fault-injection provider: socket failures, interrupted streams, Responses recovery, exhausted retries, Continue, and recovery across eleven real Read calls. Requires a built desktop/runtime and host binary (`PI_DESKTOP_HOST_BIN` when outside the checkout); retains screenshots and JSON under `.artifacts/issue-699/` |
| `e2e-settings-scroll.mjs` | `pnpm test:e2e:settings-scroll` | Production Settings component navigation, search anchoring, focus-on-mount, and scroll behavior |
| `e2e-transcript-render.mjs` | `pnpm test:e2e:transcript` | Production transcript render boundaries, runtime status geometry, and deterministic smooth-text cadence |
| `e2e-plugin-ui-slots.mjs` | `pnpm test:e2e:plugin-ui-slots` | Install UI Slots Lab and Code Review in an isolated app; exercise all seven slots and deferred activation |
| `e2e-plugin-slot-history.mjs` | `pnpm test:e2e:plugin-slot-history [--base <ref>] [--out <directory>]` | Compare real renderer slot work and verify Code Review across three million-token histories; write PNGs and raw JSON outside source control |
| `e2e-transcript-history-loading.mjs` | `node scripts/e2e-transcript-history-loading.mjs [--manual]` | Production transcript and `SessionPane`/store probe for unlocked ahead-loading prefetch (`100px` mid-IO scroll + `<= 2px` prepend anchor), adaptive speed/latency lead and unlocked hard-edge fallback, paired idle/running × tail/paginated smooth return-to-latest (`>= 3` intermediate frames, `<= 2px` reversal, no blank frame), native wheel input, and error/empty/hide recovery; included by `e2e-transcript-render.mjs`. `--manual` opens a disposable 1,000-message synthetic conversation (40 initially loaded, 100 per page) with page-complete/fail controls and request status; `--manual-smoke` verifies toolbar paging/reset and bidirectional native-wheel frame gaps; see [manual cases](../tests/history-loading-scroll-test-cases.md) |
| `e2e-transcript-anchor-repair.mjs` | `node scripts/e2e-transcript-anchor-repair.mjs` | Real React/Markdown/Chromium clamp, source/text/character reconstruction, native input/layout and boundary regressions; nonempty painted crops, `<2px` samples, `--inject-drift` negative control; isolated profile, no Host/providers; included in transcript-render CI |
| `manual-transcript-desktop.mjs` | `node scripts/manual-transcript-desktop.mjs [--smoke\|--interaction-smoke]` | Complete PI-Desktop sidebar/chat/Composer with scratch-isolated Host data and 1,000-message plus long-answer sessions. `--smoke` checks readiness; `--interaction-smoke` crosses a real Host page with native wheel input and checks the actual latest button, nonblank navigation and <=2px arrival drift. Automated modes confirm normal application quit; no provider is configured |
| `e2e-gen-ui.mjs` | `pnpm test:e2e:gen-ui` | Offline production GenUI card/protocol journey: slider, theme, expand/Escape, viewport cleanup, global frame quota, and response-level cross-session sandbox |
| `e2e-renderer-responsiveness.mjs` | `pnpm test:e2e:renderer-responsiveness` | Native Electron click, typing, session switching, disclosure, and scroll while an isolated child process streams large transcript deltas |
| `e2e-config-sync-multidevice.mjs` | `pnpm test:e2e:config-sync` | Four isolated host-core processes against a SigV4-validating local S3 fixture; covers credential opt-out, approvals, concurrent edits/conflict resolution, mapped skill resources, deletion, sync/backup restore, restart, password rewrap, encrypted storage and cleanup |
| `e2e-supervision.mjs` | `pnpm test:e2e:supervision` | Process supervision and restart behavior |
| `e2e-subagents.mjs` | `pnpm test:e2e:subagents` | Subagent registry over RPC, then through the real loader (D202) |
| `e2e-subagent-scratch.mjs` | `pnpm test:e2e:subagent-scratch` | Offline Task delegation with the real runtime and Host: scoped scratch Write/Edit, sibling denial, and parent readback |
| `e2e-background-continuation.mjs` | `pnpm test:e2e:background-continuation` | Local SSE provider, real Host and production runtime/Main admission: daemon failure delivery, repeated `BashOutput` handoff for a finite command, one automatic continuation and settings revocation. |
| `e2e-async-scheduling.mjs` | `pnpm test:e2e:async-scheduling [--keep]` | **Current scheduling E2E** against built Desktop, real Main/sidecar/Host and a local SSE provider: repeated `TaskList` handoff, cross-turn automatic subagent delivery, buffered `TaskReport` persistence, sidecar acknowledgement with `pendingDeliveryCount` returning to 0, duplicate-continuation guard, and Composer Stop all aborting delegates with pending deliveries suppressed. Set `PI_ASYNC_SCHEDULING_SCREENSHOT_DIR` to capture review PNGs outside the repo. |
| `e2e-send-now-subagents.mjs` | `pnpm test:e2e:send-now-subagents` | Production Composer queue and Main IPC with real Rust Host/agent sidecar and a local SSE fixture; Send now steers the held active turn while two background delegates run, holds the steering transcript append until the row is verified in both the in-memory and durable queues, then confirms one history entry and retains ordinary FIFO input. After the parent and FIFO turns settle, both delegate responses produce one automatic `TaskReport` continuation turn. Requires Linux/macOS HOME isolation, uses temporary HOME/data, and accepts `PI_DESKTOP_HOST_BIN` for a reused Host binary. |
| `e2e-agent-live.mjs` | `node scripts/e2e-agent-live.mjs` | Live streaming chat through agent-runtime + host-core. Requires `PI_DESKTOP_TEST_API_KEY`, `PI_DESKTOP_TEST_BASE_URL`, and `PI_DESKTOP_TEST_MODEL` (no defaults), so it has no `pnpm` alias |

### Configuration-sync live S3 opt-in

Build the task's Host binary and shared package first, reusing the existing
development toolchain. Set `PI_DESKTOP_HOST_BIN` if the binary is outside the
worktree. The default command uses only local S3 and temporary Host profiles.
With explicit authorization, run:

```bash
node scripts/e2e-config-sync-multidevice.mjs --live-s3 --env-file /authorized/path/.env
```

Live administration needs an existing Python 3 + boto3 environment. The file
must provide `S3_HOST`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY`,
`S3_SECRET_KEY`, `S3_DOMAIN_MODE` (`false` = path-style), and optionally
`S3_SESSION_TOKEN`. Credentials stay in memory/stdin, never arguments or logs.
The harness creates its own UUID prefix under `pi-desktop-tests/`, checks
initial emptiness, then runs the same actual Host journey. It needs scoped
list/get/put/delete and bucket-versioning read permission; versioned buckets
also need version listing/deletion. It stops every Host before deleting only
the exact test-prefix inventory, including versions/delete markers, and checks
final emptiness. Failed preflight never grants cleanup ownership. No production
Desktop profile, model call or executable capability is used. Output records
the candidate/base and Host binary hash; uncommitted task changes are explicit.

## Continuous integration

| Script | Alias | Purpose |
|---|---|---|
| `check-dependency-advisories.mjs` | `pnpm check:advisories` | Check high and critical npm advisories against reviewed development-only exceptions, and reject stale exceptions. The separate Dependency audit workflow also runs `cargo audit`. |

`.github/workflows/ci.yml` runs on pushes to `main`, pull requests and manual
dispatch. Pushes and PRs that change only `docs/**` or `**/*.md` are excluded.
Independent jobs test the same revision:

- **JS build / typecheck / lint / architecture / test** builds the workspace
  (including docs), typechecks Desktop, and runs lint and architecture checks.
  `pnpm test:repo` covers repository scripts and the release-card tests with
  headless Chrome (`CHROME_BIN`). Desktop TypeScript tests run once via
  `pnpm --filter @pi-desktop/desktop test:vitest`, followed by tests in the
  remaining workspace packages.
- **Desktop unit tests** run both Node test globs in three Linux shards. Each
  shard uses one virtual display and runs files serially for focus and clipboard
  isolation. After building, reproduce a shard from `apps/desktop` with
  `LC_ALL=C PI_TEST_XVFB=1 xvfb-run -a -s '-screen 0 1600x1000x24' sh ../../scripts/e2e/with-openbox.sh node --test --test-concurrency=1 --test-shard=1/3 test/*.test.mjs electron/test/*.test.mjs`.
  On a workstation with a display, `pnpm --filter @pi-desktop/desktop test`
  runs both Desktop runners without sharding.
- **Desktop macOS native tests** cover Finder metadata, app branding, signing
  and canonical temporary paths. The Windows job also tests storage migration.
- **Electron E2E** runs extensions and Host workflows, desktop interactions,
  and transcript probes on separate runners. The extensions runner alone owns
  the conditional PR slot-history comparison and artifact. Session Experts
  retains separate MCP, core and UX/lifecycle jobs.
- **Rust host-core** runs formatting, Clippy, `cargo test -p host-core --locked`
  and the separate Windows checks.

After applicable checks succeed, `pi-pr-review.cjs` prepares a review plan
(`pi-review-plan.json`), change inventory, and patch excerpts. On small and
medium PRs (up to 30 changed code files), full reviews run the four dimensions
(`correctness`, `security`, `data`, `docs`). On larger PRs,
`pi-review-shards.cjs` partitions code changes into up to six domain shards plus
`docs`, each with its own scoped prompt and budget. After a completed full
baseline, `pi-review-state.cjs` loads the prior bot-authored Review Ledger
(`<!-- pi-review-ledger:v1 ... -->`), compares Git blob SHAs to isolate newly
changed files across rebases and `main` merges, and switches bounded follow-up
pushes to targeted `verify` (closing prior tracked `F-xx` findings) and `delta`
(or `docs`) stages with convergence guards. Maintainers with write/admin access
can force a full pass with `@pi full-review` or dismiss an item with
`@pi dismiss F-xx`. Each inspection uses `pi-review-repository.mjs` from the
trusted checkout to read Git objects at `REVIEW_BASE` and `REVIEW_HEAD`, not
the runner filesystem, and records only literal tracked paths read/diffed for
deterministic coverage accounting. `pi-review-report.cjs` extracts final
Markdown (stripping internal structured ledger blocks and rejecting leaked tool
traces) from the Pi execution file; only the stage report is uploaded, not the
event log. Run `node --test scripts/pi-pr-review.test.mjs` to test the gate,
ledger state, sharding, repository queries and publication with local fixtures
and no provider credentials.

`pi-review-budget.mjs` uses Pi's `turn_end` hook to retire `review_repo`
before the final answer. Generic filesystem tools cannot provide the same
pinned Git views. Use `start` and `limit` for precise windows; the default
pages are 160 source lines, 20 search hits or 80 diff lines. Inspect the
folded usage section for actual turns, tool calls, partial counts and USD
estimates from `.github/pi-models.json` `pricing`. The section credits
`pi-agent-action` as the runner. If
an inspection fails, use **Re-run failed jobs** on the original run while
its one-day artifacts are available, rather than rerunning all inspections.

For budget comparisons, replay the same ordered `tool_execution_start`
arguments against the same two Git objects. Compare tool output bytes,
distinct files read and whether the originally cited head lines were in the
returned read windows. Keep parallel calls in their original turn. These
measure retrieval, not model quality, billed tokens or provider latency.

For example, the #2732 replay used the 898 recoverable queries from run
`49804368043` at base `a3490a444025` and head `5104d867c982`. The original
windows returned 5,294,487 bytes across 118 distinct files read. The large
budget returned 2,365,039 bytes in 523 queries across 98 files. Across the
four inspections it still reached all 13 cited source locations in comment
`7772420801`; applying the shorter 32-turn budget to every inspector with
the same new windows reached only 10. This is a replay of fixed queries,
not a live comparison of the resulting findings.

For a PR with a supported visible control, `pi-ui-paths.cjs` supplies the same
`PI_UI_TARGETS` JSON to both isolated `pi-ui-capture.mjs` runs and the offline
comparison job. `node scripts/pi-ui-demo.mjs <root> <surface> <base-sha> <head-sha>`
reads `<root>/before` and `<root>/after` and writes `<root>/preview` only if
the captured controls match the change. Use a fresh output root per surface.
See [the PR evidence rules](../docs/spec/06-delivery/03-ai-development-workflow.md)
for supported destinations and when screenshots must be supplied manually.

`.github/workflows/docs-check.yml` covers the paths `ci.yml` ignores: it runs
`pnpm docs:check` (the docs locale pair check) when `docs/**`, the READMEs, the
shared changelog sources, or the check scripts change. `check:release-docs` is
deliberately not in CI because release branches must pass it with the stable
version explicitly supplied for a prerelease preview.

`.github/workflows/release.yml` builds on a `v*.*.*` tag. A `verify` job first
repeats the `ci.yml` checks (a tag push does not trigger `ci.yml`), and the
build matrix waits for it. Each platform runner then
validates the tag against `apps/desktop/package.json` before packaging, then
runs the native `dist:mac`, `dist:win`, or `dist:linux` command. The Linux
job uses Ubuntu 22.04 so host-core stays on glibc 2.35, then
`scripts/check-linux-host-glibc.mjs` refuses a binary that needs a newer
glibc. Each Linux runner (native x64 and arm64) also exports the exact
app.asar from its own unpacked tree as a versioned release asset; the macOS
matrix covers arm64 and Intel x64 and
the publish job assembles the GitHub Release. Tag builds Developer ID-sign,
notarize, and staple macOS artifacts; `workflow_dispatch` may set
`sign_macos: false` only for unsigned debug artifacts. See the [release
runbook](../docs/spec/06-delivery/06-release-runbook.md).

### Packaged startup regression

For a packaged startup check, run
`node scripts/e2e-electron-boot.mjs <packaged-executable>` after `pack`.
It exercises the installed layout with an isolated profile and the same boot
probe as `pnpm test:e2e:boot`.

### Provider certificate regression

- `node scripts/e2e-provider-certificates.mjs`: real desktop launcher and
  bundled sidecar against a loopback TLS model; tests trust, terminal failure,
  inherited extra CA, and hostname validation. Requires installed Electron.
- `node scripts/e2e-provider-certificate-ui.mjs`: production transcript error
  component, localized guidance and detail disclosure. Requires built desktop
  styles. Optional `PI_CERTIFICATE_EVIDENCE_DIR` saves a review screenshot;
  `--baseline` renders the `origin/main` error component for comparison.
  `--client-restriction` instead exercises exact client-attestation refusals
  with synthetic HTTP 403 error envelopes and unchanged raw details.

### Plan artifact reopen regression

`pnpm test:e2e:plan-artifact-reopen` runs the built production Desktop with an
isolated scratch profile/workspace and host-seeded plan history, without model
calls. It clicks the real history card and checks bundled File Manager content
after closing or switching documents, then checks dirty drafts and A-to-B-to-A.
Use `E2E_ROOT` to retain logs, screenshots and candidate hashes at a chosen
scratch path. `PI_DESKTOP_HOST_BIN` selects an existing compatible host binary.
The baseline runner without `--extended` captures both original failure modes.
