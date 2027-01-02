# Computer Use Evidence (Stage 1 & Windows Stage 2)

What was built for [ADR 0342](../adr/0342-os-computer-use-capability.md) stage 1,
[ADR 0344](../adr/0344-computer-use-whole-desktop-grant.md), and
[ADR 0347](../adr/0347-windows-computer-use-patterns-with-physical-fallback.md)
Windows stage 2 — and, more importantly, what has *not* been verified on a real
device or target OS. This file contains no window titles, no captured pixels,
and no credentials.

## Shape

| Layer | Where | State |
|---|---|---|
| Contracts, settings, error codes | `packages/shared/src/computer-use.ts`, `errors.ts`, `protocol.ts` | Implemented, unit-covered |
| Refusals, grant broker, desktop scope and binding | `crates/host-core/src/computer/policy.rs`, `long_press.rs`, `uid.rs` | Implemented, unit-covered on macOS/Linux/Windows |
| macOS backend (`AXUIElement`, `CGWindowList`, `CGEventPostToPid`) | `crates/host-core/src/computer/macos/` | Implemented; Stage 1 device probe ran on macOS 15 (see below) |
| Windows pure logic, UIA traversal resilience, and mockable action executor | `crates/host-core/src/computer/windows_core/` | Implemented; unit- and simulation-tested on macOS/Linux/Windows |
| Windows native backend (Win32, UIA patterns, WTS session lock, `SendInput`, `long_press`) | `crates/host-core/src/computer/windows/` (`mod.rs`, `actions.rs`, `dpi.rs`, `ffi.rs`, `input.rs`, `integrity.rs`, `tests.rs`, `fixture_tests.rs`) | Implemented; cross-typechecked on macOS (`x86_64-pc-windows-msvc`), **not runtime-executed on macOS**; wired to GitHub Actions `rust-windows` (`windows-latest`) |
| Linux backend | `crates/host-core/src/computer/backend.rs` | Explicit unsupported backend (`COMPUTER_PLATFORM_UNSUPPORTED`) |
| `computer.*` RPC, Stop cooldown, audit | `crates/host-core/src/rpc/computer_rpc.rs` | Implemented; `long_press` parameter guard unit-covered; cooldown rule covered in `policy` |
| Bounded loop, action schema, window switch | `packages/computer-use/` | Implemented, unit-covered |
| `Computer` tool, automatic grant, capture, overlay driver | `apps/desktop/electron/main/computer-use/` | Implemented, refusal and mint paths unit-covered |
| Tool declaration and host gate | `packages/agent-runtime/src/computer-use/tool.ts`, `packages/host-runtime/src/agent-sidecar.ts` | Implemented |
| Indicator with Stop, settings, drawn cursor | `apps/desktop/src/features/computer-use/`, `features/settings/computer-use/` | Implemented; unit/component coverage for settings/permission/cursor overlay |
| Target picker and grant card | — | Removed by ADR 0344; the renderer cannot enumerate windows or mint a grant |

## Windows Behavioral Parity Reference

Windows backend behaviors and test coverage were audited against
`deepseek-ai/deepseek-harness` (`master`, SHA
`361c7c02f1cdfd9afb63042cbbdf7f909d127754`, `packages/computer-use/cua-windows/`)
while preserving PI-Desktop's Rust-native architecture, single-grant policy,
`computer.*` RPC surface, and security boundaries:

- **Adapted into Rust (`windows_core` + `windows`)**:
  - Coordinate-addressed physical actions (`click`, `double_click`, `right_click`,
    and multi-axis `scroll`) validated against live window bounds, focus,
    interactability (`IsWindowVisible && !IsIconic && IsWindowEnabled`), and
    `WindowFromPoint` hit-testing + integrity checks.
  - Interactive session / secure desktop detection combining `WTSConnectState`
    (`WTSActive`) and `OpenInputDesktop` (`Default`), failing closed on error.
  - Top-level window enumeration excluding transient `Windows.UI.Core.CoreWindow`
    handles and windows from other WTS sessions.
  - UIA traversal resilience: vanished descendants and failed child/sibling
    steps are isolated without emitting phantom `"unknown"` nodes while later
    siblings remain readable; a vanished root fails with `TargetGone`; timeouts
    propagate; cyclic `RuntimeId`s stop; depth/node bounds set `truncated`;
    mid-walk window resizes fail closed.
  - Accessibility pattern expansion: `InvokePattern` -> `TogglePattern` ->
    `LegacyIAccessible`, `ValuePattern` -> `RangeValuePattern` ->
    `LegacyIAccessible`, and dual-axis `(dx, dy)` `ScrollPattern` / wheel
    (`MOUSEEVENTF_WHEEL` + `MOUSEEVENTF_HWHEEL`).
  - Input release safety: refused mouse `down` never emits an orphan `up`;
    partial `SendInput` chord delivery releases already-pressed keys/modifiers
    in reverse order; `VK_LWIN` carries `KEYEVENTF_EXTENDEDKEY`; virtual-desktop
    normalization uses `(width - 1)` / `(height - 1)` and fails closed on
    unusable bounds; OS-level shell/SAS chords (`ctrl+alt+delete`, `alt+tab`,
    `alt+escape`, `ctrl+escape`) are refused.
  - Self-contained Win32 fixture test (`fixture_tests.rs`) exercising real
    Win32/UIA enumeration, `measure`, tree inspection, `Invoke`/`Value` patterns,
    password-field `SecureInput` refusal, disabled-window physical refusal, and
    destroyed-window `TargetGone`.
