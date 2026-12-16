#!/usr/bin/env node
/** Custom YAML -> Desktop mode catalog -> candidate Rust Host. No sidecar, model or real user data. */
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";
import { parse, stringify } from "yaml";
import { modeRecipeSource } from "@pi-desktop/shared";
import { Host } from "./e2e/host.mjs";
import { beginTurn, createSession, endTurn } from "./e2e/session.mjs";
import { waitForNotification } from "./e2e/wait.mjs";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService } = await import("../apps/desktop/electron/main/runtime/mode-catalog.ts");
const { modeOverlayVisibility } = await import("../apps/desktop/src/features/modes/mode-run-model.ts");
const { enabledModeSkills, loadModeSkillDocument } = await import("../apps/desktop/electron/main/runtime/mode-skills.ts");
const { sessionSubagents } = await import("../apps/desktop/electron/main/runtime/mode-subagents.ts");
const { loadSubagentDefinitions } = await import("../packages/agent-runtime/src/subagent-definitions.ts");
assert.ok(process.env.PI_SCRATCH_DIR && process.env.PI_DESKTOP_HOST_BIN, "Set PI_SCRATCH_DIR and PI_DESKTOP_HOST_BIN to test this candidate");
const binary = resolve(process.env.PI_DESKTOP_HOST_BIN);
await access(binary); // Do not silently pick another worktree's Host.
const input = "Review the draft, then record the result.";
const inspect = { permission: "inspect", prompt: "Review the draft." };
const work = { permission: "work", prompt: "Record the result." };
const scope = { storage: "snapshot", path: "scope/{runId}/{revision}.md", headings: ["Decision"] };
const check = artifact => ({ check: { name: "artifact:nonempty", artifact } });
const review = { ...inspect, output: "artifact:scope", gates: [{ require: "scope" }, check("scope"), { approve: "scope" }] };
const version = process.env.PI_MODE_MATRIX_STRICT === "1" ? 3 : 1;

function explicitBranches(stages) {
  if (version === 1) return stages;
  return Object.fromEntries(Object.entries(stages).map(([id, stage]) => {
    const next = typeof stage.next === "string" ? { onPass: stage.next } : stage.next;
    return [id, { ...stage, next: {
      onPass: "finish", onInterrupt: "pause",
      onUnmet: stage.gates?.length ? "wait" : "none",
      ...next,
    } }];
  }));
}

