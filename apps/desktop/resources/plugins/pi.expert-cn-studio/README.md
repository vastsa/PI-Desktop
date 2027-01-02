# Chinese Expert Studio (`pi.expert-cn-studio`)

Both Experts support `agent` and `ptc` (preferring `agent`). Switching between English and Simplified Chinese changes the names and descriptions, not the Chinese prompts.

## Contributed Experts

- **Security Auditor / 安全审计专家** (`cn-sec-auditor`, `1.0.0`): Grants `sec_quick_check` to `main` and uses the packaged SVG avatar.
- **Code Assistant / 代码助手** (`cn-code-helper`, `1.0.0`): Uses the first character of the localized name (`C` or `代`) as its avatar.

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

Loaded automatically as a bundled plugin from `apps/desktop/resources/plugins/pi.expert-cn-studio`. Verify locale-specific labels, hover-card descriptions, the SVG avatar, and monogram fallback with the relevant Session Expert UI tests.
