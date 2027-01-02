import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const { createModeRunCoordinator, modeContinuationOrigin, modeContinuationRequest, MODE_CONTINUATION_CONTENT } =
  await import("../electron/main/runtime/mode-runs.ts");
const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
const { registerModesIpc } = await import("../electron/main/ipc/modes-ipc.ts");
const { IPC } = await import("@pi-desktop/shared");
const { parseModeTurnNotice, parseModeLaunchParams } = await import("../../../packages/agent-runtime/src/modes/mode-params.ts");
const { toSidecarModeDefinition } = await import("../electron/main/runtime/mode-sidecar-definition.ts");

const staged = {
  version: 1,
  id: "feature",
  label: "Feature",
  description: "",
  permission: "agent",
  prompt: "",
  source: "user",
  artifacts: [],
  budget: { maxTurns: 20, maxTokens: null },
  returnTo: "agent",
  stages: [{ id: "build", prompt: "", permission: "agent", loop: true, onEnter: [], onCompaction: [], exit: [] }],
};

function run(overrides = {}) {
  return {
    id: "run1",
    sessionId: "s1",
    modeId: "feature",
    snapshotHash: "h",
    input: "build it",
    stageId: "build",
    state: "running",
    revision: 3,
    roundsCompleted: 0,
    tokensUsed: 0,
    maxTurns: 20,
    maxTokens: null,
    artifactPaths: {},
    createdAt: "t",
    updatedAt: "t",
    ...overrides,
  };
}

function fixture({ open = null, goal = null, claim, settle = { run: null, continue: false }, pendingReturn = null, catalogModes = null, featureReturnTo = "agent", reviewDefinition, ptcSnapshot } = {}) {
  const calls = [];
  const continuations = [];
  const aborts = [];
  const notices = [];
  let currentGoal = goal;
  const host = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === "modes.get") return { run: open, ...(params.includePtcSnapshot && ptcSnapshot ? { ptcSnapshot } : {}) };
      if (method === "goals.get") return { goal: currentGoal };
      if (method === "goals.setStatus") {
        currentGoal = currentGoal ? { ...currentGoal, status: params.status, revision: (currentGoal.revision ?? 1) + 1 } : null;
        return { goal: currentGoal, continue: false };
      }

      if (method === "modes.start" || method === "modes.claimTurn") {
        const answer = claim ?? { claimed: true, run: run({ activeTurnId: params.turnId }), enteredStage: method === "modes.start", definition: { ...staged, returnTo: featureReturnTo } };
        return answer.run?.modeId === "goal" ? { ...answer, goalAcceptance: "Tests pass", goalAcceptanceRevision: 2 } : answer;
      }
      if (method === "modes.startGoal") return { claimed: true, run: run({ modeId: "goal", activeTurnId: params.turnId }), enteredStage: true, definition: params.modeSnapshot };
      if (method === "modes.resetGoalInput") return { ok: true };
      if (method === "modes.settleTurn") return settle;
      if (method === "modes.control" || method === "modes.resolve" || method === "modes.update") return settle;
      if (method === "modes.settleReturn") {
        if (params.mode === undefined) return { pending: pendingReturn, applied: null };
        return { pending: null, applied: params.modeSnapshot ? params.mode : "agent" };
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const catalog = {
    async definition(id) {
      if (catalogModes && !catalogModes.includes(id)) return undefined;
      if (id === "feature") return { ...staged, returnTo: featureReturnTo };
      if (id === "goal") return { ...staged, id: "goal", source: "builtin" };
      if (id === "review") return reviewDefinition ?? { ...staged, id: "review", stages: [] };
      return undefined;
    },
  };
  const coordinator = createModeRunCoordinator({
    getHost: () => host,
    catalog,
    startContinuation: async (sessionId, origin, content) => {
      continuations.push({ sessionId, origin, content });
    },
    abortTurn: async (sessionId) => {
      aborts.push(sessionId);
    },
    notifyTurn: async (sessionId, turnId, notice) => {
      notices.push({ sessionId, turnId, ...notice });
    },
    logger: { app() {} },
    isQuitting: () => false,
  });
  return { coordinator, calls, continuations, aborts, notices };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("simple custom modes resolve their definition for prompt dispatch", async () => {
  const { coordinator } = fixture();
  assert.equal((await coordinator.definitionForPrompt("review")).id, "review");
  assert.equal((await coordinator.definitionForPrompt("review")).permission, "agent");
  await assert.rejects(coordinator.definitionForPrompt("missing"), { errorCode: "MODE_NOT_FOUND" });
});

test("Agent and Plan dispatch use builtin runtime instructions unless the user overrides them", async () => {
  const shipped = createModeRunCoordinator({
    catalog: { definition: async (id) => ({ ...staged, id, stages: [], source: "builtin" }) },
  });
  assert.equal(await shipped.definitionForPrompt("agent"), undefined);
  assert.equal(await shipped.definitionForPrompt("plan"), undefined);

  const override = { ...staged, id: "plan", stages: [], permission: "contract", prompt: "Plan my way.", source: "user" };
  const customized = createModeRunCoordinator({
    catalog: { definition: async (id) => (id === "plan" ? override : undefined) },
  });
  assert.equal(await customized.definitionForPrompt("plan"), override);
  assert.equal(await customized.definitionForPrompt("agent"), undefined);
});

test("a user turn in a simple mode claims nothing", async () => {
  const { coordinator, calls } = fixture();
  const prepared = await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "review", content: "x", origin: "user" });
  assert.equal(prepared.definition.id, "review");
  assert.equal(prepared.modeTurn, undefined);
  assert.deepEqual(calls.map(call => call.method), ["modes.get"]);
});

