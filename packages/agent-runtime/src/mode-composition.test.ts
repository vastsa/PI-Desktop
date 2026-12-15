import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { MODE_LIMITS, modeRecipeSource } from "@pi-desktop/shared";
import { builtinModeSource, loadModeDefinitions } from "./mode-definitions.js";
import { parseModeBundle, readModeBundleReferences, renameModeBundle } from "./mode-definitions-bundle.js";
import { parseStrictModeYaml } from "./mode-yaml.js";
import { parseModeLaunchParams, parseModePromptTurn } from "./modes/mode-params.js";
import { composeModeInstructions } from "./modes/stage-brief.js";
import { RuntimeModeState } from "./modes/mode-state.js";

const agent = `version: 1
id: direct-agent
ui: {icon: terminal}
entry: work
stages:
  work:
    permission: work
    prompt: Complete the request and reply.
`;

const plan = `version: 1
id: reviewed-change
ui: {icon: clipboard}
entry: draft
artifacts:
  plan: {storage: snapshot, path: 'plans/{runId}/{revision}.md'}
stages:
  implement:
    permission: work
    prompt: Implement only the approved snapshot.
    inputs: [request, 'approved:plan']
  draft:
    permission: inspect
    prompt: Inspect the workspace and submit a plan.
    output: artifact:plan
    gates: [{approve: plan}]
    next:
      onPass: {stage: implement, approval: manual}
      onUnmet: {stage: draft, approval: none}
`;

const goal = `version: 1
id: evidence-task
ui: {icon: target, overlays: [goal, todo, background]}
entry: work
objective: fromRequest
budget: {maxTurns: 20, maxTokens: null}
artifacts:
  evidence: {path: 'reports/{runId}/evidence.md', headings: [Objective, Evidence]}
stages:
  work:
    permission: work
    inputs: [objective, history]
    prompt: Verify the objective against fresh evidence.
    guidance: [plan, review, completionAudit, blockerAudit]
    output: ['artifact:evidence', history]
    gates: [{require: evidence}, {check: {name: 'artifact:nonempty', artifact: evidence}}]
    next:
      onPass: finish
      onUnmet: {stage: work, approval: none}
`;

const review = `version: 1
id: evidence-review
ui: {icon: search}
entry: inspect-evidence
objective: fromRequest
budget: {maxTurns: 4}
stages:
  inspect-evidence:
    permission: inspect
    inputs: [objective, history]
    prompt: Review existing evidence without changing the workspace.
    guidance: [review, completionAudit]
    output: [reply, history]
    repeat: whileIncomplete
    roundReplyFallback: false
`;

const delivery = `version: 1
id: approved-delivery
ui: {icon: clipboard, overlays: []}
entry: propose
objective: fromRequest
budget: {maxTurns: 12}
artifacts:
  design: {storage: snapshot, path: 'proposals/{runId}/{revision}.md'}
  proof: {path: 'delivery/{runId}/proof.md', headings: [Scope, Verification]}
stages:
  propose:
    permission: inspect
    inputs: [objective]
    prompt: Define the scope and submit the design.
    output: artifact:design
    gates: [{approve: design}]
    next: deliver
  deliver:
    permission: work
    inputs: [objective, 'approved:design', history]
    prompt: Work inside the approved scope and verify the result.
    guidance: [plan, review, completionAudit, blockerAudit]
    output: ['artifact:proof', history]
    gates: [{require: proof}]
    repeat: whileIncomplete
`;

function parse(source: string) {
  const references = readModeBundleReferences(source);
  if (!references.ok) return references;
  return parseModeBundle({
    ...references, source: "user", subagents: [],
    prompt: references.references.promptFile ? { path: references.references.promptFile, text: "General instructions." } : undefined,
  });
}

function load(source: string) {
  const parsed = parse(source);
  if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
  return parsed.definition;
}

