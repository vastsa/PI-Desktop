#!/usr/bin/env node
/** Production scheduler against a real isolated Host; only turn admission is controlled. */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { register } from "node:module";
import { withScenario } from "./e2e/fixture.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";
import { beginTurn, createSession, endTurn } from "./e2e/session.mjs";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createGoalResumptions } = await import("../apps/desktop/electron/main/runtime/goal-resumptions.ts");
const scratch = process.env.PI_SCRATCH_DIR;
assert.ok(scratch, "PI_SCRATCH_DIR is required");
const temp = join(scratch, "goal-resume-cleanup");
await mkdir(temp, { recursive: true });

const goalDefinition = {
  version: 1, id: "goal", label: "Goal", description: "", permission: "agent",
  prompt: "", source: "builtin", artifacts: [],
  budget: { maxTurns: 20, maxTokens: null }, returnTo: "agent",
  stages: [{ id: "work", permission: "agent", loop: true, exit: [] }],
};

for (const action of ["edit", "pause", "replace"]) {
  await withScenario(action, async ({ host, workspace }) => {
    const { id: sessionId } = await createSession(host, workspace, "Goal cleanup");
    await host.call("session.configure", {
      id: sessionId, mode: "goal", modeSnapshot: goalDefinition, permissionMode: "auto",
    });
    const seedTurn = await beginTurn(host, sessionId);
    const seed = await host.call("modes.start", { sessionId, input: "Wait", turnId: seedTurn });
    assert.equal(seed.claimed, true);
    const runId = seed.run.id;
    await host.call("goals.start", { sessionId, objective: "Wait for build" });
    await host.call("goals.checkpoint", { sessionId, runId, turnId: seedTurn, resumeInMinutes: 1 });
    await host.call("modes.settleTurn", {
      sessionId, runId, turnId: seedTurn, tokens: 1, outcome: "completed",
    });
    await endTurn(host, seedTurn);
    const { goal: original } = await host.call("goals.setNextDue", { sessionId, nextDueAt: 1 });
    assert.ok(original.dueId);

    let dispatches = 0;
    const createRunner = (mutate) => createGoalResumptions({
      getHost: () => host,
      startContinuation: async () => {
        const { run } = await host.call("modes.get", { sessionId });
        const turnId = await beginTurn(host, sessionId);
        const claim = await host.call("modes.claimTurn", {
          sessionId, runId, turnId, expectedRevision: run.revision, origin: "host",
        });
        assert.equal(claim.claimed, true);
        dispatches++;
        if (mutate) await mutate();
      },
      report: (error) => { throw error; },
      isQuitting: () => false,
    });

    await createRunner(async () => {
      if (action === "edit") {
        const { goal } = await host.call("goals.update", {
          sessionId, expectedRevision: original.revision, objective: "Edited", maxTurns: 50,
        });
        assert.equal(goal.dueId, original.dueId);
      } else if (action === "pause") {
        await host.call("goals.setStatus", {
          sessionId, expectedRevision: original.revision, status: "paused",
        });
      } else {
        const { goal } = await host.call("goals.setNextDue", { sessionId, nextDueAt: 1 });
        assert.equal(goal.lastRunId, original.lastRunId);
        assert.equal(goal.revision, original.revision);
        assert.notEqual(goal.dueId, original.dueId);
      }
    }).tick();
    assert.equal(dispatches, 1);
    const { goal } = await host.call("goals.get", { sessionId });
    if (action === "replace") {
      assert.equal(goal.nextDueAt, 1);
      assert.notEqual(goal.dueId, original.dueId);
      await host.restart();
      const { goal: recovered } = await host.call("goals.get", { sessionId });
      assert.equal(recovered.dueId, goal.dueId);
      await createRunner().tick();
      assert.equal(dispatches, 2, "the genuine replacement is still eligible");
      assert.equal((await host.call("goals.get", { sessionId })).goal.nextDueAt, null);
      return;
    }
    assert.equal(goal.nextDueAt, null);
    assert.equal(goal.dueId, null);
    await host.restart();
    await createRunner().tick();
    assert.equal(dispatches, 1);
    const { goal: recovered } = await host.call("goals.get", { sessionId });
    assert.equal(recovered.status, "paused");
    assert.equal(recovered.nextDueAt, null);
    if (action === "edit") {
      assert.equal(recovered.objective, "Edited");
      assert.equal(recovered.maxTurns, 50);
    }
  }, resolveHostBinary(), temp);
  console.log(`PASS accepted Goal cleanup: ${action}`);
}
