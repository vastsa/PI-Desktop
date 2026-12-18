import assert from "node:assert/strict";

export const workflowRequest = "Verify the offline marker <fixture-2701>.";

const request = { request: workflowRequest };
const objective = { objective: workflowRequest };
const feedback = "Keep the approved scope local and add verification steps.";
const draft = (content, summary) => ({ summary, artifacts: { plan: content } });

async function approveRevisionTwo(flow, { origin = "user", manualStart = false } = {}) {
  const r1 = "Revision one: broad scope";
  const r2 = "Revision two: only the chosen scope\n";
  const pending = await flow.turn({ stage: "draft", origin, inputs: request, inspect: true,
    completion: draft(r1, "First proposal is ready for review."), outcome: "awaiting_approval" });
  const { kind, artifactId, artifactRevision, expiresAtMs } = pending.run.workflowDecision;
  assert.deepEqual({ kind, artifactId, artifactRevision }, { kind: "approval", artifactId: "plan", artifactRevision: 1 });
  assert.ok(Number.isSafeInteger(expiresAtMs) && expiresAtMs > 0);
  assert.equal((await flow.review(pending.run, 1)).content, r1);
  await assert.rejects(flow.decide(pending.run, "approve", 2), { errorCode: "MODE_ARTIFACT_REVISION_CONFLICT" });
  assert.equal((await flow.decide(pending.run, "reject", 1, feedback)).continue, true);
  const revised = await flow.turn({ stage: "draft", origin: "approval", inspect: true,
    inputs: { ...request, revisionContext: { artifact: { artifactId: "plan", revision: 1, content: r1 }, feedback } },
    completion: draft(r2, "Revised proposal is ready for review."), outcome: "awaiting_approval" });
  assert.equal((await flow.review(revised.run, 2)).content, r2);
  const approved = await flow.decide(revised.run, "approve", 2);
  assert.equal(approved.run.stageId, "implement");
  if (manualStart) {
    assert.equal(approved.continue, false, "manual start still requires a second action");
    assert.deepEqual(approved.run.workflowDecision, { kind: "start", artifactId: "plan", artifactRevision: 2 });
    await assert.rejects(flow.decide(approved.run, "start", 1), { errorCode: "MODE_ARTIFACT_REVISION_CONFLICT" });
    assert.equal((await flow.decide(approved.run, "start", 2)).continue, true);
  } else {
    assert.equal(approved.continue, true, "default Plan schedules work on approval");
    assert.equal(approved.run.workflowDecision, undefined, "default Plan has no separate Start decision");
  }
  return { plan: { artifactId: "plan", revision: 2, content: r2 } };
}

function assertFinished(settlement, rounds) {
  assert.equal(settlement.run.state, "finished");
  assert.equal(settlement.continue, false);
  assert.equal(settlement.run.roundsCompleted, rounds);
}

export const compositionScenarios = {
  async agent(flow) {
    assertFinished(await flow.turn({ stage: "work", inputs: request, reply: "Offline marker verified." }), 1);
  },
  async plan(flow) {
    const retry = await flow.turn({ stage: "draft", inputs: request, inspect: true, reply: "Still drafting the proposal." });
    assert.equal(retry.continue, false);
    assert.equal(retry.run.state, "waiting");
    assert.equal(retry.run.roundsCompleted, 0, "waiting for input is not a workflow verdict");
    assert.equal(retry.run.workflowDecision, undefined, "a reply without a proposal is not reviewable");
    const approved = await approveRevisionTwo(flow);
    assertFinished(await flow.turn({ stage: "implement", origin: "approval", inputs: { ...request, approved },
      reply: "Implemented the approved scope." }), 3);
  },
  async goal(flow) {
    const artifact = "evidence";
    const progress = "Collected the first observation; verification is not finished.";
    const ordinary = await flow.turn({ stage: "work", inputs: objective, reply: progress, handoff: progress });
    assert.equal(ordinary.continue, true, "onUnmet retries even without CompleteStage");
    assert.equal(ordinary.run.roundsCompleted, 1);
    const reply = "Verification found missing evidence headings.";
    const summary = "Evidence was checked.";
    const unmet = await flow.turn({ stage: "work", origin: "host", inputs: { ...objective, history: [progress] }, reply,
      completion: { summary, artifacts: { [artifact]: "Missing headings" } }, outcome: "goto",
      handoff: reply });
    assert.equal(unmet.continue, true);
    const finished = await flow.turn({ stage: "work", origin: "host", inputs: { ...objective, history: [progress, summary] },
      completion: { summary: "Evidence accepted.", artifacts: { [artifact]: "# Objective\nVerify\n# Acceptance criteria\n- Deliverable is verified\n# Evidence\nChecked\n" } },
      outcome: "finished", acceptSummary: true });
    assertFinished(finished, 3);
  },
  async review(flow) {
    const reply = "First inspection found the marker.";
    assert.equal((await flow.turn({ stage: "inspect", inputs: objective, inspect: true, reply, handoff: reply })).continue, true);
    const final = "Second inspection checked the finding.";
    const exhausted = await flow.turn({ stage: "inspect", origin: "host", inspect: true,
      inputs: { ...objective, history: [reply] }, reply: final, handoff: final });
    assert.equal(exhausted.run.state, "budget_exhausted");
    assert.equal(exhausted.continue, false);
    assert.equal(exhausted.run.roundsCompleted, 2);
  },
  async delivery(flow) {
    const approved = await approveRevisionTwo(flow, { manualStart: true });
    const reply = "Delivery proof lacks the required heading.";
    const summary = "Proof was submitted.";
    const retry = await flow.turn({ stage: "implement", origin: "approval", inputs: { ...objective, approved }, reply,
      completion: { summary, artifacts: { proof: "Not enough evidence" } }, outcome: "goto", handoff: reply });
    assert.equal(retry.continue, true);
    assert.equal(retry.run.workflowDecision, undefined, "an evidence retry does not ask for approval again");
    assertFinished(await flow.turn({ stage: "implement", origin: "host", inputs: { ...objective, approved, history: [summary] },
      completion: { summary: "Delivery proof accepted.", artifacts: { proof: "# Proof\nVerified\n" } },
      outcome: "finished", acceptSummary: true }), 4);
  },
};
