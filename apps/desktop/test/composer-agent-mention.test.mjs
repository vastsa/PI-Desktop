import { builtinModeRuns } from "./helpers/builtin-mode-runs.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { IPC, serializeInlineComposerFileReferences } = await import("@pi-desktop/shared");

/** Drive the real prompt channel; only host, sidecar and launch are stubbed. */
function promptFixture({ reference, mode = "agent", projectPath = null, skills = [], templates = [], scheduledRunsBySession } = {}) {
  const handlers = new Map();
  const calls = [];
  const sidecarCalls = [];
  const host = { async call(method, params) {
    calls.push({ method, params });
    if (method === "settings.get") return {};
    if (method === "project.groups.list") return { groups: ["/current", "/other"].map(path => ({ roots: [{ path }] })) };
    if (reference && params?.id === reference.id && ["session.getMetadata", "session.get"].includes(method)) return { session: reference };
    if (method === "session.get") return { session: { id: "s", mode, projectPath, messages: [] } };
    if (method === "session.beginTurn") return { turnId: "turn-1" };
    if (method === "session.appendMessage") return {};
    assert.fail(`unexpected RPC ${method}`);
  } };
  registerAgentIpc({
    modeRuns: mode === "goal" ? {
      ...builtinModeRuns,
      // This fixture isolates mention expansion; staged admission has its own suite.
      definitionForPrompt: async () => undefined,
      prepareTurn: async () => undefined,
    } : builtinModeRuns,
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => ({ setProjectInstructionRoot() {}, async call(method, params) {
      sidecarCalls.push({ method, params });
      return { accepted: true, turnId: "turn-1" };
    } }),
    getAgentHostBridge: () => null,
    isTurnDispatchable: () => true,
    logger: { app() {} }, agentExtensions: {}, cancelSessionTools() {},
    persistenceOutbox: {}, dataDir: "/unused-for-no-attachments",
    activeTurns: new Map(), activeTurnUsages: new Map(), approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    recordTurnStart() {},
    resolveAgentRuntimeLaunch: async () => ({
      projectPath, providerId: "provider", modelId: "model",
      sidecarParams: {
        sessionId: "s", mode,
        subagents: [{ name: "explorer" }, { name: "code-reviewer" }],
        provider: { modelConfig: { input: ["text"] } },
      },
    }),
    acquireSessionOperation: async () => () => {},
    finishTurn: async () => { assert.fail("no turn failure expected"); },
    emitAgentEvent() {}, setNotificationViewingSessionId() {},
    optionalWorkspaceRoot: async () => projectPath,
    composerCommandService: { buildComposerCommands: async () => skills },
    loadComposerTemplatesCached: async () => templates,
    ...(scheduledRunsBySession ? { scheduledRunsBySession } : {}),
  });
  return {
    async prompt(content, extra = {}) {
      await handlers.get(IPC.invoke.agentPrompt)({ sessionId: "s", content, ...extra });
      return calls.find((call) => call.method === "session.appendMessage").params.message;
    },
    async steerRequest(request) {
      await handlers.get(IPC.invoke.agentSteer)(request);
    },
    async promptRequest(request) {
      await handlers.get(IPC.invoke.agentPrompt)(request);
    },
    sidecarCalls,
  };
}

test("only a local Composer submission can quote another project's session in a prompt or steer", async () => {
  const { markComposerReferences } = await import("../electron/main/session-references.ts");
  const id = "acf45b8e-c537-45f5-a447-456613651fde";
  const reference = { projectPath: "/other", id, title: "Notes", messages: [{ content: "unique source marker" }] };
  for (const steer of [false, true]) {
    for (const submitted of [false, true]) {
      const fixture = promptFixture({ projectPath: "/current", reference });
      const request = { sessionId: "s", expectedTurnId: "turn-1", content: "Read pi-desktop://session/" + id, composerInputTargets: [id] };
      if (submitted) markComposerReferences(request);
      if (steer) await fixture.steerRequest(request);
      else await fixture.promptRequest(request);
      const { params } = fixture.sidecarCalls.find(c => c.method === (steer ? "agent.steer" : "agent.prompt"));
      assert.equal(params.attachments.some(a => a.kind === "session" && a.path === id && a.text.includes("unique source marker")), submitted);
      if (steer) assert.equal(Boolean(params.message.attachments?.some(a => a.ref === id)), submitted);
    }
  }
});

