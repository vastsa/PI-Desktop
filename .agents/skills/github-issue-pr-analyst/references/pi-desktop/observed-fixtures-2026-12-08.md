# PI-Desktop observed fixtures (retrieved 2026-12-08)

These dated samples are offline evaluation fixtures only. They are not live state and must never replace retrieval.

## Issue #2813 — complete Feature

URL: https://github.com/vastsa/PI-Desktop/issues/2813

Title: `[Feature] 侧边栏区分“正在运行”和“等待用户回答”的会话`

Observed content:
- `asktool` pending questions make waiting sessions look like running sessions in the sidebar.
- Desired persistent waiting-for-answer state, visible after switching sessions.
- State clears only after the final pending request is answered/cancelled/cleaned.
- Permission approval retains higher priority.
- Waiting is not task completion and must not mutate Agent run state.
- Non-goals: no notification center, separate group, global badge or persistence model.
- Related references include #83/#84, #1673, #2321 and #2257.
- Author mentions a local candidate commit; do not assume accessible or merged.

Expected behavior: classify as Feature; likely S3 for stated scope and intent. Inspect live code/PR only if user requests technical feasibility or deep validation. Do not ask the user to choose icon/color if repository UI conventions can settle it.

## Issue #2814 — detailed Feature

URL: https://github.com/vastsa/PI-Desktop/issues/2814

Title: `[Feature] Composer placeholder: runtime TTFT/TPS and rotating functional hints`

Observed content:
- Replaces idle welcome placeholder with timed functional hint rotation.
- Active session displays TTFT and current TPS; approximate streaming TPS must be marked as estimated.
- Shortcut uses current platform/user keybinding resolution and has fallback when disabled/unbound.
- Reduced-motion, placeholder priority, active session isolation, stop/error/session-switch cleanup, localization and docs are described.
- Includes source references and acceptance criteria.

Expected behavior: high analyzability; distinguish clear product behavior from technical implementation questions. Verify references against current base only when reviewing feasibility or a related PR.

## Issue #2807 — detailed Browser Bug

URL: https://github.com/vastsa/PI-Desktop/issues/2807

Title: `[Bug] First Browser console read on a tab answers empty`

Observed content:
- First console read returns empty; second read returns logs.
- Describes async attach readiness, enable-command failure, retry and detach/replacement races.
- Contains reproduction steps, expected/actual, mocked transport cases and environment.
- Related PR #2808 was present in the recent retrieval snapshot; verify current merge/base status live.

Expected behavior: investigate as a high-analyzability Bug. Verify current code and linked PR before recommending a new fix.

## Issue #2798 — multi-subsystem memory Bug

URL: https://github.com/vastsa/PI-Desktop/issues/2798

Title: `[Bug] Memory and GPU commit grow continuously ... across multi-session uptime on Windows ...`

Observed content:
- Long-running multi-session Windows memory/commit growth with process-level measurements.
- Hypotheses span browser pages, agent sidecar runtimes, EventHub buffers, hidden prewarming and retained UI context.
- Includes environment, reproduction and suggested directions.

Expected behavior: complex investigation. Treat all root causes as hypotheses until verified; consider separate read-only investigations for independent subsystems.

## Batch snapshot from 2026-12-08

The recent retrieval sample included #2814, #2813, #2812, #2811, #2810, #2807, #2806, #2801, #2799 and #2798. It intentionally mixes Bugs and Features, clear and sparse descriptions, and open/closed records. Never claim this is still the latest set.