function hostCase(label, exercise) {
  test(label, async () => {
    const root = await mkdtemp(join(resolve(process.env.PI_SCRATCH_DIR), "yaml-matrix-"));
    const workspace = join(root, "work");
    const modes = join(root, "modes");
    const home = join(root, "home");
    const agents = join(root, "agents");
    const data = join(root, "data");
    const host = new Host(binary, data, { env: {
      HOME: home, USERPROFILE: home, APPDATA: join(home, "appdata"), LOCALAPPDATA: join(home, "localappdata"),
      XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"),
      PI_CODING_AGENT_DIR: join(home, ".pi", "agent"), PI_DESKTOP_AGENTS_DIR: agents,
      PI_SCRATCH_DIR: root, TMP: root, TEMP: root, TMPDIR: root,
    } });
    try {
      await Promise.all([workspace, home, agents, data].map(path => mkdir(path)));
      await host.start();
      await host.call("workspace.set", { path: workspace });
      const catalog = createModeCatalogService({ dir: modes });

      async function open(stages, fields = {}, files = {}) {
        const id = "matrix-case";
        const source = stringify({ version, id, ui: { icon: "search", overlays: [] }, entry: "draft", stages: explicitBranches(stages), ...fields });
        const saved = await catalog.writeBundle(id, { source, prompt: "", agents: {}, ...files });
        assert.equal(saved.modes.find(mode => mode.id === id)?.available, true, JSON.stringify(saved.diagnostics));
        const snapshot = await catalog.snapshotFor(id);
        assert.equal(snapshot.version, 2);
        const { id: sessionId } = await createSession(host, workspace, label);
        await host.call("session.configure", { id: sessionId, mode: id, permissionMode: "ask", modeSnapshot: snapshot });
        let turnId = await beginTurn(host, sessionId);
        const first = await host.call("modes.start", { sessionId, turnId, input });
        assert.equal(first.claimed, true);
        assert.equal(first.run.stageId, "draft");
        const key = { sessionId, runId: first.run.id };
        return {
          first, key, snapshot,
          complete: (artifacts, report) => host.call("modes.completeStage", { ...key, turnId, input, summary: "Review result", artifacts, report }),
          async settle(params = {}) {
            await endTurn(host, turnId, params.outcome ?? "completed");
            return host.call("modes.settleTurn", { ...key, turnId, outcome: "completed", ...params });
          },
          resolve: (run, action, artifactRevision) => host.call("modes.resolve", { ...key, expectedRevision: run.revision, action, artifactRevision }),
          async claim(run, origin = "host", expected = true) {
            const nextId = await beginTurn(host, sessionId);
            assert.notEqual(nextId, turnId);
            const result = await host.call("modes.claimTurn", { ...key, expectedRevision: run.revision, turnId: nextId, origin });
            assert.equal(result.claimed, expected);
            if (expected) turnId = nextId;
            else await endTurn(host, nextId);
            return result;
          },
          write: toolCallId => host.call("tools.execute", { sessionId, turnId, toolCallId, toolName: "Write", mode: id,
            args: { path: "decision.txt", content: "Attempted workspace edit" } }),
        };
      }
      await exercise({ open, host, catalog, modes, workspace, agents });
    } finally {
      try { await host.stop(); } finally { await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
    }
  });
}

hostCase("R: a gated custom round survives another model turn and can change input mode while waiting", async ({ open, host, catalog }) => {
  const f = await open({ draft: { ...review, next: { onUnmet: "wait" } } }, { artifacts: { scope } });
  const incomplete = await f.settle({ tokens: 7 });
  assert.equal(incomplete.run.roundsCompleted, 0);
  assert.equal(incomplete.run.tokensUsed, 7);
  await f.claim(incomplete.run, "user");
  assert.equal((await f.complete({ scope: "# Decision\nSelect one option." })).status, "awaiting_approval");
  const awaiting = await f.settle({ tokens: 5 });
  assert.equal(awaiting.run.roundsCompleted, 0);
  assert.equal(awaiting.run.tokensUsed, 12);
  const source = stringify({ version, id: "second-mode", ui: { icon: "search", overlays: [] }, entry: "inspect", stages: explicitBranches({
    inspect: { ...inspect, next: { onPass: { stage: "record", approval: "none" } } }, record: work,
  }) });
  await catalog.writeBundle("second-mode", { source, prompt: "", agents: {} });
  const modeSnapshot = await catalog.snapshotFor("second-mode");
  await host.call("session.configure", { id: f.key.sessionId, mode: "second-mode", modeSnapshot });
  const openRun = (await host.call("modes.get", { sessionId: f.key.sessionId })).run;
  assert.deepEqual(openRun.workflowDecision, awaiting.run.workflowDecision);
  assert.equal(openRun.revision, awaiting.run.revision);
  const approved = await f.resolve(openRun, "approve", 1);
  assert.deepEqual([approved.run.state, approved.run.roundsCompleted], ["finished", 1]);
});

hostCase("R: history publishes one handoff only at the workflow boundary", async ({ open }) => {
  const f = await open({
    draft: { ...review, inputs: ["history"], output: ["artifact:scope", "history"], next: { onPass: "record", onUnmet: "wait" } },
    record: { ...work, inputs: ["history"] },
  }, { artifacts: { scope } });
  const collecting = (await f.settle({ handoff: "Incomplete draft" })).run;
  assert.equal(collecting.roundsCompleted, 0);
  assert.deepEqual((await f.claim(collecting, "user")).workflowInputs, {});
  await f.complete({ scope: ["# Decision", "Final draft."].join(String.fromCharCode(10)) });
  const pending = (await f.settle()).run;
  assert.equal(pending.roundsCompleted, 0);
  const accepted = await f.resolve(pending, "approve", 1);
  assert.equal(accepted.run.roundsCompleted, 1);
  const entered = await f.claim(accepted.run, "approval");
  assert.deepEqual(entered.workflowInputs, { history: ["Review result"] });
  assert.equal((await f.settle()).run.roundsCompleted, 2);
});

// U: same gated inspect stage, two causes. A normal reply is *not* a submission.
for (const submitted of [false, true]) {
  for (const policy of ["wait", "retry", "finish", "manual-triage"]) {
    hostCase(`U: ${submitted ? "failed require" : "no CompleteStage"} / ${policy}`, async ({ open, host }) => {
      const onUnmet = { wait: "wait", retry: "draft", finish: "finish", "manual-triage": { stage: "triage", approval: "manual" } }[policy];
      const draft = { ...review, gates: [{ id: "headings", require: "scope" }, check("scope"), { approve: "scope" }],
        next: { onUnmet: { headings: onUnmet, all: structuredClone(onUnmet) } } };
      const f = await open({ draft, ...(policy === "manual-triage" && { triage: { ...inspect, inputs: [] } }) }, { artifacts: { scope } });
      if (submitted) {
        const outcome = await f.complete({ scope: "No decision heading" });
        assert.equal(outcome.status, { wait: "blocked", retry: "goto", finish: "finished", "manual-triage": "awaiting_approval" }[policy]);
        assert.match(outcome.unmetReason ?? outcome.message, /missing headings: Decision/);
      }
      const settled = await f.settle();
      const again = policy === "retry";
      const run = settled.run;
      assert.equal(settled.continue, again);
      assert.equal(run.roundsCompleted, Number(again || policy === "finish" || policy === "manual-triage"));
      assert.equal(run.state, again ? "running" : policy === "finish" ? "finished" : "waiting");
      assert.equal(run.stageId, policy === "manual-triage" ? "triage" : "draft");
      assert.equal(run.waitReason, run.state !== "waiting" ? undefined : policy === "manual-triage" ? "approval" : "turn_end");
      assert.deepEqual(run.workflowDecision, policy === "manual-triage" ? { kind: "start" } : undefined);
      await assert.rejects(host.call("modes.reviewArtifact", { ...f.key, artifactRevision: 1 }), { errorCode: "MODE_NOT_AWAITING_APPROVAL" });
      if (policy === "manual-triage") {
        const started = await f.resolve(run, "start"); // No revision required; this is not an approval.
        assert.equal(started.continue, true);
        assert.deepEqual((await f.claim(started.run, "approval")).workflowInputs, {});
        assert.equal((await f.settle()).run.state, "finished");
      } else if (again) {
        const claimed = await f.claim(run);
        assert.deepEqual(claimed.workflowInputs, { request: input });
        const accepted = await f.complete({ scope: "# Decision\nNarrow scope." });
        assert.equal(accepted.status, "awaiting_approval");
        const pending = (await f.settle()).run.workflowDecision;
        assert.equal(pending.kind, "approval");
        assert.equal(pending.artifactRevision, submitted ? 2 : 1);
      }
    });
  }
}

for (const approval of ["none", "manual"]) {
  hostCase(`A: approve snapshot -> ${approval} start -> work under Ask`, async ({ open, host, workspace }) => {
    const f = await open({ draft: { ...review, next: { onPass: { stage: "record", approval } } },
      record: { ...work, inputs: ["approved:scope", "history"] } }, { artifacts: { scope },
      ui: { icon: "target", overlays: ["goal", "background"] } });
    assert.deepEqual(modeOverlayVisibility(f.first.run), { goal: true, todo: false, background: true });
    await assert.rejects(f.write("during-inspect"), { errorCode: "MODE_INSPECT_READ_ONLY" });
    const content = "# Decision\nRecord exactly this.\n";
    assert.equal((await f.complete({ scope: content })).status, "awaiting_approval");
    const waiting = await f.settle({ handoff: "Not a declared history output", tokens: 11 });
    assert.equal(waiting.continue, false);
    assert.equal(waiting.run.roundsCompleted, 0, "An ended reply cannot settle a pending gate");
    assert.equal(waiting.run.currentRound, 1);
    assert.equal(waiting.run.tokensUsed, 11, "Model usage is settled independently");
    await f.claim(waiting.run, "host", false);
    let decision = await f.resolve(waiting.run, "approve", 1);
    assert.equal(decision.continue, approval === "none");
    assert.equal(decision.run.roundsCompleted, 1, "Approval settles exactly one round before next");
    if (approval === "manual") {
      assert.deepEqual(decision.run.workflowDecision, { kind: "start", artifactId: "scope", artifactRevision: 1 });
      await f.claim(decision.run, "host", false);
      await assert.rejects(f.resolve(decision.run, "start"), { errorCode: "MODE_ARTIFACT_REVISION_CONFLICT" });
      decision = await f.resolve(decision.run, "start", 1);
      assert.equal(decision.continue, true);
      assert.equal(decision.run.roundsCompleted, 1, "Manual Start does not count the preceding round twice");
    }
    const claim = await f.claim(decision.run, "approval");
    assert.equal(claim.run.currentRound, 2);
    assert.deepEqual(claim.workflowInputs, { approved: { scope: { artifactId: "scope", revision: 1, content } } });
    // User approval of the *artifact* must not grant a tool or change the session to Auto.
    const toolCallId = "after-approval";
    const [write] = await Promise.all([f.write(toolCallId), (async () => {
      const note = await waitForNotification(host.notifications, n => n.method === "permissions.request" && n.params.toolCallId === toolCallId);
      assert.ok(note, "Expected a distinct permission request for Write under Ask");
      await host.call("permissions.resolve", { requestId: note.params.requestId, decision: "deny" });
    })()]);
    assert.equal(write.errorCode, "TOOL_DENIED");
    await assert.rejects(access(join(workspace, "decision.txt")), { code: "ENOENT" });
    const done = await f.settle();
    assert.deepEqual([done.run.state, done.continue, done.run.roundsCompleted], ["finished", false, 2]);
  });
}

for (const action of ["pauseAfterTurn", "interrupt"]) {
  hostCase(`H: ${action} -> independent Plan -> resume original Goal`, async ({ host, modes, workspace }) => {
    const catalog = createModeCatalogService({ dir: modes, composedBuiltins: true });
    const goal = await catalog.definition("goal");
    const plan = await catalog.definition("plan");
    const { id: sessionId } = await createSession(host, workspace, "Independent budgets");
    const key = { sessionId };
    await host.call("session.configure", { id: sessionId, mode: "goal", modeSnapshot: goal });
    const gt = await beginTurn(host, sessionId);
    const g = (await host.call("modes.startGoal", { ...key, turnId: gt, input: "Keep original goal", modeSnapshot: goal })).run;
    await host.call("modes.resetGoalInput", key);
    const y = await host.call("modes.control", { ...key, runId: g.id, expectedRevision: g.revision, action });
    assert.equal(y.run.state, action === "interrupt" ? "paused" : "running");
    const outcome = action === "interrupt" ? "aborted" : "completed";
    await endTurn(host, gt, outcome);
    const settled = await host.call("modes.settleTurn", { ...key, runId: g.id, turnId: gt, outcome, tokens: 31 });
    assert.deepEqual([settled.run.state, settled.continue], ["paused", false]);
    await host.call("session.configure", { id: sessionId, mode: "plan" });
    const pt = await beginTurn(host, sessionId);
    const p = (await host.call("modes.start", { ...key, turnId: pt, input: "Plan independently", modeSnapshot: plan })).run;
    assert.notEqual(p.id, g.id);
    const list = async () => (await host.call("modes.listOpen", key)).runs;
    let open = await list();
    assert.equal(open.length, 2);
    const parked = open.find(r => r.id === g.id);
    assert.deepEqual([parked.state, parked.tokensUsed, parked.roundsCompleted], ["paused", 31, Number(outcome === "completed")]);
    assert.deepEqual([p.state, p.tokensUsed, p.roundsCompleted], ["running", 0, 0]);
    const restored = await host.call("modes.control", { ...key, runId: g.id, expectedRevision: parked.revision, action: "resume" });
    assert.equal(restored.interruptTurnId, pt);
    await endTurn(host, pt, "aborted");
    await host.call("modes.settleTurn", { ...key, runId: p.id, turnId: pt, outcome: "aborted", tokens: 17 });
    open = await list();
    const resumed = open.find(r => r.id === g.id);
    assert.deepEqual([resumed.state, resumed.input, resumed.tokensUsed, resumed.roundsCompleted],
      ["running", g.input, 31, Number(outcome === "completed")]);
    assert.ok(!open.some(r => r.id === p.id && r.state === "running"));
  });
}

hostCase("A: exhausted manual start retains the approved revision across a budget increase", async ({ open, host }) => {
  const f = await open({ draft: { ...review, next: { onPass: { stage: "record", approval: "manual" } } },
    record: { ...work, inputs: ["approved:scope"] } }, { artifacts: { scope }, budget: { maxTurns: 1 } });
  const content = "# Decision\nImplement only the reviewed change.";
  await f.complete({ scope: content });
  const waiting = await f.settle();
  const approved = await f.resolve(waiting.run, "approve", 1);
  assert.equal(approved.continue, false);
  await assert.rejects(f.resolve(approved.run, "start", 1), { errorCode: "MODE_BUDGET_EXHAUSTED" });
  const raised = await host.call("modes.update", { ...f.key, expectedRevision: approved.run.revision,
    budget: { maxTurns: 2, maxTokens: null } });
  assert.equal(raised.continue, false);
  assert.deepEqual(raised.run.workflowDecision, approved.run.workflowDecision);
  await f.claim(raised.run, "host", false);
  const started = await f.resolve(raised.run, "start", 1);
  assert.equal(started.continue, true);
  await assert.rejects(f.resolve(raised.run, "start", 1));
  assert.deepEqual((await f.claim(started.run, "approval")).workflowInputs.approved.scope, { artifactId: "scope", revision: 1, content });
  assert.equal((await f.settle()).run.state, "finished");
});

for (const output of ["reply", "artifact:notes"]) {
  hostCase(`N: ungated ${output}, no CompleteStage, manual onPass`, async ({ open }) => {
    const f = await open({ draft: { ...inspect, output, next: { onPass: { stage: "record", approval: "manual" } } }, record: work },
      { artifacts: { notes: { path: "notes/{runId}/working.md" } } });
    const settled = await f.settle();
    assert.equal(settled.continue, false);
    assert.equal(settled.run.state, output === "reply" ? "waiting" : "finished");
    assert.equal(settled.run.stageId, output === "reply" ? "record" : "draft");
    assert.equal(settled.run.waitReason, output === "reply" ? "approval" : undefined);
    assert.deepEqual(settled.run.workflowDecision, output === "reply" ? { kind: "start" } : undefined);
  });
}

for (const [label, maxTurns, maxTokens] of [["turn cap", 2, null], ["token cap", null, 5], ["neither cap", null, null]]) {
  hostCase(`B: ${label} across stages`, async ({ open }) => {
    const f = await open({ draft: { ...inspect, output: ["reply", "history"], next: "record" },
      record: { ...work, output: "artifact:result", gates: [check("result")],
        next: {onUnmet: "record"}, inputs: ["objective", "history"] } },
    { budget: { maxTurns, maxTokens }, objective: "fromRequest", artifacts: { result: {storage: "working"} } });
    assert.deepEqual([f.first.run.maxTurns, f.first.run.maxTokens], [maxTurns, maxTokens]);
    const moved = await f.settle({ tokens: 2, handoff: "Draft finding" });
    assert.equal(moved.continue, true);
    assert.equal(moved.run.stageId, "record");
    const claim = await f.claim(moved.run);
    assert.deepEqual(claim.workflowInputs, { objective: input, history: ["Draft finding"] });
    const repeated = await f.settle({ tokens: 3, handoff: "Never declared for output" });
    const unlimited = maxTurns === null && maxTokens === null;
    assert.deepEqual([repeated.run.roundsCompleted, repeated.run.tokensUsed], [2, 5]);
    assert.equal(repeated.run.state, unlimited ? "running" : "budget_exhausted");
    assert.equal(repeated.continue, unlimited);
    const next = await f.claim(repeated.run, "host", unlimited);
    if (unlimited) {
      assert.deepEqual(next.workflowInputs, claim.workflowInputs);
      assert.equal((await f.complete({ result: "Verified" })).status, "finished");
      assert.equal((await f.settle()).run.roundsCompleted, 3);
    }
  });
}

hostCase("R: private resources in an inspect stage checking a seeded working file", async ({ open, modes, catalog, agents, workspace }) => {
  const id = "matrix-case";
  const role = (name, text) => `---\nname: ${name}\ndescription: Review notes\ntools: Read\n---\n${text}\n`;
  const owner = join(modes, id);
  const template = "templates/notes.md";
  const seed = "# Evidence\nTemplate text is not proof of correctness.\n";
  await mkdir(join(owner, "templates"), { recursive: true });
  await writeFile(join(owner, template), seed);
  for (const key of ["glossary", "retired"]) {
    const dir = join(owner, "skills", key);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), `---\nname: ${key}\n---\nRead the ${key} notes.\n`);
  }
  const privatePath = "agents/triage.md";
  const f = await open({ draft: { ...inspect, inputs: [], output: "reply", gates: [{ require: "notes" }, check("notes")] } }, {
    promptFile: "instructions/shared.md", disabledSkills: ["retired"], subagents: [privatePath],
    artifacts: { notes: { path: "notes/{runId}/working.md", headings: ["Evidence"], template } },
  }, { prompt: "Team instructions.", agents: { [privatePath]: role("triage", "This mode only.") } });
  assert.equal(f.snapshot.prompt, "Team instructions.");
  const globals = () => loadSubagentDefinitions(null, { overrideDir: agents,
    userDocuments: ["triage", "peer"].map(name => ({ id: name, document: role(name, "Global role.") })) });
  const privateTeam = await sessionSubagents(f.snapshot.bundle, globals, id);
  assert.deepEqual(privateTeam.definitions.map(r => [r.name, r.modeOwner]), [["triage", id]]);
  const bundle = await catalog.readBundle(id);
  await catalog.writeBundle(id, { ...bundle, source: bundle.source + "includeGlobalSubagents: true\n" });
  const mixed = await sessionSubagents((await catalog.definition(id)).bundle, globals, id);
  assert.deepEqual(mixed.definitions.filter(r => r.name === "triage").map(r => r.prompt), ["This mode only."]);
  assert.equal(mixed.definitions.find(r => r.name === "peer")?.prompt, "Global role.");
  assert.deepEqual((await enabledModeSkills(catalog, id)).map(s => s.id), [`mode:${id}/glossary`]);
  assert.match((await loadModeSkillDocument(catalog, id, `mode:${id}/glossary`)).body, /Read the glossary/);
  await assert.rejects(loadModeSkillDocument(catalog, id, `mode:${id}/retired`), { errorCode: "MODE_SKILL_DISABLED" });
  assert.deepEqual(f.first.workflowInputs, {});
  assert.equal(await readFile(join(workspace, f.first.run.artifactPaths.notes), "utf8"), seed);
  await assert.rejects(f.write("inspect-with-resources"), { errorCode: "MODE_INSPECT_READ_ONLY" });
  await assert.rejects(f.complete({ notes: "Replacement" }), { errorCode: "MODE_ARTIFACT_UNKNOWN" });
  assert.equal((await f.complete()).status, "finished"); // Require/check the working file without declaring it as output.
  assert.equal((await f.settle()).run.state, "finished");
});

