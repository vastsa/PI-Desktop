# Chinese Expert Studio (`pi.expert-cn-studio`)

Bundled Session Expert plugin providing two Chinese-labeled Experts used to verify CJK toolbar chip truncation, avatar image vs monogram fallback, small-window collapse behavior, and dual `agent` / `ptc` execution.

## Contributed Experts

- **`cn-sec-auditor` (6 CJK characters: `安全审计专家`)**:
  - `1.0.0` (`latest`): Supports `agent` and `ptc` (prefers `agent`), declares private tool `sec_quick_check` (granted to `main`) and packaged SVG avatar `assets/cn-sec-auditor.svg`.
  - Demonstrates the **5-character toolbar chip truncation** (`安全审计专…`) with the full name revealed in the portaled `<ExpertHoverCard />`, and **avatar-only collapse** at composer widths `<= 560px`.
- **`cn-code-helper` (4 CJK characters: `代码助手`)**:
  - `1.0.0` (`latest`): Supports `agent` and `ptc` (prefers `agent`), no `avatar` field.
  - Demonstrates an **untruncated 4-character chip** and the **monogram fallback** avatar (`代`).

## File Walkthrough

| File | Purpose |
| --- | --- |
| `manifest.json` | Declares `schemaVersion: 1`, `id: "pi.expert-cn-studio"`, `permissions: ["agent.expert"]`, and both Experts. |
| `main.js` | Thin bundled plugin entry module. |
| `assets/cn-sec-auditor.svg` | Static safe SVG avatar for `cn-sec-auditor` (<= 256 KiB). |
| `experts/cn-sec-auditor.mjs` | Entry module implementing `sec_quick_check` with per-session `ctx.state`. |
| `experts/cn-code-helper.mjs` | Minimal entry module for `cn-code-helper`. |

## Permissions

- **`agent.expert`** (`high` risk): Required to register Session Experts, private tools (`expert_*`), and invocation-scoped `ctx.state`.

## Avatar Notes

`cn-sec-auditor` renders its validated SVG avatar as a base64 `data:image/svg+xml;base64,...` URI. `cn-code-helper` intentionally omits `avatar` to verify `<ExpertAvatar />` monogram fallback rendering.

## Dev Load & Verification

Loaded automatically as a bundled plugin from `apps/desktop/resources/plugins/pi.expert-cn-studio`. Exercise the 5-char truncation, hover card, monogram fallback, and `<= 560px` collapse behavior with `pnpm test:e2e:session-experts:composer-ux`.
