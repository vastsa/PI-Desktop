import type { BUILTIN_MODE_IDS } from "./mode-definition.js";

type Recipe = (typeof BUILTIN_MODE_IDS)[number] | "blank";

// Keep the editable YAML, not an inferred mode kind, as the source of stage behavior.
const bodies: Record<Recipe, string> = {
  agent: `ui: {icon: terminal, overlays: [todo, background]}
entry: work
stages:
  work:
    permission: work
    prompt: [agent-1]
prompts:
  agent-1: 完成用户请求，说明实际结果和验证情况。
`,
  plan: `ui: {icon: clipboard, overlays: [todo, background]}
entry: draft
artifacts:
  plan: {storage: snapshot, path: 'plans/{runId}/{revision}.md'}
stages:
  draft:
    permission: inspect
    prompt: [plan-1]
    output: artifact:plan
    gates: [{approve: plan}]
    next:
      onPass: {stage: implement, approval: manual}
      onUnmet: {stage: draft, approval: none}
  implement:
    permission: work
    inputs: [request, 'approved:plan']
    prompt: [plan-2]
prompts:
  plan-1: 只读调查，提交完整方案、风险和验收步骤。
  plan-2: 仅实施获批版本；变更范围时停止并请求重新确认。
`,
  goal: `ui: {icon: target, overlays: [goal, todo, background]}
entry: work
objective: fromRequest
budget: {maxTurns: 20, maxTokens: null}
artifacts:
  evidence: {path: 'reports/{runId}/evidence.md', headings: [目标, 证据]}
stages:
  work:
    permission: work
    inputs: [objective, history]
    prompt: [goal-1]
    guidance: {firstTurn: goal-start, hasHistory: goal-review, lastTurn: goal-final}
    output: ['artifact:evidence', history]
    gates: [{require: evidence}]
    next:
      onPass: finish
      onUnmet: {stage: work, approval: none}
prompts:
  goal-1: 用新鲜证据核对原始要求。按需规划并逐项验证，待办勾选不算完成证据。普通进度直接回复；全部满足时才提交完成报告，没有可继续的授权工作时才报告阻塞。
  goal-start: 先明确验收标准；复杂目标拆成可验证的步骤，简单任务直接执行。
  goal-review: 复查上一轮交接中的证据，再决定下一步。
  goal-final: 这是预算内的最后一轮；优先验证尚未满足的要求，不把预算用尽当作完成。
`,
  blank: `ui: {icon: workflow, overlays: []}
entry: inspect
stages:
  inspect:
    permission: inspect
    prompt: [instructions]
prompts:
  instructions: Inspect the relevant material and report findings with their sources.
`,
};

export function modeRecipeSource(recipe: Recipe, metadata: { id: string; label: string; description?: string }): string {
  const header = ["version: 1", `id: ${JSON.stringify(metadata.id)}`, `label: ${JSON.stringify(metadata.label)}`];
  if (metadata.description) header.push(`description: ${JSON.stringify(metadata.description)}`);
  return `${header.join("\n")}\n${bodies[recipe]}`;
}