for (const storage of ["working", "snapshot"]) for (const gate of ["require", "check"]) {
  hostCase(`V: ${gate} whitespace-only ${storage} output without headings`, async ({ open }) => {
    const item = storage === "working" ? { path: "notes/{runId}/draft.md" } : { storage, path: scope.path };
    const f = await open({ draft: { ...inspect, output: "artifact:item", next: { onUnmet: "wait" },
      gates: [gate === "require" ? { require: "item" } : check("item")] } },
      { artifacts: { item } });
    const evaluated = await f.complete({ item: " \n" });
    assert.equal(evaluated.status, gate === "require" ? "finished" : "blocked");
    if (gate === "check") assert.match(evaluated.message, /artifact item is empty/);
    const settled = await f.settle();
    assert.equal(settled.continue, false);
    assert.equal(settled.run.state, gate === "require" ? "finished" : "waiting");
    assert.equal(settled.run.workflowDecision, undefined);
  });
}

hostCase("M: increasing an exhausted budget does not resolve manual Start", async ({ open, host, catalog }) => {
  const f = await open({ draft: { ...review, next: { onPass: { stage: "record", approval: "manual" } } },
    record: { ...work, inputs: ["approved:scope"] } }, { artifacts: { scope }, budget: { maxTurns: 1 } });
  assert.equal((await f.complete({ scope: "# Decision\nStop here." })).status, "awaiting_approval");
  const approved = await f.resolve((await f.settle()).run, "approve", 1);
  assert.equal(approved.continue, false);
  await assert.rejects(f.resolve(approved.run, "start", 1), { errorCode: "MODE_BUDGET_EXHAUSTED" });
  const updated = await host.call("modes.update", { ...f.key, expectedRevision: approved.run.revision, budget: { maxTurns: null, maxTokens: null } });
  assert.equal(updated.continue, false);
  assert.equal(updated.run.maxTurns, null);
  assert.equal((await catalog.snapshotFor(f.snapshot.id)).budget.maxTurns, 1);
  assert.deepEqual(updated.run.workflowDecision, { kind: "start", artifactId: "scope", artifactRevision: 1 });
  await f.claim(updated.run, "host", false);
  const started = await f.resolve(updated.run, "start", 1);
  assert.equal(started.continue, true);
  assert.equal((await f.claim(started.run, "approval")).run.roundsCompleted, 1);
  assert.equal((await f.settle()).run.state, "finished");
});