test("the first user turn of a staged mode starts a run and carries the snapshot", async () => {
  const { coordinator, calls } = fixture();
  const prepared = await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "build it", origin: "user" });
  assert.deepEqual(calls.map((call) => call.method), ["modes.get", "modes.start"]);
  assert.deepEqual(calls[1].params, { sessionId: "s1", input: "build it", turnId: "t1" });
  assert.equal(prepared.definition.id, "feature");
  assert.deepEqual(prepared.modeTurn, {
    runId: "run1",
    stageId: "build",
    origin: "user",
    enteredStage: true,
    input: "build it",
    artifactPaths: {},
  });
  assert.equal(coordinator.claimedTurns().get("t1").runId, "run1");
});

test("an open run is claimed with its revision, and a host turn without a run fails closed", async () => {
  const { coordinator, calls } = fixture({ open: run() });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t2", sessionMode: "feature", content: "more", origin: "host" });
  assert.deepEqual(calls[1], {
    method: "modes.claimTurn",
    params: { sessionId: "s1", runId: "run1", expectedRevision: 3, turnId: "t2", origin: "host" },
  });
  const empty = fixture();
  await assert.rejects(
    empty.coordinator.prepareTurn({ sessionId: "s1", turnId: "t3", sessionMode: "feature", content: "x", origin: "host" }),
    { errorCode: "MODE_RUN_NOT_FOUND" },
  );
});

test("an open run keeps its snapshot when its catalog definition is removed or made simple", async () => {
  for (const catalogModes of [[], ["review"]]) {
    const snapshot = { ...staged, id: "review" };
    const { coordinator, calls } = fixture({
      open: run({ modeId: "review" }), catalogModes,
      claim: { claimed: true, run: run({ modeId: "review" }), enteredStage: false, definition: snapshot },
    });
    const prepared = await coordinator.prepareTurn({ sessionId: "s1", turnId: "t2", sessionMode: "review", content: "more", origin: "host" });
    assert.deepEqual(prepared.definition, snapshot);
    assert.equal(prepared.modeTurn.runId, "run1");
    assert.deepEqual(calls.map(call => call.method), ["modes.get", "modes.claimTurn"]);
  }
});

