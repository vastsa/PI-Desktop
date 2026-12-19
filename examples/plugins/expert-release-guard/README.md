# Release Guard (Multi-Plugin Session Expert Example)

A second independent plugin designed to run concurrently alongside `expert-rust-auditor`.

- Ships `release-checklist` with coexisting `1.0.0` and `1.2.0` (`latest`).
- Restricts `baseModes` strictly to `["agent"]` (disabling `PTC` for sessions bound to this Expert).
- Demonstrates isolated per-session `ctx.state`, `beforeTurnFinish` `revise` & `blocked` verdicts, and independent plugin disable/re-enable lifecycle without disturbing sibling plugins.