for (const reason of ["blocked", "error"]) {
  hostCase(`E: ${reason} is not a normal turn on the retry edge`, async ({ open }) => {
    const f = await open({ draft: { ...review, next: { onUnmet: "draft" } } }, { artifacts: { scope } });
    if (reason === "blocked") {
      const blocked = await f.complete(undefined, { status: "blocked", blockerReason: "Source unavailable",
        outcomes: [{ criterion: "Verify scope", outcome: "unverified", evidence: "No source" }], remainingWork: ["Obtain the source"] });
      assert.equal(blocked.status, "blocked");
    }
    const settled = await f.settle(reason === "blocked" ? {} : { outcome: "error", error: "Read interrupted" });
    assert.deepEqual([settled.continue, settled.run.state, settled.run.waitReason], [false, "waiting", reason]);
    assert.equal(settled.run.roundsCompleted, 0);
    assert.equal(settled.run.workflowDecision, undefined);
    await f.claim(settled.run, "host", false);
  });
}

hostCase("Ordered gates: approved snapshot and working output flow into a separately budgeted stage", async ({ open }) => {
  const f = await open({
    draft: { ...inspect, output: ["artifact:plan", "artifact:notes", "reply"], gates: [
      { id: "format", check: { name: "check:nonempty", artifact: "notes" } },
      { id: "review", approve: "plan" },
    ], next: { onPass: { all: "work" }, onUnmet: { format: "draft", review: "draft" } } },
    work: { ...work, inputs: ["request", "objective", { approved: "plan" }, { artifact: "notes" }],
      objective: "approved:plan", budget: { maxTurns: 2 }, output: "artifact:proof",
      gates: [{ id: "verified", check: { name: "check:nonempty", artifact: "proof" } }],
      next: { onPass: "finish", onUnmet: "work" } },
  }, { objective: "fromRequest", artifacts: { plan: { storage: "snapshot" }, notes: { storage: "working" }, proof: { storage: "working" } } });
  for (const revision of [1, 2]) {
    const plan = "# Approved scope " + revision;
    assert.equal((await f.complete({ plan, notes: "Supporting text" })).status, "awaiting_approval");
    const pending = await f.settle({ tokens: 3 });
    assert.equal(pending.continue, false);
    const decision = await f.resolve(pending.run, revision === 1 ? "reject" : "approve", revision);
    const claim = await f.claim(decision.run, "approval");
    if (revision === 1) {
      assert.equal(claim.run.stageId, "draft");
      assert.equal(claim.workflowInputs.approved, undefined);
      continue;
    }
    assert.equal(claim.run.input, plan);
    assert.equal(claim.workflowInputs.request, input);
    assert.equal(claim.workflowInputs.objective, plan);
    assert.equal(claim.workflowInputs.approved.plan.revision, 2);
    assert.equal(claim.workflowInputs.artifacts.notes, "Supporting text");
    assert.equal(claim.run.stageUsage.roundsCompleted, 0);
    const retry = await f.settle({ tokens: 7 });
    assert.equal(retry.continue, true);
    const next = await f.claim(retry.run);
    assert.equal(next.run.stageUsage.roundsCompleted, 1);
    assert.equal(next.run.stageUsage.tokensUsed, 7);
    assert.equal(next.run.stageUsage.arrival, "onUnmet");
    assert.deepEqual(next.workflowInputs.approved, claim.workflowInputs.approved);
    const last = await f.settle({ tokens: 5 });
    assert.equal(last.continue, false);
    assert.equal(last.run.state, "budget_exhausted");
  }
});