test("a saved ptc session uses its original policy and claims any existing stage before a user turn", async () => {
  const input = { sessionId: "s1", turnId: "t2", sessionMode: "ptc", content: "more", origin: "user" };
  const snapshot = { ...staged, id: "ptc" };
  const open = run({ modeId: "ptc" });
  const claim = { claimed: true, run: open, enteredStage: false, definition: snapshot };
  const resumed = fixture({ open, claim, ptcSnapshot: snapshot });
  const prepared = await resumed.coordinator.prepareTurn(input);
  assert.equal(prepared?.modeTurn?.runId, open.id);
  assert.deepEqual(prepared.definition, { ...snapshot, legacyPtc: true });
  const simple = { ...snapshot, permission: "contract", stages: [] };
  const saved = fixture({ ptcSnapshot: simple });
  assert.deepEqual(await saved.coordinator.prepareTurn(input), { definition: { ...simple, legacyPtc: true } });
  const starting = fixture({ ptcSnapshot: snapshot, claim });
  assert.equal((await starting.coordinator.prepareTurn(input)).definition.legacyPtc, true);
  assert.equal(starting.calls[1].method, "modes.start");
  const invalid = fixture({ ptcSnapshot: { ...simple, id: "agent" } });
  await assert.rejects(invalid.coordinator.prepareTurn(input), { errorCode: "MODE_SNAPSHOT_INVALID" });
  const fresh = fixture();
  assert.equal(await fresh.coordinator.prepareTurn(input), undefined);
  assert.equal(fresh.coordinator.claimedTurns().size, 0);
  const refused = fixture({ open, ptcSnapshot: snapshot, claim: { claimed: false, run: open } });
  await assert.rejects(refused.coordinator.prepareTurn(input), { errorCode: "MODE_CLAIM_REJECTED" });
});

test("a rejected claim runs a user turn plainly but refuses a continuation", async () => {
  const rejected = { claimed: false, run: null, enteredStage: false };
  const { coordinator } = fixture({ open: run({ activeTurnId: "other" }), claim: rejected });
  assert.equal(
    await coordinator.prepareTurn({ sessionId: "s1", turnId: "t4", sessionMode: "feature", content: "x", origin: "user" }),
    undefined,
  );
  await assert.rejects(
    coordinator.prepareTurn({ sessionId: "s1", turnId: "t5", sessionMode: "feature", content: "x", origin: "host" }),
    { errorCode: "MODE_CLAIM_REJECTED" },
  );
});

test("an accepted claim without its snapshot is abandoned instead of using an edited catalog", async () => {
  const { coordinator, calls } = fixture({
    open: run(), claim: { claimed: true, run: run(), enteredStage: false },
  });
  await assert.rejects(
    coordinator.prepareTurn({ sessionId: "s1", turnId: "t2", sessionMode: "feature", content: "more", origin: "user" }),
    { errorCode: "MODE_NOT_FOUND" },
  );
  assert.equal(coordinator.claimedTurns().size, 0);
  assert.equal(calls.at(-1).method, "modes.settleTurn");
  assert.equal(calls.at(-1).params.outcome, "aborted");
});

test("settling a claimed turn reports tokens and starts the Host continuation", async () => {
  const { coordinator, calls, continuations } = fixture({ settle: { run: run(), continue: true } });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.settleTurn("s1", "t1", {
    reason: "completed",
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5 },
  });
  const settle = calls.find((call) => call.method === "modes.settleTurn");
  assert.deepEqual(settle.params, { sessionId: "s1", runId: "run1", turnId: "t1", tokens: 125, outcome: "completed" });
  await tick();
  assert.deepEqual(continuations, [{ sessionId: "s1", origin: "host", content: MODE_CONTINUATION_CONTENT }]);
  // A second settlement of the same turn is a no-op.
  await coordinator.settleTurn("s1", "t1", { reason: "completed" });
  assert.equal(calls.filter((call) => call.method === "modes.settleTurn").length, 1);
});

test("an unclaimed turn settles nothing", async () => {
  const { coordinator, calls } = fixture({ settle: { run: null, continue: true } });
  await coordinator.settleTurn("s1", "unknown", { reason: "completed" });
  assert.equal(calls.some(call => call.method === "modes.settleTurn"), false);
});

