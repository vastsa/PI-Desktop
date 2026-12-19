#!/usr/bin/env node
/** Offline v2 authoring → snapshot → real Host RPC acceptance. */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { register } from "node:module";
import { join } from "node:path";
import { withScenario } from "./e2e/fixture.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";
import { beginTurn, createSession, endTurn } from "./e2e/session.mjs";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService } = await import("../apps/desktop/electron/main/runtime/mode-catalog.ts");
const { modeCompositionRecipe } = await import("./e2e/fixtures/mode-composition-recipes.mjs");
const root = process.env.PI_SCRATCH_DIR;
assert.ok(root, "PI_SCRATCH_DIR is required");
const temp = join(root, "mode-composition-e2e");
await mkdir(temp, { recursive: true });

await withScenario("mode-composition", async ({ host, workspace, scenarioRoot }) => {
  const catalog = createModeCatalogService({ dir: join(scenarioRoot, "modes") });
  const input = "Deliver against the stated objective";
  async function open(recipe) {
    const id = `offline-${recipe}`;
    const contents = modeCompositionRecipe(recipe, id);
    const saved = await catalog.writeBundle(id, contents);
    assert.equal(saved.modes.find((mode) => mode.id === id)?.available, true, JSON.stringify(saved.diagnostics));
    const definition = await catalog.definition(id);
    assert.equal(definition.version, 2);
    const copyId = id + "-copy";
    await catalog.copy(id, copyId);
    const copied = await catalog.definition(copyId);
    assert.equal(copied.id, copyId);
    const execution = ({ id: _id, label: _label, ...other }) => other;
    assert.deepEqual(execution(copied), execution(definition));
    assert.deepEqual(await catalog.readBundle(id), contents);
    const { id: sessionId } = await createSession(host, workspace, id);
    await host.call("session.configure", { id: sessionId, mode: id, modeSnapshot: definition, permissionMode: "auto" });
    const turnId = await beginTurn(host, sessionId);
    const claim = await host.call("modes.start", { sessionId, turnId, input });
    assert.equal(claim.claimed, true);
    return { sessionId, turnId, runId: claim.run.id, claim };
  }
  async function finish(flow, handoff) {
    await endTurn(host, flow.turnId);
    return host.call("modes.settleTurn", { sessionId: flow.sessionId, runId: flow.runId,
      turnId: flow.turnId, outcome: "completed", handoff });
  }
  async function next(flow, run, origin = "host") {
    const turnId = await beginTurn(host, flow.sessionId);
    const claim = await host.call("modes.claimTurn", { sessionId: flow.sessionId, runId: flow.runId,
      turnId, expectedRevision: run.revision, origin });
    assert.equal(claim.claimed, true);
    assert.notEqual(turnId, flow.turnId);
    return { ...flow, turnId, claim };
  }
  async function submit(flow, id, content) {
    return host.call("modes.completeStage", { sessionId: flow.sessionId, runId: flow.runId, turnId: flow.turnId,
      input, summary: "Reviewed evidence", artifacts: { [id]: content } });
  }
  async function decide(flow, run, action, artifactRevision, feedback) {
    return host.call("modes.resolve", { sessionId: flow.sessionId, runId: flow.runId,
      expectedRevision: run.revision, action, artifactRevision, feedback });
  }

  const agent = await open("agent");
  const direct = await finish(agent);
  assert.equal(direct.run.state, "finished");
  assert.equal(direct.continue, false);
  assert.equal(direct.run.roundsCompleted, 1);
  console.log("PASS Agent template → one completed turn");

  let plan = await open("plan");
  await assert.rejects(host.call("tools.execute", { sessionId: plan.sessionId, turnId: plan.turnId,
    toolCallId: "inspect-write", toolName: "Write", mode: "agent", args: { path: "inspect-denied.txt", content: "test" } }),
  (error) => error.errorCode === "MODE_INSPECT_READ_ONLY");
  const proposed = await submit(plan, "plan", "Revision one");
  assert.equal(proposed.status, "awaiting_approval");
  const firstReview = (await finish(plan)).run;
  const feedback = "Keep the scope local and add verification steps.";
  await assert.rejects(decide(plan, firstReview, "approve", 1, feedback), (error) => error.errorCode === "MODE_INVALID_ARGUMENT");
  await assert.rejects(decide(plan, firstReview, "reject", 1, "界".repeat(1366)), (error) => error.errorCode === "MODE_INVALID_ARGUMENT");
  await assert.rejects(decide(plan, firstReview, "reject", 2, feedback), (error) => error.errorCode === "MODE_ARTIFACT_REVISION_CONFLICT");
  const rejected = await decide(plan, firstReview, "reject", 1, feedback);
  assert.equal(rejected.run.revisionContext, undefined);
  assert.equal(rejected.continue, true);
  plan = await next(plan, rejected.run, "approval");
  assert.deepEqual(plan.claim.workflowInputs.revisionContext, {
    artifact: { artifactId: "plan", revision: 1, content: "Revision one" }, feedback,
  });
  assert.equal(plan.claim.workflowInputs.approved, undefined);
  const exact = "Revision two: chosen scope\n";
  await submit(plan, "plan", exact);
  const pending = (await finish(plan)).run;
  const reviewed = await host.call("modes.reviewArtifact", { sessionId: plan.sessionId, runId: plan.runId, artifactRevision: 2 });
  assert.equal(reviewed.artifact.content, exact);
  await assert.rejects(decide(plan, pending, "approve", 1), (error) => error.errorCode === "MODE_ARTIFACT_REVISION_CONFLICT");
  const approved = await decide(plan, pending, "approve", 2);
  assert.equal(approved.continue, true);
  assert.equal(approved.run.workflowDecision, undefined);
  const work = await next(plan, approved.run, "approval");
  assert.equal(work.claim.workflowInputs.revisionContext, undefined);
  assert.equal(work.claim.workflowInputs.approved.plan.content, exact);
  assert.equal((await finish(work)).run.roundsCompleted, 3);
  console.log("PASS Plan → reject r1 → approve r2 → implement without separate Start");

  let goal = await open("goal");
  assert.equal((await submit(goal, "evidence", "missing headings")).status, "goto");
  goal = await next(goal, (await finish(goal)).run);
  assert.equal(goal.claim.run.id, goal.runId);
  assert.deepEqual(goal.claim.workflowInputs.history, ["Reviewed evidence"]);
  assert.equal((await submit(goal, "evidence", "# Objective\nDeliver\n# Acceptance criteria\n- Deliverable is verified\n# Evidence\nVerified\n")).status, "finished");
  await finish(goal);
  console.log("PASS Goal → failed Host gate → same run and new turn → verified output");

  let review = await open("review");
  const inspected = await finish(review, "Finding from first turn");
  review = await next(review, inspected.run);
  assert.deepEqual(review.claim.workflowInputs.history, ["Finding from first turn"]);
  const exhausted = await finish(review);
  assert.equal(exhausted.continue, false);
  assert.equal(exhausted.run.state, "budget_exhausted");
  console.log("PASS Read-only review → handoff and finite shared budget");

  let delivery = await open("delivery");
  await submit(delivery, "plan", "Initial delivery design");
  const reviseDelivery = await decide(delivery, (await finish(delivery)).run, "reject", 1);
  delivery = await next(delivery, reviseDelivery.run, "approval");
  const deliveryScope = "Approved revision two, exact delivery scope";
  await submit(delivery, "plan", deliveryScope);
  const approvedDelivery = await decide(delivery, (await finish(delivery)).run, "approve", 2);
  assert.equal(approvedDelivery.continue, false);
  assert.deepEqual(approvedDelivery.run.workflowDecision, { kind: "start", artifactId: "plan", artifactRevision: 2 });
  await assert.rejects(decide(delivery, approvedDelivery.run, "start"), { errorCode: "MODE_ARTIFACT_REVISION_CONFLICT" });
  await assert.rejects(decide(delivery, approvedDelivery.run, "start", 1), { errorCode: "MODE_ARTIFACT_REVISION_CONFLICT" });
  const startDelivery = await decide(delivery, approvedDelivery.run, "start", 2);
  assert.equal(startDelivery.continue, true);
  delivery = await next(delivery, startDelivery.run, "approval");
  const approvedScope = { artifactId: "plan", revision: 2, content: deliveryScope };
  assert.deepEqual(delivery.claim.workflowInputs.approved.plan, approvedScope);
  assert.equal((await submit(delivery, "proof", "not yet")).status, "goto");
  const retryDelivery = await finish(delivery);
  assert.equal(retryDelivery.continue, true);
  assert.equal(retryDelivery.run.id, delivery.runId);
  assert.equal(retryDelivery.run.workflowDecision, undefined);
  delivery = await next(delivery, retryDelivery.run);
  assert.deepEqual(delivery.claim.workflowInputs.approved.plan, approvedScope);
  assert.equal(delivery.claim.workflowInputs.objective, input);
  assert.equal((await submit(delivery, "proof", "# Proof\nVerified\n")).status, "finished");
  assert.equal((await finish(delivery)).run.roundsCompleted, 4);
  console.log("PASS Delivery → reject r1 → approve and start r2 → evidence retry using r2 without reapproval");
}, resolveHostBinary(), temp);
