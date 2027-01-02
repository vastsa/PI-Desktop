import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { seedRunningSessionApi } from "./helpers/session-running-fixture.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "pi-running-bootstrap-"));
const entry = join(temp, "store.cjs");
await build({
  stdin: {
    contents: `
      export { useAppStore } from "./src/stores/app-store";
      export { api } from "./src/lib/api";
      export { sidebarSessionStatus } from "./src/lib/sidebar-session-status";
      export { PROTOCOL_VERSION } from "@pi-desktop/shared";
    `,
    resolveDir: join(root, "apps/desktop"),
    loader: "ts",
  },
  outfile: entry,
  bundle: true,
  platform: "node",
  format: "cjs",
  jsx: "automatic",
  define: { "import.meta.env.DEV": "false" },
});
after(() => rm(temp, { recursive: true, force: true }));

const require = createRequire(import.meta.url);
function harness(runningSessionIds = ["running"]) {
  delete require.cache[require.resolve(entry)];
  const { useAppStore, api, sidebarSessionStatus, PROTOCOL_VERSION } = require(entry);
  const snapshot = seedRunningSessionApi(api, PROTOCOL_VERSION, runningSessionIds);
  return { useAppStore, api, snapshot, sidebarSessionStatus };
}

test("turn_end keeps the foreground active and only the final agent_end completes the request", async () => {
  const { useAppStore } = harness();
  await useAppStore.getState().bootstrap();
  const sessionId = "running";
  await useAppStore.getState().selectSession(sessionId);
  const emit = (type, turnId, requestPending) => useAppStore.getState().handleAgentEvent({
    sessionId, turnId, requestPending, ts: 1, event: { type, messageIds: [] },
  });
  emit("agent_start", "root");
  emit("turn_end", "root");
  assert.equal(useAppStore.getState().isRunning, true);
  emit("agent_end", "root", true);
  assert.equal(useAppStore.getState().isRunning, true);
  assert.equal(useAppStore.getState().latestTurnResults[sessionId], undefined);
  emit("agent_start", "resume");
  emit("agent_end", "resume", false);
  assert.equal(useAppStore.getState().isRunning, false);
  assert.equal(useAppStore.getState().runningSessions[sessionId], false);
  assert.equal(useAppStore.getState().latestTurnResults[sessionId]?.turnId, "resume");
});

test("compaction never transfers live ownership to the latest unrelated question and preserves compaction marks", async () => {
  const { useAppStore } = harness();
  await useAppStore.getState().bootstrap();
  await useAppStore.getState().selectSession("running");
  const emit = event => useAppStore.getState().handleAgentEvent({ sessionId: "running", ts: 1, event });
  const mark = { id: "cp-active", anchorMessageId: "m-1", summary: "compacted", createdAt: "2026-12-23T00:00:00.000Z" };
  useAppStore.setState({ requestTurnIds: { running: ["first", "resume"] } });
  emit({ type: "compaction_start" });
  assert.deepEqual(useAppStore.getState().requestTurnIds.running, ["first", "resume"]);
  emit({ type: "compaction_end", reason: "manual", ok: true, mark });
  assert.equal(useAppStore.getState().runningSessions.running, true);
  assert.equal(useAppStore.getState().isRunning, true);
  assert.deepEqual(useAppStore.getState().sessionCompactions.running?.map(entry => entry.id), ["cp-active"]);
});

test("a pending terminal releases the parent permission but retains a live delegate's card, and request_idle clears asks and drafts", async () => {
  const { useAppStore } = harness();
  await useAppStore.getState().bootstrap();
  await useAppStore.getState().selectSession("running");
  const sessionId = "running";
  const child = { sessionId, requestId: "child", parentToolCallId: "delegate", toolCallId: "gate" };
  const ask = { sessionId, requestId: "ask-1", toolCallId: "ask-tool", questions: [{ question: "Proceed?", options: ["Yes"] }] };
  const otherAsk = { sessionId: "idle", requestId: "ask-other", toolCallId: "ask-tool-2", questions: [{ question: "Keep?", options: ["Yes"] }] };
  useAppStore.setState({
    pendingPermissions: { running: [{ sessionId, requestId: "parent" }, child] },
    pendingAsks: { running: [ask], idle: [otherAsk] },
    askDrafts: {
      "ask-1": { index: 0, answers: [{ values: ["Yes"], customSelected: false, customText: "", skipped: false }] },
      "ask-other": { index: 0, answers: [{ values: ["Yes"], customSelected: false, customText: "", skipped: false }] },
    },
  });
  useAppStore.getState().handleAgentEvent({ sessionId, turnId: "parent", requestPending: true, ts: 1, event: { type: "agent_end" } });
  assert.deepEqual(useAppStore.getState().pendingPermissions.running, [child]);
  // A running delegate can still emit an asktool_request while waiting after parent agent_end.
  useAppStore.setState(state => ({
    pendingAsks: { ...state.pendingAsks, running: [ask] },
    askDrafts: {
      ...state.askDrafts,
      "ask-1": { index: 0, answers: [{ values: ["Yes"], customSelected: false, customText: "", skipped: false }] },
    },
  }));
  useAppStore.getState().handleAgentEvent({ sessionId, turnId: "parent", ts: 2, event: { type: "request_idle" } });
  assert.equal(useAppStore.getState().runningSessions.running, false);
  assert.equal(useAppStore.getState().isRunning, false);
  assert.equal(useAppStore.getState().pendingPermissions.running, undefined);
  assert.equal(useAppStore.getState().pendingAsks.running, undefined);
  assert.equal(useAppStore.getState().askDrafts["ask-1"], undefined);
  assert.deepEqual(useAppStore.getState().pendingAsks.idle, [otherAsk]);
  assert.ok(useAppStore.getState().askDrafts["ask-other"]);
});

