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
    next: {onUnmet: deliver}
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

  it("still accepts the exact .31 normalized plan snapshot consumed by Host tests", () => {
    const snapshot = JSON.parse(readFileSync(new URL("../test/fixtures/composed-plan-snapshot.json", import.meta.url), "utf8"));
    const { bundle: _bundle, ...wire } = snapshot;
    expect(parseModeLaunchParams({ mode: wire.id, modeDefinition: wire }).modeDefinition).toEqual(wire);
    expect(load(plan).composition?.rulesVersion).toBe(2);
  });

  it("keeps presentation, continuation, and input binding independent", () => {
    const changed = load(goal.replace("evidence-task", "renamed").replace("icon: target, overlays: [goal, todo, background]", "icon: search, overlays: []"));
    expect(changed.stages).toEqual(load(goal).stages);
    expect(changed.composition?.ui).toEqual({ icon: "search", overlays: [] });
    expect(load(review).stages[0]).toMatchObject({ loop: false, exit: [], composition: { roundReplyFallback: false } });
    expect(load(agent).stages[0]).toMatchObject({ loop: false, exit: [], composition: { inputs: ["request"], output: { history: false }, onPass: "finish" } });
    expect(load(plan).stages[1]?.composition?.onPass).toEqual({ stage: "implement", approval: "manual" });
    expect(load(goal).stages[0]?.composition?.onUnmet).toEqual({ stage: "work", approval: "none" });
  });

  it("rejects authored repeat in a gated recipe with an explicit unmet branch", () => {
    expect(() => load(goal.replace("    next:\n", "    repeat: whileIncomplete\n    next:\n")))
      .toThrow("stages.work.repeat: unknown key");
  });

  it.each([
    [plan.replace("entry: draft", "entry: implement"), "without approval"],
    [plan.replace("onUnmet: {stage: draft", "onUnmet: {stage: implement"), "without approval"],
    [plan.replace("{revision}.md", "same.md"), "artifacts.plan.path"],
    [plan.replace("stages:\n", "  conflict: {path: 'PLANS/{runId}/1.md/notes.md'}\nstages:\n"), "conflicts with another artifact path"],
    [plan.replace("plans/{runId}", "plans/../{runId}"), "artifacts.plan.path"],
    [goal.replace("objective: fromRequest\n", ""), "objective has no binding"],
    [goal.replace("artifact:nonempty", "shell:arbitrary"), "unknown registered check"],
    [agent + "    next: work\n", "cycle with no reachable normal exit"],
    [goal.replace("icon: target", "icon: arbitrary"), "ui.icon"],
    [goal.replace("approval: none", "approval: auto"), "next.onUnmet.approval"],
    [agent.replace("version: 1", "version: 4"), "version: expected 1, 2 or 3"],
  ])("rejects invalid recipe %# with a field diagnostic", (source, diagnostic) => {
    const result = parse(source);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join("\n")).toContain(diagnostic);
  });

  it("distinguishes compatible v7 recipes from historical examples using removed repeat syntax", () => {
    const source = readFileSync(new URL("../test/fixtures/v7-annotated-samples.yaml", import.meta.url), "utf8");
    const recipes = source.trim().split(/^---\s*$/m);
    expect(recipes.slice(0, 3).map((recipe) => load(recipe).id)).toEqual(["direct-agent", "reviewed-change", "evidence-task"]);
    for (const recipe of recipes.slice(3)) expect(() => load(recipe)).toThrow("repeat: unknown key");
  });

  it("distinguishes finite, default, and explicitly unlimited v7 budgets", () => {
    const withBudget = (budget: string) => goal.replace("{maxTurns: 20, maxTokens: null}", budget);
    expect(load(agent).budget).toEqual({ maxTurns: null, maxTokens: null });
    expect(load(withBudget("{maxTurns: null, maxTokens: 1}")).budget).toEqual({ maxTurns: null, maxTokens: 1 });
    expect(load(withBudget("{}")).budget).toEqual({ maxTurns: null, maxTokens: null });
    expect(() => load(withBudget("{maxTokens: 0}"))).toThrow("budget.maxTokens:");
    expect(() => load(withBudget("{maxTurn: null}"))).toThrow("budget.maxTurn: unknown key");
  });

  it("rejects removed context and admits declared working artifact inputs", () => {
    expect(() => load(goal.replace("    guidance:", "    context: {onEnter: [evidence]}\n    guidance:")))
      .toThrow("stages.work.context: unknown key");
    const source = goal.replace("inputs: [objective, history]", "inputs: [objective, {artifact: evidence}]");
    expect(load(source).stages[0]?.composition?.inputs).toEqual(["objective", "artifact:evidence"]);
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

describe("same transition syntax in all explicit authored versions", () => {
  it.each([1, 2, 3])("normalizes defaults, gate routes and wait in version %s", (version) => {
    const work = agent.replace("version: 1", `version: ${version}`);
    const source = goal.replace("version: 1", `version: ${version}`)
      .replace("{require: evidence}", "{id: content, require: evidence}")
      .replace("{stage: work, approval: none}", "{content: {stage: fixFormat, start: manual}, all: wait}")
      + "  fixFormat:\n    permission: inspect\n    prompt: Fix formatting.\n";
    expect(load(work).stages[0]?.composition).toMatchObject({ onPass: "finish", output: { reply: false, artifacts: [] } });
    const { bundle: _bundle, ...snapshot } = load(source);
    const target = snapshot.stages[1].id;
    expect(snapshot.stages[0].composition).toMatchObject({ gateIds: ["content", null], unmetWait: true,
      unmetById: { content: { stage: target, approval: "manual" } } });
    expect(parseModeLaunchParams({ mode: snapshot.id, modeDefinition: snapshot }).modeDefinition).toEqual(snapshot);
    expect(() => load(work + "    repeat: whileIncomplete\n")).toThrow("repeat: unknown key");
    expect(() => load(work + "    context: {onEnter: []}\n")).toThrow("context: unknown key");
    expect(() => load(work + "    next: {onUnmet: wait}\n")).toThrow("onUnmet: requires a gate");
  });

  it("rejects an unknown interruption policy in an otherwise valid frozen snapshot", () => {
    const { bundle: _bundle, ...snapshot } = load(agent + "    next: {onInterrupt: stop}\n");
    const stages = snapshot.stages.map((stage) => ({ ...stage, composition: { ...stage.composition, onInterrupt: "retry" } }));
    expect(() => parseModeLaunchParams({ mode: snapshot.id, modeDefinition: { ...snapshot, stages } }))
      .toThrow("stage work: composition.onInterrupt is invalid");
  });
  it.each([
    ["agent", { work: { onPass: "finish", onInterrupt: "pause" } }],
    ["blank", { inspect: { onPass: "finish", onInterrupt: "pause" } }],
    ["plan", {
      draft: { onPass: { stage: "implement", approval: "none" }, unmetWait: true,
        unmetById: { review: { stage: "draft", approval: "none" } }, onInterrupt: "stop" },
      implement: { onPass: "finish", onInterrupt: "stop" },
    }],
    ["goal", { work: { onPass: "finish", onUnmet: { stage: "work", approval: "none" }, onInterrupt: "pause" } }],
  ] as const)("compiles the actual %s starter through the bundle reader", (recipe, transitions) => {
    const id = `starter-${recipe}`;
    const source = modeRecipeSource(recipe, { id, label: id });
    const doc = parseDocument(source);
    expect(doc.get("version")).toBe(3);
    const definition = load(source);
    expect(definition).toEqual(load(source.replace("version: 3", "version: 2")));
    expect(definition.composition?.rulesVersion).toBe(2);
    expect(definition.version).toBe(2);
    expect(Object.fromEntries(definition.stages.map(({ id, composition }) => [id, {
      onPass: composition?.onPass, onInterrupt: composition?.onInterrupt,
      ...(composition?.onUnmet !== undefined ? { onUnmet: composition.onUnmet } : {}),
      ...(composition?.unmetWait ? { unmetWait: true } : {}),
      ...(composition?.unmetById ? { unmetById: composition.unmetById } : {}),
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

  it.each(["agent", "ptc", "plan", "goal"])("ships individually editable instructions for %s and its copy", (id) => {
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
  it("validates execution on the shipped PTC snapshot and preserves routing on a renamed copy", async () => {
    const shipped = loadModeDefinitions({ userDocuments: [], composedBuiltins: true }).definitions.find(d => d.id === "ptc")!;
    expect(shipped.stages).toMatchObject([{ id: "work", permission: "agent", execution: "ptc" }]);
    expect(parseModeLaunchParams({ mode: "ptc", modeDefinition: shipped }).modeDefinition).toEqual(shipped);
    expect(() => parseModeLaunchParams({ mode: "ptc", modeDefinition: {
      ...shipped, stages: [{ ...shipped.stages[0], execution: "shell" }],
    } })).toThrow("execution");
    const copy = load(renameModeBundle(builtinModeSource("ptc", true)!, "my-script"));
    const state = new RuntimeModeState(copy.id, copy);
    expect(state.usesPtc()).toBe(false);
    await state.beginTurn({ runId: "r", stageId: "work", origin: "user", enteredStage: true, input: "Inspect", artifactPaths: {} },
      async () => ({ status: "missing" }));
    expect(state.usesPtc()).toBe(true);
    expect(state.offersAgentModeOnlyTools()).toBe(false);
    expect(state.instructions()).toContain("Programmatic Tool Calling");
    const signal = state.scriptSignal;
    state.clearTurn();
    expect(signal.aborted).toBe(true);
    expect(state.usesPtc()).toBe(false);
  });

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
