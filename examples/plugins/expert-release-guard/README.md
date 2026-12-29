# Release Guard (`example.release-guard`)

Independent multi-version Session Expert example plugin designed to run alongside `example.rust-auditor` to validate multi-plugin coexistence, `agent`-only base-mode enforcement, isolated per-session `ctx.state`, and `beforeTurnFinish` `revise` / `blocked` decisions.

## Contributed Experts

- **`release-checklist`**:
  - `1.0.0`: Agent-only (`baseModes.allowed: ["agent"]`), private tool `check_changelog` (v1 schema), delivery check `release-gate`.
  - `1.2.0` (`latest`): Agent-only, private tool `check_changelog` (requires `release`), private skill `skills/release-policy.md`, delivery check `release-gate`.

## File Walkthrough

| File | Purpose |
| --- | --- |
| `manifest.json` | Declares `schemaVersion: 1`, `permissions: ["agent.expert"]`, and `release-checklist` `1.0.0` + `1.2.0`. |
| `main.js` | Thin plugin entry module. |
| `assets/release-checklist.svg` | Static safe SVG avatar (<= 256 KiB). |
| `experts/checklist-v1.mjs`, `experts/v1_0/prompt.md` | Runtime module and prompt for `1.0.0`. |
| `experts/checklist-v1_2.mjs`, `experts/v1_2/prompt.md` | Runtime module and prompt for `1.2.0`. |
| `skills/release-policy.md` | Expert-private skill granted to `main` in `1.2.0`. |

## Permissions

- **`agent.expert`** (`high` risk): Required to contribute Session Experts, private tools, private skills, `beforeTurnFinish` checks, and isolated per-session `ctx.state`.

## Avatar Notes

`assets/release-checklist.svg` is validated for plugin-root confinement, <= 256 KiB size, and zero active/external SVG content. Omitting or breaking the file falls back to the `R` monogram.

## Dev Load & Test

1. Open **Settings → Plugins → Load development plugin** and select `examples/plugins/expert-release-guard`.
2. Accept `agent.expert`.
3. In a local **New Task Draft**, summon **Release Checklist (v1.2.0)** from **`+` → Summon Expert** and confirm the base mode switches to and locks on `Agent` (`PTC` rejected with `EXPERT_BASE_MODE_NOT_ALLOWED`).
4. Disable this plugin while another Expert plugin remains enabled to confirm independent lifecycle isolation and `EXPERT_UNAVAILABLE` blocking on bound sessions.
5. Run automated coverage: `pnpm test:e2e:session-experts:lifecycle`.