describe("composable mode manifests", () => {
  it.each([
    [agent, "work", "agent", null], [plan, "draft", "contract", null], [goal, "work", "agent", 20],
    [review, "inspect-evidence", "contract", 4], [delivery, "propose", "contract", 12],
  ] as const)("compiles recipe %# through the bundle entry point", (source, entry, permission, budget) => {
    const definition = load(source);
    expect(definition.version).toBe(2);
    expect(definition.composition?.entry).toBe(entry);
    expect(definition.stages.find((stage) => stage.id === entry)?.permission).toBe(permission);
    expect(definition.budget).toEqual({ maxTurns: budget, maxTokens: null });
    expect(load(renameModeBundle(source, "copied-recipe")).stages).toEqual(definition.stages);
  });

  it("matches the normalized plan snapshot consumed by Host tests", () => {
    const fixture = JSON.parse(readFileSync(new URL("../test/fixtures/composed-plan-snapshot.json", import.meta.url), "utf8"));
    expect(load(plan)).toEqual(fixture);
  });

  it("keeps presentation, continuation, and input binding independent", () => {
    const changed = load(goal.replace("evidence-task", "renamed").replace("icon: target, overlays: [goal, todo, background]", "icon: search, overlays: []"));
    expect(changed.stages).toEqual(load(goal).stages);
    expect(changed.composition?.ui).toEqual({ icon: "search", overlays: [] });
    expect(load(review).stages[0]).toMatchObject({ loop: true, exit: [], composition: { roundReplyFallback: false } });
    expect(load(agent).stages[0]).toMatchObject({ loop: false, exit: [], composition: { inputs: ["request"], output: { history: false }, onPass: "finish" } });
    expect(load(plan).stages[1]?.composition?.onPass).toEqual({ stage: "implement", approval: "manual" });
    expect(load(goal).stages[0]?.composition?.onUnmet).toEqual({ stage: "work", approval: "none" });
  });

  it("rejects repeat with an unmet branch in authored YAML, without changing a frozen snapshot", () => {
    expect(() => load(goal.replace("    next:\n", "    repeat: whileIncomplete\n    next:\n")))
      .toThrow("stages.work.repeat: cannot combine with next.onUnmet");
    const { bundle: _bundle, ...definition } = load(goal);
    definition.stages[0].loop = true;
    const launch = parseModeLaunchParams({ mode: definition.id, modeDefinition: definition });
    expect(launch.modeDefinition).toEqual(definition);
  });

  it.each([
    [plan.replace("entry: draft", "entry: implement"), "without approval"],
    [plan.replace("onUnmet: {stage: draft", "onUnmet: {stage: implement"), "without approval"],
    [plan.replace("{revision}.md", "same.md"), "artifacts.plan.path"],
    [plan.replace("stages:\n", "  conflict: {path: 'PLANS/{runId}/1.md/notes.md'}\nstages:\n"), "conflicts with another artifact path"],
    [plan.replace("plans/{runId}", "plans/../{runId}"), "artifacts.plan.path"],
    [goal.replace("objective: fromRequest\n", ""), "objective has no binding"],
    [goal.replace("artifact:nonempty", "shell:arbitrary"), "unknown registered check"],
    [goal.replace("onPass: finish", "onPass: work"), "next.onPass: cycle"],
    [plan.replace("Implement only the approved snapshot.", "Implement only the approved snapshot.\n    next: draft"), "cycle"],
    [goal.replace("onUnmet: {stage: work, approval: none}", "onUnmet: verify") +
      "  verify:\n    permission: inspect\n    prompt: Verify.\n    next:\n      onPass: {stage: work, approval: manual}\n", "cycle"],
    [goal.replace("icon: target", "icon: arbitrary"), "ui.icon"],
    [goal.replace("approval: none", "approval: auto"), "next.onUnmet.approval"],
    [agent.replace("version: 1", "version: 4"), "version: expected 1, 2 or 3"],
  ])("rejects invalid recipe %# with a field diagnostic", (source, diagnostic) => {
    const result = parse(source);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join("\n")).toContain(diagnostic);
  });

  it("loads the five actual v7 YAML examples, including the scalar success transition", () => {
    const source = readFileSync(new URL("../test/fixtures/v7-annotated-samples.yaml", import.meta.url), "utf8");
    const recipes = source.trim().split(/^---\s*$/m).map(load);
    expect(recipes.map((recipe) => recipe.id)).toEqual([
      "direct-agent", "reviewed-change", "evidence-task", "evidence-review", "approved-delivery",
    ]);
    expect(recipes[4].stages[0].composition?.onPass).toEqual({ stage: "deliver", approval: "none" });
  });

  it("distinguishes finite, default, and explicitly unlimited v7 budgets", () => {
    const withBudget = (budget: string) => goal.replace("{maxTurns: 20, maxTokens: null}", budget);
    expect(load(agent).budget).toEqual({ maxTurns: null, maxTokens: null });
    expect(load(withBudget("{maxTurns: null, maxTokens: 1}")).budget).toEqual({ maxTurns: null, maxTokens: 1 });
    expect(load(withBudget("{}")).budget).toEqual({ maxTurns: 20, maxTokens: null });
    expect(() => load(withBudget("{maxTokens: 0}"))).toThrow("budget.maxTokens:");
    expect(() => load(withBudget("{maxTurn: null}"))).toThrow("budget.maxTurn: unknown key");
  });

  it("normalizes v7 context ID lists only for working artifacts", () => {
    const authored = goal.replace("    guidance:", "    context: {onEnter: [evidence], onCompaction: [evidence]}\n    guidance:");
    const evidence = { kind: "artifact", artifact: "evidence" };
    expect(load(authored).stages[0]).toMatchObject({ onEnter: [evidence], onCompaction: [evidence] });
    expect(() => load(authored.replace("onEnter: [evidence]", "onEnter: [missing]")))
      .toThrow("stages.work.context.onEnter[0]: unknown artifact missing");
    expect(() => load(authored.replace("onEnter: [evidence]", "onEnter: [{inject: 'artifact:evidence'}]")))
      .toThrow("stages.work.context.onEnter[0]");
    expect(() => load(plan.replace("    output: artifact:plan", "    context: {onCompaction: [plan]}\n    output: artifact:plan")))
      .toThrow("stages.draft.context.onCompaction[0]: read immutable snapshots through approved inputs");
    expect(() => load(authored.replace("context: {onEnter: [evidence], onCompaction: [evidence]}", "onEnter: [evidence]")))
      .toThrow("stages.work.onEnter: unknown key");
  });

  it("rejects falling back to an earlier approval after a new submission", () => {
    const resubmit = plan.replace("  draft:\n", "    next: revise\n  draft:\n") +
      "  revise:\n    permission: inspect\n    prompt: Revise the plan.\n" +
      "    output: artifact:plan\n    gates: [{approve: plan}]\n" +
      "    next:\n      onPass: {stage: implement, approval: manual}\n      onUnmet: implement\n";
    const result = parse(resubmit);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join("\n")).toContain("approved:plan can be reached without approval");
  });

  it("does not reinterpret an unversioned bundle", () => {
    const old = load("name: old-mode\npromptFile: prompt.md\npermission: contract\n");
    expect(old).toMatchObject({ version: 1, permission: "contract", stages: [] });
    expect(old).not.toHaveProperty("composition");
    expect(parse(agent.replace("version: 1\n", "")).ok).toBe(false);
  });
});

