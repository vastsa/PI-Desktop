# Rust Auditor Suite (Multi-Version Session Expert Example)

Demonstrates a single plugin providing multiple Session Experts and both upgrade patterns:

- **`rust-reviewer` (Breaking-upgrade coexistence)**: ships `1.0.0` (legacy Agent-only) and `2.0.0` (`latest`, PTC-ready with local `ffi-auditor` subagent, role-scoped private tools/skills, `beforeTurnFinish` checks on `delivery` & `planDraft`, and declarative `requestConfirmation`). New tasks can only select `2.0.0`; historical sessions bound to `1.0.0` continue running `1.0.0`.
- **`cargo-release` (Smooth auto-upgrade)**: ships `1.0.0` alone. Dropping `1.0.0` in favor of `2.0.0` in a newer release upgrades historical sessions smoothly on their next turn without requiring a backup package pool.