hostCase("ID routes: a passing gate short-circuits; a mixed aggregate never follows all-failed", async ({ open }) => {
  const f = await open({
    draft: { ...inspect, output: "artifact:plan", gates: [
      { id: "format", check: { name: "check:nonempty", artifact: "plan" } },
      { id: "review", approve: "plan" },
    ], next: { onPass: { all: "work" }, onUnmet: { all: "draft" } } },
    work,
  }, { artifacts: { plan: {storage: "snapshot"} } });
  await f.complete({ plan: "Review this revision" });
  const pending = await f.settle();
  assert.equal(pending.run.workflowDecision.kind, "approval");
  const mixed = await f.resolve(pending.run, "reject", 1);
  assert.equal(mixed.continue, false);
  assert.ok(["finished", "stopped"].includes(mixed.run.state));
});

hostCase("An individual pass routes before later approval without granting the snapshot", async ({ open }) => {
  const f = await open({
    draft: { ...inspect, output: "artifact:plan", gates: [
      { id: "format", check: { name: "check:nonempty", artifact: "plan" } },
      { id: "review", approve: "plan" },
    ], next: { onPass: { format: "work" }, onUnmet: { all: "draft" } } },
    work,
  }, { artifacts: { plan: {storage: "snapshot"} } });
  await f.complete({ plan: "Candidate" });
  const settled = await f.settle();
  assert.equal(settled.run.stageId, "work");
  assert.equal(settled.run.workflowDecision, undefined);
  assert.equal((await f.claim(settled.run)).workflowInputs.approved, undefined);
});

