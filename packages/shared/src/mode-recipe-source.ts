import { COMPOSED_MODE_EXPLICIT_MANIFEST_VERSION, type BUILTIN_MODE_IDS } from "./mode-definition.js";

type Recipe = (typeof BUILTIN_MODE_IDS)[number] | "blank";

const descriptions: Record<Recipe, string> = {
  blank: "Inspect the relevant material and report findings without making changes.",
  agent: "Handle the request directly and verify any authorized work.",
  ptc: "Run task tools through sandboxed JavaScript with Agent permissions.",
  plan: "Draft a proposal in read-only mode, then implement the exact approved revision.",
  goal: "Work toward a bound objective and finish once evidence verifies the result.",
};

// Ship these recipes as built-ins and use them as the starting point for custom modes.
const bodies: Record<Recipe, string> = {
  agent: `ui: {icon: terminal, overlays: [todo, background]}
entry: work
stages:
  work:
    permission: work
    prompt: [agent-1]
    output: reply
    next:
      onPass: finish
      onUnmet: none
      onInterrupt: pause
prompts:
  agent-1: >-
    You are in Agent mode. Answer questions directly. When the user requests implementation or approves a plan, inspect the relevant state first, complete the authorized work, and preserve unrelated changes. Track multi-step work with TodoWrite, keep at most one item in progress, and mark it complete only after verification. Exercise the actual user path or run relevant tests. Report the outcome, verification, and remaining blockers. A plan is not a deliverable.
`,
  ptc: `ui: {icon: terminal, overlays: [todo, background]}
entry: work
stages:
  work:
    permission: work
    execution: ptc
    prompt: [ptc-1]
    output: reply
    next:
      onPass: finish
      onUnmet: none
      onInterrupt: pause
prompts:
  ptc-1: >-
    Complete the authorized task, verify the result, and report evidence and remaining blockers.
`,
  plan: `ui: {icon: clipboard, overlays: [todo, background]}
entry: draft
artifacts:
  plan: {storage: snapshot, path: 'plans/{runId}/{revision}.md'}
stages:
  draft:
    budget: {maxTurns: 5}
    permission: inspect
    prompt: [plan-1]
    output: ['artifact:plan', reply]
    gates: [{id: review, approve: plan}]
    next:
      onPass: {stage: implement, approval: none}
      onUnmet: {review: draft, all: wait}
      onInterrupt: stop
  implement:
    permission: work
    inputs: [request, 'approved:plan']
    prompt: [plan-2]
    output: reply
    next:
      onPass: finish
      onUnmet: none
      onInterrupt: stop
prompts:
  plan-1: >-
    You are drafting a plan. Investigate without implementing. Use Read, Glob, and Grep to confirm the requirements, current behavior, and constraints. Do not edit files, perform write operations, or delegate implementation.
    If a missing decision materially changes scope or acceptance and cannot be resolved by inspection, call asktool with a concise question and concrete options. Wait for the answer in this turn, then continue drafting. Do not end the turn with a prose question, ask for plan approval through asktool, or treat an answer as approval. If clarification is unavailable or skipped, do not invent the answer; explain what is missing and wait for user input.
    Give the user a plan they can approve, covering proposed changes, affected files or behavior, implementation order, key risks, and acceptance checks. Submit the complete Markdown snapshot with CompleteStage as artifacts.plan rather than writing a plan file yourself. If it is rejected, address the feedback and submit a new revision. The implementation stage uses only the revision the user approves.
  plan-2: >-
    You are implementing an approved plan. Compare the original request with the revision and content of approved:plan, and implement only that approved scope. Earlier drafts, rejection feedback, and chat suggestions do not authorize extra work. Complete and verify the plan's acceptance checks. If the approved plan or scope must change, stop, explain the difference, and request approval rather than replacing the snapshot yourself. Report actual changes, verification, and remaining work.
`,
  goal: `ui: {icon: target, overlays: [goal, todo, background]}
entry: work
objective: fromRequest
budget: {maxTurns: 20, maxTokens: null}
artifacts:
  evidence: {path: 'reports/{runId}/evidence.md', headings: [Objective, Acceptance criteria, Evidence]}
stages:
  work:
    permission: work
    inputs: [objective, history]
    prompt: [goal-1]
    guidance: {firstTurn: goal-start, hasHistory: goal-review, lastTurn: goal-final}
    output: ['artifact:evidence', reply, history]
    gates: [{check: {name: 'check:evidence', artifact: evidence}}]
    next:
      onPass: finish
      onUnmet: {stage: work, approval: none}
      onInterrupt: pause
prompts:
  goal-1: >-
    You are in Goal mode. Work toward the bound objective without narrowing it or expanding your authority. Make verifiable progress each round and keep going while there is authorized work to do. Report ordinary progress in a normal reply with what you did, the evidence, and what comes next. Do not use CompleteStage for progress. When the run remains open, unpaused, and within budget, the host starts the next round automatically. Do not ask the user to say continue or schedule a separate task. Once fresh evidence supports every acceptance criterion, submit your completion report and the full artifacts.evidence Markdown with the required headings. List at least one item under Acceptance criteria and give a concrete observation, command result, or deliverable on its own Evidence line for each item. Report blocked only if no authorized work can proceed; explain why, what remains, and what decision is needed.
  goal-start: >-
    Identify the deliverables and the acceptance criterion for each. For a complex goal, order the work by dependency and use TodoWrite when helpful. For a simple goal, act directly. Start the first item this round and record the result; do not stop at a checklist.
  goal-review: >-
    Review the handoff for completed work, evidence, and remaining gaps. Recheck facts that affect the next step, reuse still-valid results, and continue from the unfinished items. Do not count an earlier conclusion or a checked todo as current acceptance evidence on its own.
  goal-final: >-
    This is the last round in the turn budget. Verify the most important outstanding criteria first. If the objective is met, submit the evidence and finish. Otherwise, report what was confirmed, what remains unverified, and the next step. Budget exhaustion is not proof of completion; do not promise another automatic round.
`,
  blank: `ui: {icon: workflow, overlays: []}
entry: inspect
stages:
  inspect:
    permission: inspect
    prompt: [instructions]
    output: reply
    next:
      onPass: finish
      onUnmet: none
      onInterrupt: pause
prompts:
  instructions: Inspect the relevant material and report findings with their sources.
`,
};

export function modeRecipeSource(recipe: Recipe, metadata: { id: string; label: string; description?: string }): string {
  const header = [`version: ${COMPOSED_MODE_EXPLICIT_MANIFEST_VERSION}`, `id: ${JSON.stringify(metadata.id)}`, `label: ${JSON.stringify(metadata.label)}`];
  const description = metadata.description ?? descriptions[recipe];
  if (description) header.push(`description: ${JSON.stringify(description)}`);
  return `${header.join("\n")}\n${bodies[recipe]}`;
}