describe("explicit next in manifest version 2", () => {
  const work = agent.replace("version: 1", "version: 2");
  const gated = goal.replace("version: 1", "version: 2")
    .replace("      onUnmet: {stage: work, approval: none}\n", "      onInterrupt: pause\n");
  const repeating = gated.replace("    next:\n", "    repeat: whileIncomplete\n    next:\n");

  it.each([
    ["missing next", work, "stages.work.next: required"],
    ["scalar next", work + "    next: finish\n", "stages.work.next: expected a map"],
    ["null next", work + "    next: null\n", "stages.work.next: expected a map"],
    ["missing onPass", work + "    next: {onInterrupt: pause}\n", "stages.work.next.onPass: required"],
    ["missing onInterrupt", work + "    next: {onPass: finish}\n", "stages.work.next.onInterrupt: required"],
    ["invalid onInterrupt", work + "    next: {onPass: finish, onInterrupt: finish}\n", "stages.work.next.onInterrupt: expected pause or stop"],
    ["missing gated onUnmet", gated, "stages.work.next.onUnmet: required"],
    ["null gated onUnmet", gated + "      onUnmet: null\n", "stages.work.next.onUnmet: expected a map"],
    ["wait without a gate", work + "    next: {onPass: finish, onInterrupt: pause, onUnmet: wait}\n", "stages.work.next.onUnmet: requires a gate"],
    ["target without a gate", work + "    next: {onPass: finish, onInterrupt: pause, onUnmet: work}\n", "stages.work.next.onUnmet: requires a gate"],
    ["wait with repeat", repeating + "      onUnmet: wait\n", "stages.work.repeat: cannot combine with next.onUnmet"],
    ["target with repeat", repeating + "      onUnmet: work\n", "stages.work.repeat: cannot combine with next.onUnmet"],
  ])("rejects %s", (_case, source, diagnostic) => {
    expect(() => load(source)).toThrow(diagnostic);
  });

  it("freezes wait as an absent unmet destination and accepts gated repeat without onUnmet", () => {
    const legacyStage = load(goal.replace("      onUnmet: {stage: work, approval: none}\n", "")).stages[0];
    const { bundle: _bundle, ...snapshot } = load(gated + "      onUnmet: wait\n");
    expect(snapshot.version).toBe(2);
    expect(snapshot.stages[0]).toEqual({ ...legacyStage, composition: { ...legacyStage.composition, onInterrupt: "pause" } });
    expect(snapshot.stages[0]?.composition).not.toHaveProperty("onUnmet");
    expect(parseModeLaunchParams({ mode: snapshot.id, modeDefinition: snapshot }).modeDefinition).toEqual(snapshot);
    const stage = load(repeating).stages[0];
    expect(stage).toMatchObject({ loop: true, composition: { onPass: "finish", onInterrupt: "pause" } });
    expect(stage?.composition).not.toHaveProperty("onUnmet");
  });

  it("accepts existing pass targets and explicit stage destinations named wait", () => {
    const source = gated.replace("onPass: finish", "onPass: wait")
      + "      onUnmet: {stage: wait, approval: manual}\n"
      + "  wait:\n    permission: inspect\n    prompt: Report the evidence.\n"
      + "    next: {onPass: finish, onInterrupt: pause}\n";
    expect(load(source).stages[0]?.composition).toMatchObject({
      onPass: { stage: "wait", approval: "none" },
      onUnmet: { stage: "wait", approval: "manual" },
    });
  });

  it("keeps v1 shorthand and the existing meaning of a stage named wait", () => {
    const toWait = goal.replace("onUnmet: {stage: work, approval: none}", "onUnmet: wait")
      + "  wait:\n    permission: inspect\n    prompt: Report the missing evidence.\n";
    expect(load(toWait).stages[0]?.composition?.onUnmet).toEqual({ stage: "wait", approval: "none" });
    expect(load(delivery).stages[0]?.composition?.onPass).toEqual({ stage: "deliver", approval: "none" });
    expect(load(agent).stages[0]?.composition).not.toHaveProperty("onInterrupt");
    expect(() => load(agent + "    next: {onPass: finish, onInterrupt: pause}\n"))
      .toThrow("stages.work.next.onInterrupt: unknown key");
  });

  it("rejects an unknown interruption policy in an otherwise valid frozen snapshot", () => {
    const { bundle: _bundle, ...snapshot } = load(work + "    next: {onPass: finish, onInterrupt: stop}\n");
    expect(parseModeLaunchParams({ mode: snapshot.id, modeDefinition: snapshot }).modeDefinition).toEqual(snapshot);
    const stages = snapshot.stages.map((stage) => ({ ...stage, composition: { ...stage.composition, onInterrupt: "retry" } }));
    expect(() => parseModeLaunchParams({ mode: snapshot.id, modeDefinition: { ...snapshot, stages } }))
      .toThrow("stage work: composition.onInterrupt is invalid");
  });
});

