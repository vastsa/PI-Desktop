# Rust Auditor Suite (`pi.expert-rust-auditor`)

Bundled multi-version Session Expert plugin mirroring `examples/plugins/expert-rust-auditor` under the `pi.*` bundled plugin namespace. Demonstrates breaking-upgrade coexistence, smooth single-version auto-upgrade, per-role private capabilities, PTC sandbox projection, `ctx.state`, `beforeTurnFinish`, and `requestConfirmation`.

## Contributed Experts

- **`rust-reviewer` (Breaking-upgrade coexistence)**:
  - `1.0.0`: Legacy Agent-only (`baseModes.allowed: ["agent"]`), private tool `v1_legacy_scan`, delivery check `v1-stamp`.
  - `2.0.0` (`latest`): Supports `agent` and `ptc` (prefers `ptc`), `v2_strict_scan` (`planSafeActions: ["scan"]`), `v2_ffi_inspector` granted only to local subagent `ffi-auditor`, `inheritGlobal: false`, private skill `skills/unsafe-checklist.md`, checks `v2-evidence` on `delivery` and `planDraft`.
- **`cargo-release` (Smooth auto-upgrade)**:
  - Ships `1.0.0` alone with `cargo_crate_check` and `cargo-release-gate`.

## File Walkthrough

| File | Purpose |
| --- | --- |
| `manifest.json` | Declares `schemaVersion: 1`, `id: "pi.expert-rust-auditor"`, `permissions: ["agent.expert"]`, and `contributes.experts[]`. |
| `main.js` | Thin bundled plugin entry module. |
| `assets/rust-reviewer.svg`, `assets/cargo-release.svg` | Static safe SVG avatars (<= 256 KiB). |
| `experts/reviewer-v1.mjs`, `experts/v1/prompt.md` | Runtime module and prompt for `rust-reviewer` `1.0.0`. |
| `experts/reviewer-v2.mjs`, `experts/v2/prompt.md`, `experts/v2/ffi-auditor.md` | Runtime module, main prompt, and local `ffi-auditor` subagent prompt for `rust-reviewer` `2.0.0`. |
| `experts/release-v1.mjs`, `experts/release/prompt.md` | Runtime module and prompt for `cargo-release` `1.0.0`. |
| `skills/unsafe-checklist.md` | Expert-private skill granted explicitly to `main` and `ffi-auditor` in `2.0.0`. |

## Permissions

- **`agent.expert`** (`high` risk): Required to register Session Experts, private tools (`expert_*`), local subagents, `beforeTurnFinish` checks, `requestConfirmation` cards, and invocation-scoped `ctx.state` (10 MiB combined quota, no credentials).

## Avatar Notes

`assets/rust-reviewer.svg` and `assets/cargo-release.svg` pass both Rust validation and Electron host-load checks (safe relative path, <= 256 KiB, no active SVG content) and render as base64 data URIs with monogram fallback.

## Dev Load & Verification

Loaded automatically as a bundled plugin from `apps/desktop/resources/plugins/pi.expert-rust-auditor`. To exercise locally, run `pnpm test:e2e:session-experts` and `pnpm test:e2e:session-experts:subagents`.
