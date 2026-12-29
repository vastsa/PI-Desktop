# Rust Auditor Suite (`example.rust-auditor`)

Multi-version Session Expert example plugin demonstrating both upgrade strategies, per-role private capabilities, PTC sandbox projection, controlled per-session state (`ctx.state`), `beforeTurnFinish` checks, and declarative `requestConfirmation`.

## Contributed Experts

- **`rust-reviewer` (Breaking-upgrade coexistence)**:
  - `1.0.0`: Legacy Agent-only (`baseModes.allowed: ["agent"]`), private tool `v1_legacy_scan`, delivery check `v1-stamp`.
  - `2.0.0` (`latest`): Supports `agent` and `ptc` (prefers `ptc`), private tool `v2_strict_scan` (`planSafeActions: ["scan"]`), private tool `v2_ffi_inspector` granted exclusively to local subagent `ffi-auditor`, `inheritGlobal: false`, private skill `skills/unsafe-checklist.md`, checks `v2-evidence` on `delivery` and `planDraft`.
  - New tasks only see `2.0.0`; historical sessions bound to `1.0.0` keep running `1.0.0`.
- **`cargo-release` (Smooth auto-upgrade)**:
  - Ships `1.0.0` alone with `cargo_crate_check` and `cargo-release-gate`. Replacing `1.0.0` with a newer key upgrades historical sessions smoothly on their next turn without a separate backup package pool.

## File Walkthrough

| File | Purpose |
| --- | --- |
| `manifest.json` | Declares `schemaVersion: 1`, `permissions: ["agent.expert"]`, `engines.piDesktop`, and `contributes.experts[]`. |
| `main.js` | Thin plugin entry module loaded by the plugin worker. |
| `assets/rust-reviewer.svg`, `assets/cargo-release.svg` | Static safe SVG avatars (<= 256 KiB, no scripts, inline event handlers, or external refs). |
| `experts/reviewer-v1.mjs`, `experts/v1/prompt.md` | Runtime module and prompt for `rust-reviewer` `1.0.0`. |
| `experts/reviewer-v2.mjs`, `experts/v2/prompt.md`, `experts/v2/ffi-auditor.md` | Runtime module, main prompt, and local `ffi-auditor` subagent prompt for `rust-reviewer` `2.0.0`. |
| `experts/release-v1.mjs`, `experts/release/prompt.md` | Runtime module and prompt for `cargo-release` `1.0.0`. |
| `skills/unsafe-checklist.md` | Expert-private skill granted explicitly to `main` and `ffi-auditor` in `2.0.0`. |

## Permissions

- **`agent.expert`** (`high` risk): Required to register Session Experts, private tools (`expert_*`), local subagents, `beforeTurnFinish` checks, `requestConfirmation` cards, and invocation-scoped `ctx.state` (`session_expert_kv` + `state/files/`, 10 MiB combined quota, no credentials).

## Avatar Notes

Both `avatar` entries reference local static SVGs inside `assets/`. Rust validation and Electron Main verify confinement, size (<= 256 KiB), and absence of active content, then serve each avatar as a base64 `data:image/svg+xml;base64,...` URI. If removed or invalid, the UI falls back to the uppercase monogram.

## Dev Load & Test

1. Open **Settings → Plugins → Load development plugin** and select `examples/plugins/expert-rust-auditor`.
2. Review and accept the `agent.expert` permission prompt.
3. Open a local **New Task Draft**, click **`+` → Summon Expert**, and choose **Rust Reviewer (v2.0.0)** or **Cargo Release (v1.0.0)**.
4. Hover the toolbar chip to inspect the portaled Expert Hover Card; switch between `Agent` and `PTC` to verify sandbox projection (`v2_strict_scan` projected into `tools.*` without expanding the direct tool bar).
5. Run automated coverage: `pnpm test:e2e:session-experts` and `pnpm test:e2e:session-experts:subagents`.