- **Deliberately not imported (architecture / contract boundary)**:
  - Out-of-process C# helper daemon, named pipes, `SharedJob`, `AppsFolder`
    AUMID catalog / `launchApp`, per-app consent store, `OperationPrepare` /
    `InputGap` multi-agent arbitration.
  - Free-standing `toggleMouse` / `sendKeyEvent` down/up (ADR 0347 keeps
    host-owned bounded `long_press`), `PostMessage` background input (ADR 0347
    uses UIA patterns + recorded physical fallback), `paste` / `drag` public
    actions (deferred by ADR 0347), and exposing raw field values / `TextPattern`
    contents in `inspect` (forbidden by ADR 0342).
  - Blocking all `win+*` chords globally is deferred as an explicit policy
    decision because existing tests assert `parse_chord("win+r").is_some()` and
    map `cmd` to `VK_LWIN` on Windows.

## What ran on macOS (local host verification)

Executed on macOS (`aarch64-apple-darwin`) against the task worktree:

| Check | Result | Scope |
|---|---|---|
| `cargo fmt --all -- --check` | Passed | All Rust workspace crates |
| `cargo test -p host-core --locked computer::` | 62 passed, 0 failed, 0 ignored | Cross-platform policy, `uid`, `long_press`, `macos` unit tests, and `windows_core` pure-logic + simulated-boundary tests |
| `cargo test -p host-core --locked rpc::computer_rpc::tests` | 1 passed, 0 failed | `long_press` extra-field rejection |
| `cargo clippy -p host-core --all-targets --locked` | Passed (0 new warnings; pre-existing warnings only in unrelated modules) | Host-core macOS target |
| `node scripts/check-architecture.mjs --base origin/main` | Passed (`Oversized files that grew: 0`) | Architecture LOC ratchet |
| Ruby `YAML.safe_load` on `.github/workflows/ci.yml` | Passed (`rust-windows` has 20 steps including computer-use) | CI workflow syntax |
| Scratch `cargo clippy --lib/--tests --target x86_64-pc-windows-msvc` | Passed (0 errors, 0 new warnings) | Windows Rust compile/typecheck only (does **not** execute Windows code) |

## What did NOT run locally on macOS (Windows CI required)

No Windows binary was executed on macOS. Real Win32, UI Automation COM,
WTS session, token integrity, and input-synthesis tests **must** run on a
Windows host:

- **CI job**: `.github/workflows/ci.yml` -> `rust-windows` (`runs-on: windows-latest`)
  - `cargo test -p host-core --locked computer:: -- --test-threads=1`
  - `cargo test -p host-core --locked rpc::computer_rpc::tests`
- **Tests executed only on Windows CI (`#[cfg(target_os = "windows")]`)**:
  - `computer::windows::actions::tests::*`
  - `computer::windows::input::tests::*`
  - `computer::windows::integrity::tests::*` (live process token integrity RID)
  - `computer::windows::tests::live::*`, `uid_budget::*`, `live_tests::*`,
    `physical_live_tests::*`, `secure_desktop::*`
  - `computer::windows::fixture_tests::real_win32_fixture_verifies_uia_patterns_password_and_window_lifecycle`
- **Runner prerequisites & diagnostic behavior**:
  - Real desktop enumeration, `OpenInputDesktop`, `WTSConnectState`, and the
    Win32 UIA fixture require an unlocked interactive Windows desktop session
    (as provided by GitHub Actions `windows-latest`, also used by
    `windows-native-snap.yml`).
  - If a runner executes in a non-interactive service session, `secure_desktop`,
    `enumeration_returns_live_windows`, `a_refusal_is_justified_by_the_integrity_gap`,
    and `fixture_tests` fail diagnostically with `session_id`,
    `wts_connect_state`, and `input_desktop` rather than silently skipping.
- **Ignored live-pointer/WinForms tests** (`cargo test -- --ignored` on a real Windows desktop):
  - `physical_live_tests::a_right_click_either_dispatches_or_is_refused_for_elevation`
  - `native_validation::the_target_receives_a_timed_left_press_and_release`
  - `native_validation::the_native_flow_advertises_pointer_actions_and_resolves_a_far_uid`
  - `native_validation::a_password_box_refuses_value_and_keys`

## Historical Stage 1 macOS device probe

macOS 15 (Darwin 24.6), Accessibility granted to the probing process, Stage
Manager active, Screen Recording **not** granted. Driven by
`PI_DESKTOP_COMPUTER_USE_DEVICE=1 node scripts/e2e-computer-use-device.mjs`
against the real host binary and a throwaway data dir, with
`--act-app`/`--deny` for the input and denylist checks. 15 / 15 checks passed
(window enumeration with self-refusal, desktop-scope frontmost-usable bind,
live accessibility tree without values, rebind revision invalidation,
self/denylist/unknown refusals, `set_value` dispatch + budget decrement, and
Stop cooldown).

## Still unverified / residual risk

- **Windows runtime behavior is unverified until `rust-windows` CI runs** on
  `windows-latest` and the `#[ignore]`d real-desktop WinForms/pointer tests are
  exercised on an interactive Windows machine.
- **Full Electron + provider loop on a real device** (automatic mint through
  the `Computer` tool, capture under Screen Recording, drawn cursor alignment
  across DPI scales, Stop aborting the owning turn) remains separate from the
  host-core unit/fixture suites.
- **`confirm-each` input policy** remains unimplemented in Settings / approval
  cards (ADR 0344).
- **Linux AT-SPI backend** remains unimplemented (`COMPUTER_PLATFORM_UNSUPPORTED`).
- **Windows `win+*` / `cmd` shortcut policy** remains an open decision:
  `ctrl+alt+delete`, `alt+tab`, `alt+escape`, and `ctrl+escape` are refused,
  while `win+*` / `cmd -> VK_LWIN` currently preserves prior PI-Desktop tests
  pending an explicit decision on whether to align with DeepSeek's full `win`
  modifier refusal.