test("waiting survives background selection, turn stop and release without a success result", async () => {
  const { useAppStore, sidebarSessionStatus, api } = harness();
  await useAppStore.getState().bootstrap();
  const emit = (event, requestPending) => useAppStore.getState().handleAgentEvent({
    sessionId: "running", turnId: "source", ts: 1, event, requestPending,
  });
  await useAppStore.getState().selectSession("idle");
  emit({ type: "agent_end", messageIds: [] }, true);
  const waiting = useAppStore.getState();
  assert.equal(waiting.isRunning, false);
  assert.equal(waiting.latestTurnResults.running, undefined);
  assert.equal(sidebarSessionStatus({ running: waiting.runningSessions.running, selected: false, outcome: "completed" }), "running");
  await waiting.selectSession("running");
  assert.equal(useAppStore.getState().isRunning, true);
  api.abort = async () => ({ requestPending: true });
  await useAppStore.getState().abort("turn");
  assert.equal(useAppStore.getState().runningSessions.running, true);
  emit({ type: "request_idle" });
  assert.equal(useAppStore.getState().isRunning, false);
  assert.equal(useAppStore.getState().latestTurnResults.running, undefined);
});

// #1912: a new renderer missed agent_start while the host kept the turn alive.
test("reopening restores running badges and the selected session before another agent event", async () => {
  const h = harness();
  await h.useAppStore.getState().bootstrap();
  const state = h.useAppStore.getState();
  assert.equal(state.healthOk, true, state.error);
  assert.equal(state.runningSessions.running, true);
  assert.notEqual(state.runningSessions.idle, true);
  assert.equal(h.sidebarSessionStatus({
    running: state.runningSessions.running, selected: false, outcome: state.sessionOutcomes.running,
  }), "running");
  await state.selectSession("running");
  assert.equal(h.useAppStore.getState().isRunning, true);
});

test("a completion arriving during bootstrap wins over the earlier running snapshot", async () => {
  const h = harness();
  let release;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  h.api.listSessions = () => new Promise((resolve) => { release = resolve; markStarted(); });
  const pending = h.useAppStore.getState().bootstrap();
  await started;
  const first = release;
  h.api.listSessions = async () => h.snapshot;
  h.useAppStore.getState().handleAgentEvent({
    sessionId: "running", ts: 1, event: { type: "agent_end" },
  });
  first(h.snapshot);
  await pending;
  assert.equal(h.useAppStore.getState().runningSessions.running, false);
});

test("a new live run is retained when the bootstrap snapshot did not contain it", async () => {
  const h = harness([]);
  let release;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  h.api.listSessions = () => new Promise((resolve) => { release = resolve; markStarted(); });
  const pending = h.useAppStore.getState().bootstrap();
  await started;
  h.useAppStore.getState().handleAgentEvent({
    sessionId: "running", ts: 1, event: { type: "agent_start" },
  });
  release(h.snapshot);
  await pending;
  assert.equal(h.useAppStore.getState().runningSessions.running, true);
});

test("a conversation opened while startup is finishing stays open", async () => {
  const { useAppStore } = harness();
  let finishViews;
  const viewsRequested = new Promise((resolve) => {
    useAppStore.setState({
      refreshPluginViews: () => new Promise((done) => { finishViews = done; resolve(); }),
    });
  });
  const pending = useAppStore.getState().bootstrap();
  await viewsRequested;
  assert.equal(useAppStore.getState().ready, true, "the sidebar is already usable");
  await useAppStore.getState().selectSession("idle");
  finishViews();
  await pending;
  assert.equal(useAppStore.getState().activeSessionId, "idle");
});

test("startup without a user choice opens the empty home", async () => {
  const { useAppStore } = harness();
  await useAppStore.getState().bootstrap();
  assert.equal(useAppStore.getState().activeSessionId, undefined);
  assert.equal(useAppStore.getState().page, "chat");
});

test("a session list without a running snapshot remains compatible", async () => {
  const h = harness(null);
  h.useAppStore.setState({ runningSessions: {} });
  await h.useAppStore.getState().bootstrap();
  assert.equal(h.useAppStore.getState().healthOk, true);
  assert.deepEqual(h.useAppStore.getState().runningSessions, {});
});

test("a long provider client restriction reaches the transcript with metadata, not a duplicate banner", async () => {
  const { classifyAgentError } = await import("../../../packages/agent-runtime/dist/agent-errors.js");
  const { isProviderClientRestriction } = await import("@pi-desktop/shared");
  const { useAppStore } = harness();
  await useAppStore.getState().bootstrap();
  await useAppStore.getState().selectSession("running");
  const raw = "Meta API error (403): " + JSON.stringify({
    message: "synthetic detail " + "x".repeat(750),
    code: "client_attestation_denied",
  });
  const failure = classifyAgentError(raw);
  const wire = JSON.parse(JSON.stringify(failure));
  useAppStore.setState({ error: "old setup error", errorCode: "PROVIDER_UNAUTHORIZED", errorRetriable: false });
  useAppStore.getState().handleAgentEvent({
    sessionId: "running", turnId: "active-turn", requestPending: false, ts: 1,
    event: { type: "error", error: wire },
  });
  const state = useAppStore.getState();
  const row = state.messages.at(-1);
  assert.equal(state.error, null);
  assert.equal(state.errorCode, null);
  assert.equal(state.errorRetriable, null);
  assert.deepEqual(row.error, wire);
  assert.equal(row.error.message.length, 601);
  assert.equal(row.error.retriable, false);
  assert.equal(row.error.code, "PROVIDER_UNAUTHORIZED");
  assert.equal(isProviderClientRestriction(row.error.code, row.error.message, row.error.details), true);
});
