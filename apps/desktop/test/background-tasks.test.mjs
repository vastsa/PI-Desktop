import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

/*
 * Background tasks: the Bash tool gains runInBackground, the registry lives in
 * host-core, and the renderer surfaces the running tasks above the composer.
 * These are contract tests over the sources: each layer must name the same
 * wire fields, and the bar must only reflect registry state (never own the
 * process lifecycle).
 */

const runtime = await readFile(
  new URL("../../../packages/agent-runtime/src/runtime.ts", import.meta.url),
  "utf8",
);
const toolSources = await readFile(
  new URL("../../../crates/host-core/src/tools/mod.rs", import.meta.url),
  "utf8",
);
const bashLaunch = await readFile(
  new URL("../../../crates/host-core/src/tools/bash_launch.rs", import.meta.url),
  "utf8",
);
const rpcSources = await readFile(
  new URL("../../../crates/host-core/src/rpc/mod.rs", import.meta.url),
  "utf8",
);
const projectRemoveRpcSources = await readFile(
  new URL("../../../crates/host-core/src/rpc/project_remove_rpc.rs", import.meta.url),
  "utf8",
);
const backgroundTasks = await readFile(
  new URL("../../../crates/host-core/src/background_tasks.rs", import.meta.url),
  "utf8",
);
const bar = await readFile(
  new URL("../src/components/TaskDock.tsx", import.meta.url),
  "utf8",
);
const controller = await readFile(
  new URL("../src/features/chat/background-tasks/useBackgroundTasks.ts", import.meta.url),
  "utf8",
);
const liveSubagents = await readFile(
  new URL("../src/features/chat/subagents/live-subagents-store.ts", import.meta.url),
  "utf8",
);
const api = await readFile(new URL("../src/lib/api.ts", import.meta.url), "utf8");
const composer = await readFile(
  new URL("../src/components/Composer.tsx", import.meta.url),
  "utf8",
);
const styles = await readFile(
  new URL("../src/styles/composer.css", import.meta.url),
  "utf8",
);
const i18nEn = await readFile(
  new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url),
  "utf8",
);