for (const decision of ["approve", "reject"]) {
  hostCase("A failed check without an ID route still reaches approval: " + decision, async ({ open }) => {
    const f = await open({ draft: { ...inspect, output: "artifact:scope",
      gates: [{ id: "headings", require: "scope" }, { id: "review", approve: "scope" }],
      next: { onPass: "work", onUnmet: { all: "draft" } } }, work }, { artifacts: { scope } });
    assert.equal((await f.complete({ scope: "No required heading" })).status, "awaiting_approval");
    const waiting = await f.settle();
    assert.equal(waiting.continue, false);
    const outcome = await f.resolve(waiting.run, decision, 1);
    assert.equal(outcome.continue, decision === "reject");
    assert.equal(outcome.run.state, decision === "reject" ? "running" : "finished");
    assert.equal(outcome.run.stageId, "draft");
  });
}

hostCase("Entry objective and inputs see the same seeded working file", async ({ open, modes, workspace }) => {
  const template = "templates/scope.md";
  const text = "# Delivery scope";
  const dir = join(modes, "matrix-case");
  await mkdir(join(dir, "templates"), { recursive: true });
  await writeFile(join(dir, template), text);
  const f = await open({ draft: { ...inspect, objective: "artifact:notes",
    inputs: ["objective", "request", "artifact:notes"], output: "reply" } },
  { artifacts: { notes: { storage: "working", template } } });
  assert.deepEqual(f.first.workflowInputs, { objective: text, request: input, artifacts: { notes: text } });
  assert.equal(await readFile(join(workspace, f.first.run.artifactPaths.notes), "utf8"), text);
});