describe("fully explicit next in manifest version 3", () => {
  const work = agent.replace("version: 1", "version: 3");
  const gated = goal.replace("version: 1", "version: 3")
    .replace("      onUnmet: {stage: work, approval: none}\n", "      onInterrupt: pause\n");
  const repeating = gated.replace("    next:\n", "    repeat: whileIncomplete\n    next:\n");
  const next = (onUnmet: string) => `    next: {onPass: finish, onUnmet: ${onUnmet}, onInterrupt: pause}\n`;

  it("reports every required field when next is missing", () => {
    expect(parse(work)).toMatchObject({ ok: false, errors: [
      "stages.work.next.onPass: required; expected finish or a stage destination",
      "stages.work.next.onUnmet: required; expected none on an ungated stage",
      "stages.work.next.onInterrupt: required; expected pause or stop",
    ] });
  });

  it.each([
    ["scalar next", work + "    next: finish\n", "next: expected a map"],
    ["missing onPass", work + "    next: {onUnmet: none, onInterrupt: pause}\n", "next.onPass: required; expected finish or a stage destination"],
    ["missing onInterrupt", work + "    next: {onPass: finish, onUnmet: none}\n", "next.onInterrupt: required; expected pause or stop"],
    ["missing ungated onUnmet", work + "    next: {onPass: finish, onInterrupt: pause}\n", "next.onUnmet: required; expected none on an ungated stage"],
    ["missing gated onUnmet", gated, "next.onUnmet: required; expected wait, finish or a stage destination"],
    ["missing repeating onUnmet", repeating, "next.onUnmet: required; expected none when repeat is used"],
    ["wait without gates", work + next("wait"), "next.onUnmet: expected none on an ungated stage"],
    ["finish without gates", work + next("finish"), "next.onUnmet: expected none on an ungated stage"],
    ["null without gates", work + next("null"), "next.onUnmet: expected none on an ungated stage"],
    ["wait with repeat", repeating + "      onUnmet: wait\n", "next.onUnmet: expected none when repeat is used"],
    ["target with repeat", repeating + "      onUnmet: work\n", "next.onUnmet: expected none when repeat is used"],
    ["none with gates and no repeat", gated + "      onUnmet: none\n", "next.onUnmet: expected wait, finish or a stage destination"],
  ])("rejects %s", (_case, source, diagnostic) => {
    expect(() => load(source)).toThrow(`stages.work.${diagnostic}`);
  });

  it.each([
    [work + next("none"), false],
    [work + "    repeat: whileIncomplete\n" + next("none"), true],
    [repeating + "      onUnmet: none\n", true],
    [gated + "      onUnmet: wait\n", false],
  ] as const)("keeps non-destinations out of v2 execution snapshots (%#)", (source, loop) => {
    const { bundle: _bundle, ...snapshot } = load(source);
    expect(snapshot.version).toBe(2);
    expect(snapshot.stages[0]).toMatchObject({ loop, composition: { onPass: "finish", onInterrupt: "pause" } });
    expect(snapshot.stages[0]?.composition).not.toHaveProperty("onUnmet");
    expect(parseModeLaunchParams({ mode: snapshot.id, modeDefinition: snapshot }).modeDefinition).toEqual(snapshot);
  });

  it("keeps gated destinations and reserves scalar none only in v3 onUnmet", () => {
    expect(load(gated + "      onUnmet: finish\n").stages[0]?.composition?.onUnmet).toBe("finish");
    const destination = { stage: "none", approval: "none" };
    const stage = "  none:\n    permission: inspect\n    prompt: Record missing evidence.\n";
    const strictStage = stage + "    next: {onPass: finish, onInterrupt: pause}\n";
    expect(load(goal.replace("onUnmet: {stage: work, approval: none}", "onUnmet: none") + stage)
      .stages[0]?.composition?.onUnmet).toEqual(destination);
    expect(load(gated.replace("version: 3", "version: 2") + "      onUnmet: none\n" + strictStage)
      .stages[0]?.composition?.onUnmet).toEqual(destination);
    expect(load(gated + "      onUnmet: {stage: none, approval: none}\n"
      + strictStage.replace("onPass: finish", "onPass: finish, onUnmet: none"))
      .stages[0]?.composition?.onUnmet).toEqual(destination);
  });

  it.each([
    ["agent", { work: { onPass: "finish", onInterrupt: "pause" } }],
    ["blank", { inspect: { onPass: "finish", onInterrupt: "pause" } }],
    ["plan", {
      draft: { onPass: { stage: "implement", approval: "none" }, onUnmet: { stage: "draft", approval: "none" }, onInterrupt: "stop" },
      implement: { onPass: "finish", onInterrupt: "stop" },
    }],
    ["goal", { work: { onPass: "finish", onUnmet: { stage: "work", approval: "none" }, onInterrupt: "pause" } }],
  ] as const)("compiles the actual %s starter through the bundle reader", (recipe, transitions) => {
    const id = `starter-${recipe}`;
    const source = modeRecipeSource(recipe, { id, label: id });
    const doc = parseDocument(source);
    expect(doc.get("version")).toBe(3);
    const stages = doc.toJS().stages;
    for (const [stage, transition] of Object.entries(transitions)) {
      expect(stages[stage].next).toEqual({ onUnmet: "none", ...transition });
    }
    const definition = load(source);
    const v2 = source.replace("version: 3", "version: 2").replaceAll("      onUnmet: none\n", "");
    expect(definition).toEqual(load(v2));
    expect(definition.version).toBe(2);
    expect(Object.fromEntries(definition.stages.map(({ id, composition }) => [id, {
      onPass: composition?.onPass, onInterrupt: composition?.onInterrupt,
      ...(composition?.onUnmet !== undefined ? { onUnmet: composition.onUnmet } : {}),
    }]))).toEqual(transitions);
  });
});