test("the settlement of a refused continuation is not healed into the same refusal", async () => {
  // A spent budget: the run is running and idle, and the Host refuses every
  // turn it did not start.
  const idle = run({ activeTurnId: null });
  const claim = { claimed: false, run: idle, enteredStage: false, definition: staged };
  const refused = fixture({ open: idle, claim });
  await assert.rejects(
    refused.coordinator.prepareTurn({ sessionId: "s1", turnId: "c1", sessionMode: "feature", content: "Continue", origin: "host" }),
    { errorCode: "MODE_CLAIM_REJECTED" },
  );
  // agent-ipc answers a refused claim with finishTurn(..., "aborted") for that turn.
  await refused.coordinator.settleTurn("s1", "c1", { reason: "aborted", errorCode: "MODE_CLAIM_REJECTED" });
  await tick();
  assert.deepEqual(refused.continuations, [], "the run still refuses; asking again cannot change that");

  // A run of another mode than the session is refused the same way.
  const other = fixture({ open: idle, claim });
  await assert.rejects(
    other.coordinator.prepareTurn({ sessionId: "s1", turnId: "c2", sessionMode: "plan", content: "Continue", origin: "host" }),
    { errorCode: "MODE_RUN_ACTIVE" },
  );
  await other.coordinator.settleTurn("s1", "c2", { reason: "aborted", errorCode: "MODE_RUN_ACTIVE" });
  await tick();
  assert.deepEqual(other.continuations, []);
});

test("a turn the coordinator never refused still heals an idle run", async () => {
  const { coordinator, continuations } = fixture({ open: run({ activeTurnId: null }) });
  await coordinator.settleTurn("s1", "lost", { reason: "aborted" });
  await tick();
  assert.deepEqual(continuations, [{ sessionId: "s1", origin: "host", content: MODE_CONTINUATION_CONTENT }]);
});

test("a resumed run with a spent budget starts no Host turn from any entry", async () => {
  // Resume keeps the run `running` for the user's own turns. The Host admits no
  // Host-started one until the budget is raised, so no entry may schedule one.
  const spentTurns = run({ modeId: "goal", activeTurnId: null, maxTurns: 1, roundsCompleted: 1 });
  const spentTokens = run({ modeId: "goal", activeTurnId: null, maxTurns: null, maxTokens: 500, tokensUsed: 500 });
  for (const spent of [spentTurns, spentTokens]) {
    const { coordinator, continuations } = fixture({ open: spent });
    assert.equal(await coordinator.canContinue("s1"), false, "no durable turn opens for a continuation");
    await coordinator.settleTurn("s1", "lost", { reason: "aborted" });
    await coordinator.resumeIfDeferred("s1");
    await coordinator.continueGoal("s1");
    await tick();
    assert.deepEqual(continuations, []);
  }
});

test("a run with budget left starts a Host turn from each entry", async () => {
  const left = run({ modeId: "goal", activeTurnId: null, maxTurns: 2, roundsCompleted: 1, maxTokens: 500, tokensUsed: 499 });
  const { coordinator, continuations } = fixture({ open: left });
  assert.equal(await coordinator.canContinue("s1"), true);
  const expected = { sessionId: "s1", origin: "host", content: MODE_CONTINUATION_CONTENT };
  await coordinator.settleTurn("s1", "lost", { reason: "aborted" });
  await tick();
  assert.deepEqual(continuations, [expected]);
  await coordinator.resumeIfDeferred("s1");
  await tick();
  assert.deepEqual(continuations, [expected, expected]);
  await coordinator.continueGoal("s1");
  await tick();
  assert.deepEqual(continuations, [expected, expected, expected]);
});

test("a goal run the Host resumed is continued from the host", async () => {
  const { coordinator, calls, continuations } = fixture();
  await coordinator.continueResumedGoal("s1", { goal: null, continue: true });
  assert.deepEqual(continuations, [{ sessionId: "s1", origin: "host", content: MODE_CONTINUATION_CONTENT }]);
  assert.equal(calls.length, 0, "the Host already resumed the run; nothing is asked of it");
});