test("the Bash schema advertises runInBackground and the tool description explains when to use it", () => {
  assert.match(runtime, /runInBackground: Type\.Optional\(\s*Type\.Boolean/);
  assert.match(runtime, /runInBackground: true for long-lived/);
});

test("the runtime forwards runInBackground on a Bash tools.execute call", () => {
  assert.match(
    runtime,
    /params\.runInBackground === true\s*\?\s*\{\s*runInBackground: true\s*\}/,
  );
});

test("host-core accepts optional Bash background and initial-wait flags", () => {
  const params = toolSources.match(/pub struct ToolsExecuteParams \{([\s\S]*?)^\}/m)?.[1];
  assert.ok(params, "ToolsExecuteParams must define the Host wire fields");
  assert.match(params, /#\[serde\(default\)\]\s+pub run_in_background: bool,/);
  assert.match(params, /#\[serde\(default\)\]\s+pub yield_after_initial_wait: bool,/);
  assert.match(toolSources, /use bash_launch::tool_bash;/);
  assert.match(
    bashLaunch,
    /if options\.run_in_background \{[\s\S]*?spawn_background_task_with_continuation/,
  );
});

test("a background Bash call returns a backgroundTaskId and never a blocking stdout payload", () => {
  assert.match(bashLaunch, /"backgroundTaskId": started/);
});

test("turn cancellation and timeout cannot reach a background task: it never registers a bash cancellation", () => {
  assert.match(
    rpcSources.replace(/\r/g, ""),
    /let cancellation_receiver = if matches!\(p\.tool_name\.as_str\(\), "Bash" \| "GenerateImages"\)[\s\S]*?if remote_workspace\.is_none\(\) && p\.tool_name == "Bash" && p\.run_in_background \{\s*None/,
  );
  assert.match(rpcSources.replace(/\r/g, ""), /"Bash" \| "GenerateImages"/);
});

test("the registry keeps output bounded and stops everything on shutdown", () => {
  assert.match(backgroundTasks, /RING_MAX_BYTES: usize = 256 \* 1024/);
  assert.match(backgroundTasks, /stop_all_running_sync/);
  // The user-visible limit is per session; a process-wide ceiling stays only as
  // a host safety net and must be reported separately.
  assert.match(backgroundTasks, /MAX_RUNNING_TASKS_PER_SESSION: usize = 10/);
  assert.match(backgroundTasks, /MAX_RUNNING_TASKS_TOTAL/);
  assert.doesNotMatch(backgroundTasks, /MAX_RUNNING_TASKS: usize = 32/);
});

test("the renderer container lists tasks, offers output and stop, and mounts above the composer input", () => {
  assert.match(controller, /api\.backgroundTasksList\(\)/);
  assert.match(controller, /api\.backgroundTasksStop\(id\)/);
  // The shared container is the only composer surface for tasks now.
  assert.match(composer, /import \{ TaskDock \} from "\.\/TaskDock";/);
  assert.match(composer, /<TaskDock sessionId=\{activeSessionId\} \/>/);
  assert.doesNotMatch(composer, /BackgroundTasksBar/);
  // It renders before the composer shell (above the input, not inside it).
  const dockIndex = composer.indexOf("<TaskDock sessionId={activeSessionId} />");
  const shellIndex = composer.indexOf('className={`composer-shell');
  assert.ok(dockIndex > 0 && shellIndex > dockIndex, "container must precede the composer shell");
  // The todo side is gated exactly as the todo dock was.
  assert.match(composer, /activeSessionId && localToolsAllowed \? <TaskDock/);
});

test("the api layer names the wire channels for list, output, stop, and the change event", () => {
  assert.match(api, /IPC\.invoke\.backgroundTasksList/);
  assert.match(api, /IPC\.invoke\.backgroundTasksOutput/);
  assert.match(api, /IPC\.invoke\.backgroundTasksStop/);
  assert.match(api, /IPC\.event\.backgroundTasksChanged/);
});

test("the host notification fan-out exists in the electron main host wiring", async () => {
  const host = await readFile(
    new URL("../electron/main/runtime/host.ts", import.meta.url),
    "utf8",
  );
  assert.match(host, /method === "backgroundTasks\.changed"/);
  assert.match(host, /sendToRenderer\(IPC\.event\.backgroundTasksChanged/);
});

test("the container styles exist and mark a running task with a pulse", () => {
  assert.match(styles, /\.dock \{/);
  assert.match(
    styles,
    /\.task-row\[data-state="running"\] \.task-state \{[^}]*animation:/,
  );
  // Legibility: the command is the high-contrast element and every size comes
  // from the token scale instead of a raw literal.
  assert.match(styles, /\.task-command \{[^}]*color: var\(--ds-text-primary\)/);
  // The tabs sit in the header row: the container must expose the tablist, the
  // badge, and a separate disclosure control.
  assert.match(styles, /\.dock-tablist \{/);
  assert.match(styles, /\.dock-tab-badge \{/);
  assert.match(styles, /\.dock-toggle\.btn \{/);
});

test("the running/stopped/failed/exited labels are translated", () => {
  assert.match(i18nEn, /backgroundTasks: \{[^}]*running: "Running"/);
});

test("the container shows only live work: a finished row leaves as soon as it ends", async () => {
  const visibility = await readFile(
    new URL("../src/features/chat/background-tasks/bar-visibility.ts", import.meta.url),
    "utf8",
  );
  // Live means running, or a continuation decision still pending; the row
  // being read is the only ended row that stays (#2632).
  assert.match(visibility, /task\.state === "running"/);
  assert.match(visibility, /task\.continuation === "pending"/);
  assert.match(visibility, /task\.id === pinnedId/);
  assert.match(controller, /selectVisibleTasks\(sessionTasks, expandedId\)/);
  // The pin on a row being read ends when its preview leaves the screen —
  // collapse, or a switch to a Todo panel that is actually visible — unless
  // the task still runs, whose preview survives the switch and picks up the
  // same read on return (#2634). The panel that resolves decides, not the
  // remembered choice: a remembered Todo whose side emptied has already
  // fallen back to Tasks.
  assert.match(controller, /const reading = isReading\(dock, sides, expandedId\)/);
  assert.match(controller, /if \(expandedId === null \|\| reading\) return;/);
  assert.match(controller, /if \(pinnedTask\?\.state !== "running"\) setExpandedId\(null\)/);
  // The effect re-runs on every session task snapshot: that is what closes
  // the pin when a running task ends while its panel is hidden.
  assert.match(controller, /\}, \[reading, expandedId, sessionTasks\]\)/);
  // A session switch closes the preview too.
  assert.match(controller, /useEffect\(\(\) => \{\n    setExpandedId\(null\);\n  \}, \[sessionId\]\)/);
  // Removal is refused for a live task in the state layer, not just by hiding
  // the control.
  assert.match(controller, /if \(!task \|\| task\.state === "running"\)/);
  // A finished row offers removal instead of stopping.
  assert.match(bar, /\{t\("backgroundTasks\.dismiss"\)\}/);
  assert.match(bar, /onClick=\{\(\) => onRemove\(task\.id\)\}/);
});

test("the container filters to the active session and badges its running work", () => {
  assert.match(controller, /task\.sessionId === sessionId/);
  // The wire contract stays session-agnostic.
  assert.match(controller, /api\.backgroundTasksList\(\)/);
  // The badge is the running-row count, derived from the rows — never view
  // state a tab click can clear (#2632).
  assert.match(controller, /const badge = sides\.runningTasks/);
  // Both sides and the panel rule come from dock-state, so the render rule,
  // the badge rule, and the preview rule share one tab decision.
  assert.match(controller, /import \{[\s\S]*?sidesFor,[\s\S]*?visibleDockTab,[\s\S]*?\} from "\.\/dock-state"/);
  // A row being read keeps the tasks panel on screen: the auto tab rule does
  // not switch to Todo underneath an open preview (#2634).
  assert.match(controller, /visibleDockTab\(dock, sides, reading\)/);
});

test("deleting a session signals its tasks from the shared cleanup path only", () => {
  // D6: every deletion path converges on `drop_session_side_data`, so that is
  // the one place a stop is issued. There is no archive RPC: archiving is a
  // renderer flag, which is what keeps it from killing live processes.
  const cleanup = rpcSources.match(
    /fn drop_session_side_data\(st: &mut AppState, id: &str\) \{([\s\S]*?)\n\}/,
  );
  assert.ok(cleanup, "the shared per-session cleanup must exist");
  assert.match(cleanup[1], /st\.background_tasks\.stop_session_running\(id\);/);
  assert.equal(rpcSources.match(/st\.background_tasks\.stop_session_running\(id\);/g)?.length, 1,
    "only the shared deletion cleanup signals background tasks");
  // Deleting is the only caller of that cleanup, and no archive method exists.
  // Project removal lives in its own RPC module, so count both sources.
  assert.equal(
    (rpcSources + projectRemoveRpcSources).match(/drop_session_side_data\(&mut st, id\);/g)?.length,
    2,
    "both deletion paths reach the shared cleanup",
  );
  assert.doesNotMatch(rpcSources, /"session\.archive"/);
});

test("TaskDock stops subagents through the shared coordinator and uses labeled regions without tabs", () => {
  assert.match(bar, /import \{ requestSubagentStop, useStops \} from "\.\.\/lib\/subagent-stops"/);
  assert.doesNotMatch(bar, /api\.stopSubagents/);
  assert.match(bar, /onStop=\{\(id\) => void requestSubagentStop\(sessionId, \[id\]\)\}/);
  assert.match(bar, /const stoppingSubagentIds = useMemo/);
  assert.match(bar, /tabbed=\{showTabs\}/);
  assert.match(bar, /role=\{tabbed \? "tabpanel" : "region"\}/);
});

test("background output polling is serialized with request sequencing and recovers stale errors", () => {
  assert.match(controller, /let inFlight = false;[\s\S]*?if \(inFlight\) \{\s*queued = true;/);
  assert.match(controller, /const seq = \+\+requestSeq;/);
  assert.match(controller, /seq < appliedSeq \|\| seq !== requestSeq/);
  assert.match(controller, /current\.collapsed === collapsed \? current : \{\s*\.\.\.current, collapsed \}/);
  assert.match(controller, /current === "load" \? null : current/);
  assert.match(controller, /current === "stop" \|\| current === "remove" \? null : current/);
  assert.match(controller, /current === "remove" \? null : current/);
});

test("a stop or remove failure clears when switching to another session", () => {
  assert.match(
    controller,
    /useEffect\(\(\) => \{\s*setError\(\(current\) => \(current === "stop" \|\| current === "remove" \? null : current\)\);\s*\}, \[sessionId\]\);/,
  );
});

test("passive live subagent surfaces load the initial snapshot once and ignore stale loads", () => {
  assert.match(liveSubagents, /export function syncLiveBackgroundTasks\(\): void \{/);
  assert.match(liveSubagents, /function scheduleLoadRetry\(sessionId: string\): void \{/);
  assert.match(liveSubagents, /function scheduleBackgroundRetry\(\): void \{/);
  assert.match(liveSubagents, /const LOAD_RETRY_LIMIT = 5;/);
  assert.match(liveSubagents, /export function loadLiveSubagents\(sessionId: string, options: \{ force\?: boolean \} = \{\}\): void/);
  assert.match(liveSubagents, /if \(!options\.force && loadedSessions\.has\(sessionId\)\) return;/);
  assert.match(liveSubagents, /if \(loadsInFlight\.has\(sessionId\)\) return;/);
  assert.match(liveSubagents, /if \(\(sessionEpochs\.get\(sessionId\) \?\? 0\) !== epoch\) return;/);
  assert.match(
    liveSubagents,
    /export function useLiveSubagentsBootstrap\(sessionId:[\s\S]*?ensureLiveSubagentsSubscribed\(\);[\s\S]*?syncLiveBackgroundTasks\(\);[\s\S]*?loadLiveSubagents\(sessionId\);/,
  );
  assert.match(liveSubagents, /export function useLiveSubagentsPassive\(sessionId:[\s\S]*?ensureLiveSubagentsSubscribed\(\);/);
});