for (const lastDecision of ["approve", "reject"]) {
  hostCase("Plan stops for clarification and limits drafting only: " + lastDecision, async ({ open }) => {
    const { stages, artifacts, prompts } = parse(modeRecipeSource("plan", { id: "matrix-case", label: "Plan" }));
    const f = await open(stages, { artifacts, prompts });
    const plain = await f.settle({ tokens: 5 });
    assert.equal(plain.continue, false);
    assert.deepEqual([plain.run.state, plain.run.waitReason, plain.run.roundsCompleted], ["waiting", "turn_end", 0]);
    await f.claim(plain.run, "host", false);
    await f.claim(plain.run, "user");
    for (let revision = 1; revision <= 5; revision++) {
      const plan = "# Plan " + revision;
      assert.equal((await f.complete({ plan })).status, "awaiting_approval");
      const pending = await f.settle();
      assert.equal(pending.run.stageUsage.maxTurns, 5);
      assert.equal(pending.run.maxTurns, null);
      const result = await f.resolve(pending.run, revision < 5 ? "reject" : lastDecision, revision);
      if (revision < 5) {
        assert.equal(result.run.stageId, "draft");
        assert.equal(result.continue, true);
        await f.claim(result.run, "approval");
      } else if (lastDecision === "reject") {
        assert.equal(result.run.state, "budget_exhausted");
        assert.equal(result.continue, false);
        await f.claim(result.run, "host", false);
      } else {
        assert.equal(result.continue, true);
        const implementation = await f.claim(result.run, "approval");
        assert.equal(implementation.run.stageId, "implement");
        assert.equal(implementation.run.stageUsage.maxTurns, null);
        assert.equal(implementation.workflowInputs.approved.plan.content, plan);
        assert.equal((await f.settle()).run.state, "finished");
      }
    }
  });
}