describe("definition-local stage prompts", () => {
  const source = (prompts: string, selection: string) => agent
    .replace("stages:", `prompts: ${prompts}\nstages:`)
    .replace("Complete the request and reply.", selection);

  it("freezes only the selected text in list order, without changing stage policy or v7 guidance", () => {
    const original = review.replace("stages:", "prompts: {review: Local review., check-v2: Check the inputs., extra: Not selected.}\nstages:")
      .replace("Review existing evidence without changing the workspace.", "[check-v2, review]");
    const frozen = load(original);
    const changed = load(original.replace("Local review.", "Edited review.").replace("[check-v2, review]", "[review, check-v2]"));
    expect(changed.stages[0]?.prompt).toBe("Edited review.\n\nCheck the inputs.");
    expect(frozen).not.toHaveProperty("prompts");
    expect(frozen.stages).toEqual([{ ...load(review).stages[0], prompt: "Check the inputs.\n\nLocal review." }]);
    expect(frozen.stages[0]?.composition?.guidance).toEqual(["review", "completionAudit"]);
    // A scalar that happens to equal a key is still literal stage text.
    expect(load(source("{plan: Not this text.}", "plan")).stages[0]?.prompt).toBe("plan");
  });

  it("resolves Han and mixed keys by exact identity, not by case or Unicode normalization", () => {
    // The compatibility ideograph 神 normalizes to 神, but they name different fields.
    const recipe = source("{说明: Main., check复核_A-2: Check., 神: One., 神: Two., 草稿: Unused.}",
      "[check复核_A-2, 说明, 神, 神]");
    const { bundle: _bundle, ...definition } = load(recipe + "    guidance: [说明, review, check复核_A-2]\n");
    expect(definition.stages[0]).toMatchObject({ prompt: "Check.\n\nMain.\n\nTwo.\n\nOne.",
      composition: { guidance: [{ text: "Main." }, "review", { text: "Check." }] } });
    expect(definition).not.toHaveProperty("prompts");
    expect(parseModeLaunchParams({ mode: definition.id, modeDefinition: definition }).modeDefinition).toEqual(definition);
    expect(load(recipe + "    guidance: {lastTurn: 神, firstTurn: 神}\n").stages[0].composition?.guidance)
      .toEqual([{ when: "lastTurn", text: "One." }, { when: "firstTurn", text: "Two." }]);
    expect(() => load(recipe.replace("[check复核_A-2,", "[check复核_a-2,"))).toThrow("unknown prompt key check复核_a-2");
    expect(() => load(recipe + "    guidance: [说明, 说明]\n")).toThrow("duplicate or invalid guidance key");
  });

  it("rejects non-string keys before a builtin prompt overlay can coalesce two names", () => {
    const overlay = "references: {work: ['true']}\nprompts: {true: First., 'true': Second.}\n";
    expect(parseStrictModeYaml(overlay)).toMatchObject({ ok: false, errors: ["prompts: expected string prompt keys"] });
  });

  it("bounds names at 64 Unicode code points and keeps executable IDs and checks separate", () => {
    const key = "𠀀".repeat(64);
    expect(load(source(`{${key}: Limit.}`, `[${key}]`)).stages[0].prompt).toBe("Limit.");
    expect(() => load(source(`{${key}一: Over.}`, "Work."))).toThrow("invalid or reserved prompt key");
    expect(() => load(agent.replace("direct-agent", "模式"))).toThrow("id: expected a mode id");
    expect(() => load(agent.replace("entry: work", "entry: 执行").replace("  work:", "  执行:"))).toThrow("expected a stage id");
    expect(() => load(agent + "artifacts: {产物: {path: 'reports/{runId}/report.md'}}\n")).toThrow("artifacts.产物");
    expect(() => load(goal.replace("artifact:nonempty", "任意命令"))).toThrow("unknown registered check");
    const refs = readModeBundleReferences(agent + "subagents: [role.md]\n");
    if (!refs.ok) throw new Error(refs.errors.join("; "));
    const parsed = parseModeBundle({ ...refs, source: "user", prompt: undefined,
      subagents: [{ path: "role.md", text: "---\nname: 审核\ndescription: Review changes\n---\nRead only." }] });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.errors.join("; ")).toContain('invalid name "审核"');
  });

  it("resolves conditional prompt references to the same frozen guidance as inline rules", () => {
    const replace = (selection: string) => goal.replace("[plan, review, completionAudit, blockerAudit]", selection);
    const mapped = replace("{firstTurn: goal-start, hasHistory: goal-review, lastTurn: goal-final}")
      + "prompts: {goal-start: Start., goal-review: Review., goal-final: Finish.}\n";
    const inline = replace("[{when: firstTurn, text: Start.}, {when: hasHistory, text: Review.}, {when: lastTurn, text: Finish.}]");
    expect(load(mapped).stages).toEqual(load(inline).stages);
    expect(() => load(mapped.replace("firstTurn:", "firstturn:"))).toThrow(/guidance.firstturn: unknown key/);
    expect(() => load(mapped.replace("firstTurn: goal-start", "firstTurn: missing"))).toThrow(/guidance.firstTurn: unknown prompt key missing/);
    expect(() => load(mapped.replace("firstTurn: goal-start", "firstTurn: [goal-start]"))).toThrow(/guidance.firstTurn: expected a prompt key/);
    expect(() => load(mapped.replace("hasHistory:", "firstTurn:"))).toThrow();
    expect(() => load(mapped.replace("Start.", "'{{run.input}}'"))).toThrow("stages.work.guidance.firstTurn: {{run.input}} is not allowed here");
  });

  it("keeps standing instructions, state-triggered reminders and granted material separate", () => {
    const source = goal.replace("[plan, review, completionAudit, blockerAudit]", "[{when: firstTurn, text: Start the task.}, {when: hasHistory, text: Review handoff.}, {when: lastTurn, text: Verify now.}]");
    const { bundle: _bundle, ...definition } = load(source);
    expect(parseModeLaunchParams({ mode: definition.id, modeDefinition: definition }).modeDefinition).toEqual(definition);
    const brief = (roundsCompleted: number, history: string[], maxTurns: number | null) => composeModeInstructions({
      modeId: definition.id, definition, level: "agent", modeTurn: {
        runId: "run-7", stageId: "work", origin: "host", enteredStage: false, input: "original", artifactPaths: {},
        workflowInputs: { objective: "original", history }, workflowBudget: { roundsCompleted, maxTurns, maxTokens: null, tokensUsed: 0 },
      },
    });
    const first = brief(0, [], 2), last = brief(1, ["observed <handoff>"], 2);
    for (const prompt of [first, last]) expect(prompt).toContain("Verify the objective against fresh evidence.");
    expect(first).toContain("Start the task.");
    expect(last).not.toContain("Start the task.");
    expect(brief(1, [], null)).not.toContain("Start the task.");
    expect(brief(0, [], null)).toContain("Start the task.");
    const only = brief(0, [], 1);
    expect(only).toContain("Start the task.");
    expect(only).toContain("Verify now.");
    expect(first).not.toContain("Review handoff.");
    expect(first).not.toContain("Verify now.");
    expect(last).toContain("Review handoff.");
    expect(last).toContain("Verify now.");
    expect(last).toContain("observed \\u003chandoff>");
    expect(brief(1, [], null)).not.toContain("Verify now.");
    expect(() => load(source.replace("hasHistory", "grantAuto"))).toThrow(/when/);
    expect(() => load(source.replace("text: Verify now.", "text: Verify now., permission: work"))).toThrow(/unknown key/);
  });

  it("resolves ordered prompt and guidance lists from a trailing prompts map", () => {
    const source = agent.replace("Complete the request and reply.", "[workText]") +
      "    guidance: [customHelp, budgetInPrompt, review]\n" +
      "prompts:\n  workText: Do the work.\n  customHelp: 'Check work on {{run.id}}.'\n";
    const { bundle: _bundle, ...definition } = load(source);
    expect(definition.stages[0].prompt).toBe("Do the work.");
    expect(definition.stages[0].composition?.guidance).toEqual([
      { text: "Check work on {{run.id}}." }, "budgetInPrompt", "review",
    ]);
    const launch = parseModeLaunchParams({ mode: definition.id, modeDefinition: definition });
    expect(launch.modeDefinition).toEqual(definition);
    const promptFor = (roundsCompleted: number) => composeModeInstructions({
      modeId: definition.id, definition, level: "agent", modeTurn: {
        runId: "run-7", stageId: "work", origin: "user", enteredStage: true, input: "request", artifactPaths: {},
        workflowBudget: { roundsCompleted, tokensUsed: 100, maxTurns: 4, maxTokens: null },
      },
    });
    expect(promptFor(1)).toContain("Check work on run-7.");
    expect(promptFor(1)).toContain("1 completed rounds / 4; 100 tokens used / unlimited");
    expect(promptFor(2)).toContain("2 completed rounds / 4");
    expect(promptFor(2)).toContain("do not change permissions or replace Host gates");
    expect(promptFor(2)).not.toContain("customHelp");
    expect(() => load(source.replace("guidance: [customHelp", "guidance: [missing")))
      .toThrow("stages.work.guidance[0]: unknown guidance key missing");
    expect(() => load(source.replace("{{run.id}}", "{{wrong}}"))).toThrow("stages.work.guidance[0]: unknown variable");
  });

  it.each([
    ["[]", "[plan]", "prompts: expected a map"],
    ["{}", "[plan]", "unknown prompt key plan"],
    ["{plan: Work.}", "[]", "nonempty list"],
    ["{plan: Work.}", "[plan, plan]", "duplicate value"],
    ["{plan: Work.}", "[true]", "stages.work.prompt[0]"],
    ["{plan: Work.}", "[constructor]", "stages.work.prompt[0]"],
    ["{plan: Work., plan: Again.}", "[plan]", "unique"],
    [String.raw`{编辑: One., "编\u8F91": Two.}`, "Work.", "unique"],
    ["{说明: Work.}", "[说明, 说明]", "duplicate value"],
    ["{'': Work.}", "Work.", "invalid or reserved prompt key"],
    ["{'说明 ': Work.}", "Work.", "invalid or reserved prompt key"],
    ["{'/检查': Work.}", "Work.", "invalid or reserved prompt key"],
    ["{说明: Work.}", "['']", "stages.work.prompt[0]"],
    ["{说明: '  '}", "Work.", "prompts.说明: expected nonempty text"],
    ["{__proto__: Work.}", "Work.", "invalid or reserved prompt key"],
    ["{prototype: Work.}", "Work.", "invalid or reserved prompt key"],
    ["{toString: Work.}", "Work.", "invalid or reserved prompt key"],
    ["{bad.key: Work.}", "Work.", "invalid or reserved prompt key"],
    ["{true: Work., 'true': Other.}", "Work.", "string prompt keys"],
    ["{unused: 2}", "Work.", "prompts.unused: expected nonempty text"],
    ["{unused: '  '}", "Work.", "prompts.unused: expected nonempty text"],
    ["{plan: '{{wrong}}'}", "[plan]", "unknown variable"],
    [`{${"a".repeat(65)}: Work.}`, "Work.", "invalid or reserved prompt key"],
    [`{${Array.from({ length: 33 }, (_, i) => `p${i}: Work.`).join(", ")}}`, "Work.", "prompts: at most 32"],
    ["{plan: Work.}", JSON.stringify(Array(33).fill("plan")), "at most 32"],
  ])("rejects invalid definitions and selections %#", (prompts, selection, message) => {
    expect(() => load(source(prompts, selection))).toThrow(message);
  });

  it("enforces UTF-8 limits on unused fragments and the joined stage including separators", () => {
    const limit = MODE_LIMITS.promptBytes;
    const large = "é".repeat(limit / 2);
    expect(() => load(source(`{unused: ${large}x}`, "Work."))).toThrow(`prompts.unused: larger than ${limit} bytes`);
    expect(load(source(`{one: ${large}}`, "[one]")).stages[0]?.prompt).toBe(large);
    expect(() => load(source(`{one: ${large.slice(1)}, two: x}`, "[one, two]"))).toThrow(`stages.work.prompt: larger than ${limit} bytes`);
  });

  it.each(["agent", "plan", "goal"])("ships individually editable instructions for %s and its copy", (id) => {
    const shipped = loadModeDefinitions({ userDocuments: [], composedBuiltins: true }).definitions.find((d) => d.id === id);
    const yaml = builtinModeSource(id, true)!;
    expect(parseDocument(yaml).get("version")).toBe(3);
    const copy = renameModeBundle(yaml, `my-${id}`);
    const original = load(copy);
    expect(original.stages).toEqual(shipped?.stages);
    const prompts = parseDocument(copy).toJS().prompts as Record<string, string>;
    expect(Object.keys(prompts).length).toBeGreaterThan(0);
    for (const [key, raw] of Object.entries(prompts)) {
      const document = parseDocument(copy);
      expect(typeof raw).toBe("string");
      const text = raw.trim();
      const expected = original.stages.map((stage) => ({
        ...stage, prompt: stage.prompt.replace(text, "My instruction."),
        ...(stage.composition && { composition: { ...stage.composition,
          guidance: stage.composition.guidance.map((item) => typeof item !== "string" && item.text === text
            ? { ...item, text: "My instruction." } : item),
        } }),
      }));
      expect(expected).not.toEqual(original.stages);
      document.setIn(["prompts", key], "My instruction.");
      expect(load(document.toString()).stages).toEqual(expected);
    }
  });
});

