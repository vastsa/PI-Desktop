import { describe, expect, it } from "vitest";
import { modeAuthoringWarnings } from "./mode-authoring-warnings.js";
import { parseComposedModeDefinition } from "./mode-composition-parse.js";
import { BUILTIN_MODE_IDS, hasModeStageTransition } from "./mode-definition.js";
import { modeRecipeSource } from "./mode-recipe-source.js";

const work = { permission: "work", prompt: "Do the next authorized work." };
const inspect = { permission: "inspect", prompt: "Check the evidence." };

function parse(stages: Record<string, unknown>, opts: Record<string, unknown> = {}) {
  return parseComposedModeDefinition({
    version: 3, id: "sample", ui: { icon: "workflow" }, entry: Object.keys(stages)[0], stages, ...opts,
  }, "", { source: "user" });
}

function definition(result: ReturnType<typeof parse>) {
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.definition;
}

function errors(result: ReturnType<typeof parse>) {
  return result.ok ? [] : result.errors;
}

const artifacts = { draft: { storage: "snapshot" }, format: {}, report: {} };
const draft = {
  ...inspect,
  output: ["artifact:draft", { artifact: "format" }, "reply", "history"],
  gates: [
    { id: "format", check: { name: "check:nonempty", artifact: "format" } },
    { approve: "draft", id: "review" },
  ],
  next: {
    onPass: { review: { stage: "doWork", start: "manual" }, all: "finish" },
    onUnmet: { format: "fixFormat", review: "wait" },
  },
};

const stages = {
  draft,
  fixFormat: { ...inspect, inputs: [{ artifact: "format" }, "history"], output: "artifact:format", next: { onPass: "draft" } },
  doWork: { ...work, inputs: [{ approved: "draft" }, "objective"], objective: { approved: "draft" }, budget: { maxTokens: 200 }, output: "artifact:report" },
};