test("manual resume preserves admission failure when conditional Pause is refused", async () => {
  const calls = [];
  const admission = Object.assign(new Error("claim rejected"), { errorCode: "MODE_CLAIM_REJECTED" });
  const host = { async call(method, params) {
    calls.push({ method, params });
    throw Object.assign(new Error("new turn claimed"), { errorCode: "GOAL_REVISION_CONFLICT" });
  } };
  const coordinator = createModeRunCoordinator({
    getHost: () => host, isQuitting: () => false, logger: { app() {} },
    startContinuation: async () => { throw admission; },
  });
  await assert.rejects(coordinator.continueResumedGoal("s1", {
    goal: { revision: 3 }, continue: true, resumedRun: { id: "run-1", revision: 8 },
  }), error => error === admission);
  assert.deepEqual(calls, [{ method: "goals.setStatus", params: {
    sessionId: "s1", status: "paused", expectedRevision: 3, expectedIdleRun: { id: "run-1", revision: 8 },
  } }]);
});

test("stop aborts the claimed turn; approval continues with the approval origin", async () => {
  const { coordinator, aborts, continuations } = fixture({ settle: { run: run(), continue: true } });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "stop" });
  assert.deepEqual(aborts, ["s1"]);
  await coordinator.resolve({ sessionId: "s1", runId: "run1", expectedRevision: 4, action: "approve" });
  await tick();
  assert.ok(continuations.every((entry) => entry.origin === "approval"));
});

test("pause closes out the claimed turn once, without aborting it", async () => {
  const { coordinator, aborts, notices } = fixture({ settle: { run: run({ state: "paused", revision: 4 }), continue: false } });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "pause" });
  assert.deepEqual(aborts, []);
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "closeout" }]);
  // An unchanged (already paused) run sends no second notice.
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 4, action: "pause" });
  assert.equal(notices.length, 1);
});

test("pause without a claimed turn sends no notice", async () => {
  const { coordinator, notices } = fixture({ settle: { run: run({ state: "paused", revision: 4 }), continue: false } });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "pause" });
  assert.deepEqual(notices, []);
});

test("remove releases the claimed turn to the return mode instead of aborting it", async () => {
  const { coordinator, aborts, notices, continuations } = fixture({
    settle: { run: run({ state: "stopped", revision: 4, finishedAt: "t" }), continue: false },
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.deepEqual(aborts, []);
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "release", mode: "agent" }]);
  await tick();
  assert.deepEqual(continuations, []);
});

test("an edit is forwarded to the Host as is and starts no turn", async () => {
  const { coordinator, calls, continuations } = fixture({ settle: { run: run({ input: "new", revision: 4 }), continue: false } });
  const request = { sessionId: "s1", runId: "run1", expectedRevision: 3, input: "new", budget: { maxTurns: 5, maxTokens: null } };
  const result = await coordinator.update(request);
  assert.deepEqual(calls, [{ method: "modes.update", params: request }]);
  assert.equal(result.run.input, "new");
  await tick();
  assert.deepEqual(continuations, []);
});

test("continuation authority survives only on the registered object", () => {
  const request = modeContinuationRequest({ sessionId: "s1", content: "x" }, "host");
  assert.equal(modeContinuationOrigin(request), "host");
  assert.equal(modeContinuationOrigin(structuredClone(request)), undefined);
  assert.equal(modeContinuationOrigin(JSON.parse(JSON.stringify(request))), undefined);
});