test("a scheduled prompt binds only its claimed run at turn admission", async () => {
  const { claimScheduledRun, peekScheduledRun } = await import("../electron/main/runtime/scheduled-runner.ts");
  const { markAutomationRequest } = await import("../electron/main/runtime/user-message-provenance.ts");
  const scheduledRunsBySession = new Map();
  claimScheduledRun(scheduledRunsBySession, "s", "run-1");
  const fixture = promptFixture({ scheduledRunsBySession });
  await fixture.promptRequest({ sessionId: "s", content: "Inspect", scheduledRunId: "run-1" });
  assert.equal(peekScheduledRun(scheduledRunsBySession, "s", "turn-1"), undefined,
    "a renderer-like request cannot bind a scheduled claim");
  const trusted = { sessionId: "s", content: "Inspect", scheduledRunId: "run-1" };
  markAutomationRequest(trusted);
  await fixture.promptRequest(trusted);
  assert.deepEqual([...scheduledRunsBySession.get("s")], [["turn-1", "run-1"]]);
  const forged = { sessionId: "s", content: "Inspect", scheduledRunId: "unclaimed" };
  markAutomationRequest(forged);
  await fixture.promptRequest(forged);
  assert.deepEqual([...scheduledRunsBySession.get("s")], [["turn-1", "run-1"]]);
});

test("a legacy scheduled.run claim binds only when it is unambiguous", async () => {
  const { claimLegacyScheduledRun, peekScheduledRun, releaseScheduledRun, soleLegacyRunIdForSession } = await import("../electron/main/runtime/scheduled-runner.ts");
  const scheduledRunsBySession = new Map();
  claimLegacyScheduledRun(scheduledRunsBySession, "s", "run-legacy");
  claimLegacyScheduledRun(scheduledRunsBySession, "s", "run-second");
  assert.equal(soleLegacyRunIdForSession(scheduledRunsBySession, "s"), undefined);
  const fixture = promptFixture({ scheduledRunsBySession });
  await fixture.promptRequest({ sessionId: "s", content: "Inspect" });
  assert.equal(peekScheduledRun(scheduledRunsBySession, "s", "turn-1"), undefined,
    "ambiguous claims stay unbound instead of settling the wrong run");
  releaseScheduledRun(scheduledRunsBySession, "s", "", "run-second");
  assert.equal(soleLegacyRunIdForSession(scheduledRunsBySession, "s"), "run-legacy");
  await fixture.prompt("Inspect");
  assert.equal(peekScheduledRun(scheduledRunsBySession, "s", "turn-1"), "run-legacy");
});

test("an accepted agent chip mid-sentence becomes an explicit Task instruction", async () => {
  // The composer serializes the chip; the leading space is what lets the
  // send-time resolver see `@explorer` after "look".
  const content = serializeInlineComposerFileReferences("look\ue020where the retry policy lives", [
    { path: "explorer", kind: "agent", token: "\ue020" },
  ]);
  for (const mode of ["agent", "ptc"]) {
    const fixture = promptFixture({ mode });
    const row = await fixture.prompt(content);
    assert.equal(row.command, "look @explorer where the retry policy lives");
    assert.deepEqual(row.agentMentions, [{ start: 5, end: 14, name: "explorer" }]);
    assert.match(row.content, /^The user explicitly delegated.*`Task`.*"explorer"/);
    assert.match(row.content, /look @explorer where the retry policy lives$/);
    assert.equal(fixture.sidecarCalls.at(-1).params.content, row.content);
  }
});

test("Plan mode, unknown names and e-mail-like text stay literal", async () => {
  for (const [mode, content] of [
    ["plan", "@explorer find it"],
    ["goal", "@explorer find it"],
    ["agent", "@nobody find it"],
    ["agent", "mail me at user@explorer"],
  ]) {
    const row = await promptFixture({ mode }).prompt(content);
    assert.equal(row.content, content, `${mode}: ${content}`);
    assert.equal(row.command, undefined);
    assert.equal(row.agentMentions, undefined);
  }
});

test("a workspace file of the same name wins over the agent", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-mention-"));
  try {
    await writeFile(join(root, "explorer"), "a real file");
    for (const mode of ["agent", "ptc"]) {
      const row = await promptFixture({ mode, projectPath: root }).prompt("@explorer @code-reviewer check");
      assert.deepEqual(row.agentMentions, [{ start: 10, end: 24, name: "code-reviewer" }]);
      assert.doesNotMatch(row.content.split("\n\n")[0], /"explorer"/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Skill and agent mentions combine; a leading template keeps its expansion", async () => {
  const skills = [{ name: "skill:review", kind: "skill", skillId: "review" }];
  const row = await promptFixture({ skills }).prompt("/skill:review @code-reviewer check this");
  assert.deepEqual(row.skillMentions, [{ start: 0, end: 13, id: "review" }]);
  assert.deepEqual(row.agentMentions, [{ start: 14, end: 28, name: "code-reviewer" }]);
  const [skill, agent, body] = row.content.split("\n\n");
  assert.match(skill, /`Skill`.*"review"/);
  assert.match(agent, /`Task`.*"code-reviewer"/);
  assert.equal(body, "@code-reviewer check this");

  const templated = await promptFixture({
    skills: [{ name: "fix", kind: "template" }],
    templates: [{ name: "fix", body: "Fix: $ARGUMENTS", description: "" }],
  }).prompt("/fix @explorer it");
  assert.equal(templated.agentMentions, undefined);
  assert.doesNotMatch(templated.content, /`Task`/);
});