describe("composed mode parser", () => {
  it("keeps tool routing independent from stage permissions and preserves omitted execution", () => {
    const result = definition(parse({
      read: { ...inspect, execution: "ptc", next: { onPass: "change" } },
      change: { ...work, execution: "direct", next: { onPass: "legacy" } },
      legacy: work,
    }));
    expect(result.stages.map(({ permission, execution }) => [permission, execution])).toEqual([
      ["contract", "ptc"], ["agent", "direct"], ["agent", undefined],
    ]);
    expect(errors(parse({ read: { ...inspect, execution: "shell" } })).join()).toContain("execution");
  });
  it.each([1, 2, 3])("compiles the same stage grammar for manifest version %d", (version) => {
    const value = definition(parse(stages, { version, artifacts, budget: { maxTokens: 900 } }));
    expect(value.version).toBe(2);
    expect(value.composition).toMatchObject({ rulesVersion: 2, entry: "draft", objective: true });
    expect(value.budget).toEqual({ maxTurns: null, maxTokens: 900 });
    expect(value.artifacts.map(({ path }) => path)).toEqual([
      "artifacts/{{run.id}}/draft/{{artifact.revision}}.md", "artifacts/{{run.id}}/format.md", "artifacts/{{run.id}}/report.md",
    ]);
    expect(value.stages.map(({ id }) => id)).toEqual(["draft", "fix-format", "do-work"]);
    expect(value.stages[0].exit).toEqual([
      { kind: "check", name: "artifact:nonempty", artifact: "format" }, { kind: "approve", artifact: "draft" },
    ]);
    expect(value.stages[0].composition).toMatchObject({
      output: { artifacts: ["draft", "format"], reply: true, history: true },
      gateIds: ["format", "review"],
      passById: { review: { stage: "do-work", approval: "manual" } },
      unmetById: { format: { stage: "fix-format", approval: "none" }, review: "wait" },
    });
    expect(value.stages[0].composition?.output).not.toHaveProperty("artifact");
    expect(value.stages[1].composition?.inputs).toEqual(["artifact:format", "history"]);
    expect(value.stages[2].composition).toMatchObject({
      inputs: ["approved:draft", "objective"], objective: "approved:draft", budget: { maxTurns: null, maxTokens: 200 },
      output: { artifacts: ["report"], reply: false, history: false }, onPass: "finish",
    });
    expect(hasModeStageTransition(value)).toBe(true);
  });

  it.each([1, 2, 3])("rejects removed authoring fields at version %d", (version) => {
    const issues = errors(parse({ work: { ...work, context: {}, repeat: "whileIncomplete", feedback: true, summary: true } }, { version }));
    for (const field of ["context", "repeat", "feedback", "summary"]) {
      expect(issues).toContain(`stages.work.${field}: unknown key`);
    }
  });

  it("rejects a named pass that bypasses approval, even with the same aggregate destination", () => {
    const bypass = { ...draft, next: { ...draft.next, onPass: { format: "doWork", all: "doWork" } } };
    const issues = errors(parse({ ...stages, draft: bypass }, { artifacts }));
    expect(issues).toContain("stages.doWork.inputs: approved:draft can be reached without approval");
    expect(issues).toContain("stages.doWork.objective: approved:draft can be reached without approval");
  });

  it("rejects an explicit no-submission fallback into an approval-bound stage", () => {
    const bypass = { ...draft, next: { ...draft.next, onUnmet: { ...draft.next.onUnmet, all: "doWork" } } };
    const issues = errors(parse({ ...stages, draft: bypass }, { artifacts }));
    expect(issues).toContain("stages.doWork.inputs: approved:draft can be reached without approval");
  });

  it("finds cycles by executable branches, not branches shadowed by a gate ID", () => {
    const blocked = { ...inspect, gates: [{ id: "format", require: "format" }], next: { onPass: { format: "other", all: "finish" }, onUnmet: "wait" } };
    expect(errors(parse({ work: blocked, other: { ...work, next: { onPass: "work" } } }, { artifacts })).join("\n")).toMatch(/cycle.*normal exit/);
    const escapable = { ...blocked, next: { ...blocked.next, onUnmet: { format: "finish" } } };
    expect(parse({ work: escapable, other: { ...work, next: { onPass: "work" } } }, { artifacts }).ok).toBe(true);
  });

  it("does not use missing artifacts or a shadowed all-failed route as a normal exit", () => {
    const ungated = { ...work, output: "artifact:format", next: { onPass: "work" } };
    expect(errors(parse({ work: ungated }, { artifacts })).join("\n")).toMatch(/cycle.*normal exit/);
    const gated = {
      ...ungated, gates: [{ id: "format", require: "format" }],
      next: { onPass: "work", onUnmet: { format: "wait", all: "finish" } },
    };
    expect(errors(parse({ work: gated }, { artifacts })).join("\n")).toMatch(/cycle.*normal exit/);
    const shadow = { ...gated, next: { ...gated.next, onPass: { format: "finish", all: "work" } } };
    expect(hasModeStageTransition(definition(parse({ work: shadow }, { artifacts })))).toBe(false);
  });

  it("retains the initial request objective without creating a synthetic stage re-binding", () => {
    const value = definition(parse({
      work: { ...work, inputs: "objective", next: { onPass: "review" } },
      review: { ...inspect, objective: { text: "Revised focus." }, gates: [{ require: "format" }], next: { onUnmet: "work" } },
    }, { artifacts, objective: "fromRequest" }));
    expect(value.composition?.objective).toBe(true);
    expect(value.stages[0].composition).not.toHaveProperty("objective");
    expect(value.stages[1].composition?.objective).toEqual({ text: "Revised focus." });
  });

  it("distinguishes the explicit wait branch, and rejects unknown or reserved gate IDs and checks", () => {
    const stage = { ...work, gates: [{ require: "format" }], next: { onUnmet: "wait" } };
    expect(definition(parse({ work: stage }, { artifacts })).stages[0].composition).toMatchObject({ unmetWait: true });
    expect(definition(parse({ work: { ...stage, next: {} } }, { artifacts })).stages[0].composition).not.toHaveProperty("unmetWait");
    const issues = errors(parse({ work: { ...stage, gates: [
      { id: "stage", require: "format" }, { id: "format", require: "format" },
      { id: "format", check: { name: "shell:run", artifact: "format" } },
    ], next: { onUnmet: { missing: "wait", default: "finish" } } } }, { artifacts })).join("\n");
    expect(issues).toMatch(/gates\[0\]\.id: invalid or reserved/);
    expect(issues).toMatch(/gates\[2\]\.id: duplicate/);
    expect(issues).toMatch(/check\.name: unknown registered check/);
    expect(issues).toMatch(/onUnmet\.missing: unknown gate ID/);
    expect(issues).toMatch(/onUnmet\.default: unknown gate ID/);
    for (const id of ["constructor", "prototype"]) {
      const reserved = errors(parse({ work: { ...stage, gates: [{ id, require: "format" }] } }, { artifacts }));
      expect(reserved).toContain("stages.work.gates[0].id: invalid or reserved gate ID");
    }
  });

  it("validates separate working and immutable artifact references and stage IDs", () => {
    expect(errors(parse({ work: { ...work, inputs: ["artifact:draft", "approved:format"] } }, { artifacts })).join("\n"))
      .toMatch(/expected a working artifact[\s\S]*expected a snapshot artifact/);
    expect(errors(parse({ fixFormat: work, "fix-format": work })).join("\n")).toMatch(/collides.*fixFormat/);
    expect(errors(parse({ work }, { id: "camelCaseMode" }))).toContain("id: expected a mode id");
  });

  it("retains ordered condition rules and advises on self-loop objectives and unlimited last stage turns", () => {
    const result = definition(parse({ work: {
      ...work, objective: { text: "Keep focus." }, inputs: ["objective", "history"], output: "history",
      guidance: { afterOnUnmet: "text", firstStageTurn: "text", lastStageTurn: "text", afterOnPass: "text" },
      gates: [{ require: "format" }], next: { onUnmet: "work" },
    } }, { artifacts, prompts: { text: "A reminder." } }));
    expect(result.stages[0].composition?.guidance.map((g) => typeof g === "object" ? g.when : g)).toEqual([
      "afterOnUnmet", "firstStageTurn", "lastStageTurn", "afterOnPass",
    ]);
    expect(modeAuthoringWarnings(result).advice).toEqual(expect.arrayContaining([
      { path: "stages.work.objective", kind: "selfLoopObjective" },
      { path: "stages.work.guidance", kind: "unlimitedLastStageTurn" },
    ]));
  });

  it("ships v3 sources with explicit visible replies including artifact stages", () => {
    for (const recipe of [...BUILTIN_MODE_IDS, "blank"] as const) {
      const source = modeRecipeSource(recipe, { id: recipe, label: recipe });
      expect(source).toMatch(/^version: 3\n/);
      const stageSection = source.split("stages:\n")[1].split("prompts:\n")[0];
      expect(stageSection.match(/^    output: .*\breply\b/gm)).toHaveLength(recipe === "plan" ? 2 : 1);
      expect(stageSection).not.toMatch(/\b(?:repeat|context):/);
    }
  });
});