test("~/.pi/modes/ custom files and builtin prompt overrides are retired (D4)", async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "pi-modes-retired-"));
  try {
    await mkdir(join(dir, "agent"), { recursive: true });
    await writeFile(join(dir, "agent", "mode.md"), "---\nname: agent\n---\nInjected override.\n");
    await mkdir(join(dir, "review"), { recursive: true });
    await writeFile(join(dir, "review", "mode.md"), "---\nname: review\npermission: contract\n---\nReview.\n");

    const catalog = createModeCatalogService({ dir });
    const initial = await catalog.catalog();
    assert.deepEqual(initial.modes.map((mode) => mode.id), ["agent", "ptc", "plan", "goal"]);
    assert.equal((await catalog.definition("agent")).source, "builtin");
    assert.equal(await catalog.definition("review"), undefined);

    await assert.rejects(catalog.write("agent", "test"), { errorCode: "MODES_RETIRED" });
    await assert.rejects(
      catalog.writeBundle("review", { source: "name: review\n", prompt: "x", agents: {} }),
      { errorCode: "MODES_RETIRED" },
    );
    await assert.rejects(catalog.copy("agent", "agent-copy"), { errorCode: "MODES_RETIRED" });
    await assert.rejects(catalog.remove("agent"), { errorCode: "MODES_RETIRED" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a closed run hands the session its existing return mode with a snapshot (#2204)", async () => {
  const { coordinator, calls } = fixture({ pendingReturn: "review" });
  assert.equal(await coordinator.settleReturn("s1", run({ state: "finished" })), true);
  const settles = calls.filter((call) => call.method === "modes.settleReturn");
  assert.equal(settles.length, 2);
  assert.equal(settles[1].params.mode, "review");
  assert.equal(settles[1].params.modeSnapshot.id, "review");
});

test("a deleted return mode is settled without a snapshot, so the Host falls back to agent (#2204)", async () => {
  const { coordinator, calls } = fixture({ pendingReturn: "review", catalogModes: ["feature"] });
  assert.equal(await coordinator.settleReturn("s1", run({ state: "stopped" })), true);
  const last = calls.filter((call) => call.method === "modes.settleReturn").at(-1);
  assert.deepEqual(last.params, { sessionId: "s1", runId: "run1", mode: "review" });
});

test("an open run or a settled session asks the Host nothing more (#2204)", async () => {
  const open = fixture({ pendingReturn: "review" });
  assert.equal(await open.coordinator.settleReturn("s1", run({ state: "paused" })), false);
  assert.deepEqual(open.calls, []);
  const settled = fixture();
  assert.equal(await settled.coordinator.settleReturn("s1", run({ state: "finished" })), false);
  assert.equal(settled.calls.length, 1);
});

test("remove uses the claimed return target even when the source file now points at builtin PTC", async () => {
  const { coordinator, notices } = fixture({
    open: run(), featureReturnTo: "ptc",
    claim: { claimed: true, run: run({ activeTurnId: "t1" }), definition: { ...staged, returnTo: "plan" } },
    settle: { run: run({ state: "stopped", revision: 4, finishedAt: "t" }), continue: false },
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "release", mode: "plan" }]);
});

test("remove releases the turn to agent when the return mode was deleted (#2204)", async () => {
  const { coordinator, notices } = fixture({
    settle: { run: run({ state: "stopped", revision: 4, finishedAt: "t" }), continue: false },
    catalogModes: ["feature"],
    featureReturnTo: "review",
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.deepEqual(notices, [{ sessionId: "s1", turnId: "t1", runId: "run1", action: "release", mode: "agent" }]);
});

test("remove releases the active turn to a YAML return mode without discarding the Host snapshot", async () => {
  const bundle = { subagents: [], includeGlobalSubagents: false, disabledSkills: [] };
  const expected = { ...staged, id: "review", permission: "contract", prompt: "Review only.", stages: [] };
  const reviewDefinition = { ...expected, bundle };
  const stopped = run({ state: "stopped", revision: 4, finishedAt: "t" });
  const { coordinator, calls, notices } = fixture({
    settle: { run: stopped, continue: false }, featureReturnTo: "review", pendingReturn: "review", reviewDefinition,
  });
  await coordinator.prepareTurn({ sessionId: "s1", turnId: "t1", sessionMode: "feature", content: "x", origin: "user" });
  await coordinator.control({ sessionId: "s1", runId: "run1", expectedRevision: 3, action: "remove" });
  assert.deepEqual(parseModeTurnNotice(notices[0]), {
    turnId: "t1", runId: "run1", action: "release", mode: "review", modeDefinition: expected,
  });
  assert.equal(await coordinator.settleReturn("s1", stopped), true);
  assert.deepEqual(calls.at(-1).params.modeSnapshot, reviewDefinition);
});

test("the catalog channel returns only builtins even when user files exist in ~/.pi/modes/", async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "pi-modes-"));
  try {
    const catalog = createModeCatalogService({ dir });
    const handlers = new Map();
    registerModesIpc({ registrar: { handle: (channel, fn) => handlers.set(channel, fn) }, catalog, runs: {} });
    const readCatalog = () => handlers.get(IPC.invoke.modesCatalog)();
    await mkdir(join(dir, "review"), { recursive: true });
    await writeFile(join(dir, "review", "mode.md"), "---\nname: review\nlabel: First\npermission: contract\n---\nx\n");
    const result = await readCatalog();
    assert.equal(result.modes.find((mode) => mode.id === "review"), undefined);
    assert.deepEqual(result.modes.map((mode) => mode.id), ["agent", "ptc", "plan", "goal"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Host Goal continuation claims its snapshot after the input mode returns to Agent", async () => {
  const goal = run({ modeId: "goal" });
  const f = fixture({ open: goal, claim: { claimed: true, run: goal, enteredStage: false, definition: { ...staged, id: "goal" }, goalAcceptance: "Tests pass", goalAcceptanceRevision: 2 } });
  const prepared = await f.coordinator.prepareTurn({ sessionId: "s1", turnId: "t2", sessionMode: "agent", content: "continue", origin: "host" });
  assert.equal(prepared.definition.id, "goal");
  assert.equal(prepared.modeTurn.goalAcceptance, "Tests pass");
  assert.equal(prepared.modeTurn.goalAcceptanceRevision, 2);
  assert.equal(prepared.modeTurn.runId, "run1");
  assert.ok(f.calls.some(call => call.method === "modes.claimTurn"));
  assert.equal(f.calls.at(-1).method, "modes.claimTurn");
  assert.equal(f.calls.some(call => call.method === "goals.get"), false);
});

test("an explicit second Goal starts a new run instead of claiming the previous one", async () => {
  const f = fixture({
    open: run({ modeId: "goal" }),
    goal: { status: "paused", revision: 2 },
  });
  await f.coordinator.prepareTurn({ sessionId: "s1", turnId: "new", sessionMode: "agent", content: "second goal", origin: "user", startGoal: true });
  assert.ok(f.calls.some(call => call.method === "modes.control" && call.params.action === "stop"));
  assert.ok(f.calls.some(call => call.method === "goals.setStatus" && call.params.status === "abandoned" && call.params.expectedRevision === 2));
  assert.ok(f.calls.some(call => call.method === "modes.startGoal" && call.params.input === "second goal"));
  assert.equal(f.calls.some(call => call.method === "modes.claimTurn"), false);
});

test("ordinary queued input cannot acquire Goal identity from a later input selection", async () => {
  const f = fixture({ open: run({ modeId: "goal" }) });
  assert.equal(await f.coordinator.prepareTurn({ sessionId: "s1", turnId: "plain", sessionMode: "goal", content: "ordinary", origin: "user", startGoal: false }), undefined);
  assert.equal(f.calls.length, 0);
});

test("Goal startup validates user intent without granting runtime origin", async () => {
  const { goalStartRequested } = await import("../electron/main/runtime/goal-start.ts");
  assert.equal(goalStartRequested({ content: "normal" }), false);
  assert.equal(goalStartRequested({ content: "objective", startGoal: true }), true);
  for (const input of [{ content: "x", startGoal: "true" }, { content: " ", startGoal: true }, { content: "中".repeat(40_000), startGoal: true }, { content: "x", startGoal: true, sessionMessageId: "delegated" }]) {
    assert.throws(() => goalStartRequested(input), { errorCode: "INVALID_ARGUMENT" });
  }
});
