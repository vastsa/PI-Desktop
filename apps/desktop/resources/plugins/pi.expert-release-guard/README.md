# Release Guard (`pi.expert-release-guard`)

Bundled multi-version Session Expert plugin mirroring `examples/plugins/expert-release-guard` under the `pi.*` bundled plugin namespace. Demonstrates multi-plugin coexistence, `agent`-only base-mode enforcement, isolated per-session `ctx.state`, and `beforeTurnFinish` `revise` / `blocked` decisions.

## Contributed Experts

- **`release-checklist`**:
  - `1.0.0`: Agent-only (`baseModes.allowed: ["agent"]`), private tool `check_changelog` (v1 schema), delivery check `release-gate`.
  - `1.2.0` (`latest`): Agent-only, private tool `check_changelog` (requires `release`), private skill `skills/release-policy.md`, delivery check `release-gate`.

## File Walkthrough

| File | Purpose |
| --- | --- |
| `manifest.json` | Declares `schemaVersion: 1`, `id: "pi.expert-release-guard"`, `permissions: ["agent.expert"]`, and `release-checklist` `1.0.0` + `1.2.0`. |
| `main.js` | Thin bundled plugin entry module. |
| `assets/release-checklist.svg` | Static safe SVG avatar (<= 256 KiB). |
| `experts/checklist-v1.mjs`, `experts/v1_0/prompt.md` | Runtime module and prompt for `1.0.0`. |
| `experts/checklist-v1_2.mjs`, `experts/v1_2/prompt.md` | Runtime module and prompt for `1.2.0`. |
| `skills/release-policy.md` | Expert-private skill granted to `main` in `1.2.0`. |

## Permissions

- **`agent.expert`** (`high` risk): Required to contribute Session Experts, private tools, private skills, `beforeTurnFinish` checks, and isolated per-session `ctx.state`.

## Avatar Notes

`assets/release-checklist.svg` is validated for plugin-root confinement, <= 256 KiB size, and zero active/external SVG content. Falls back cleanly to the `R` monogram when unavailable.

## Dev Load & Verification

Loaded automatically as a bundled plugin from `apps/desktop/resources/plugins/pi.expert-release-guard`. To exercise locally, run `pnpm test:e2e:session-experts:lifecycle` and `pnpm test:e2e:session-experts:composer-ux`.