describe("Host-to-runtime composition", () => {
  const { bundle: _bundle, ...definition } = load(plan);
  const launch = parseModeLaunchParams({ mode: definition.id, modeDefinition: definition });
  const budget = { roundsCompleted: 2, tokensUsed: 100, maxTurns: 20, maxTokens: null };
  const inputs = { request: "Original request", approved: { plan: { artifactId: "plan", revision: 2, content: "v2 exact </workflow-inputs>" } } };
  const raw = { runId: "run-1", stageId: "implement", origin: "approval", enteredStage: true, input: "Undeclared replacement", artifactPaths: {}, workflowInputs: inputs, workflowBudget: budget };

  it("uses the granted inputs rather than a mutable or workspace-local copy", () => {
    const turn = parseModePromptTurn(raw, launch);
    const text = composeModeInstructions({ modeId: definition.id, definition, modeTurn: turn, level: "agent" });
    expect(text).not.toContain("Undeclared replacement");
    expect(text.match(/<\/workflow-inputs>/g)).toHaveLength(1);
    const displayed = text.split("<workflow-inputs>\n")[1].split("\n</workflow-inputs>")[0];
    expect(JSON.parse(displayed)).toEqual(inputs);
  });

  it("rejects unclaimed prompts, missing approvals and undeclared inputs", () => {
    expect(() => parseModePromptTurn(undefined, launch)).toThrow("live Host claim");
    expect(() => parseModePromptTurn({ ...raw, workflowInputs: { request: "x" } }, launch)).toThrow("workflow inputs");
    expect(() => parseModePromptTurn({ ...raw, workflowInputs: { ...inputs, objective: "extra" } }, launch)).toThrow("workflow inputs");
    expect(() => parseModePromptTurn({ ...raw, artifactPaths: { plan: "untrusted.md" } }, launch)).toThrow("artifact paths");
  });

  it("accepts exact rejected bytes and feedback only at the revision target", () => {
    const revisionContext = {
      artifact: { artifactId: "plan", revision: 1, content: "v1 </workflow-inputs>" },
      feedback: "Narrow the scope.",
    };
    const revised = { ...raw, stageId: "draft", workflowInputs: { request: inputs.request, revisionContext } };
    const turn = parseModePromptTurn(revised, launch);
    expect(turn?.workflowInputs).toEqual(revised.workflowInputs);
    const prompt = composeModeInstructions({ modeId: definition.id, definition, modeTurn: turn, level: "contract" });
    const data = prompt.split("<workflow-inputs>\n")[1].split("\n</workflow-inputs>")[0];
    expect(JSON.parse(data)).toEqual(revised.workflowInputs);
    expect(prompt).toContain("not approved scope");
    expect(() => parseModePromptTurn({ ...raw, workflowInputs: { ...inputs, revisionContext } }, launch)).toThrow("workflow inputs");
    expect(() => parseModePromptTurn({ ...revised, workflowInputs: { request: inputs.request,
      revisionContext: { ...revisionContext, feedback: "界".repeat(1366) } } }, launch)).toThrow("workflow inputs");
  });
});

it("keeps visible handoff data only for the active stage with declared history", async () => {
  const definition = load(review);
  const state = new RuntimeModeState(definition.id, definition);
  const noFile = async () => ({ status: "missing" as const });
  const turn = { runId: "r", stageId: "inspect-evidence", origin: "user" as const, enteredStage: true, input: "Objective", artifactPaths: {} };
  await state.beginTurn(turn, noFile);
  expect(state.isWorkflowInspect()).toBe(true);
  state.recordWorkflowReply("Visible finding");
  expect(state.workflowHandoff()).toBe("Visible finding");
  state.endTurn();
  expect(state.workflowHandoff()).toBeUndefined();
  await state.beginTurn({ ...turn, enteredStage: false }, noFile);
  expect(state.workflowHandoff()).toBeUndefined();
});
