import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import type { ModeDefinition, ModeTurnContext, ModeWorkflowInputs } from "@pi-desktop/shared";
import { parseModeBundle, readModeBundleReferences } from "./mode-definitions-bundle.js";
import { parseModeLaunchParams, parseModePromptTurn } from "./modes/mode-params.js";
import { RuntimeModeState } from "./modes/mode-state.js";
import type { ModeArtifactReader } from "./modes/stage-brief.js";

// Each named row in tests/mode-composition-test-cases.md is a separate test.
// The Host matrix, not the synthetic turn below, tests who may issue a claim.
type Fields = Record<string, unknown>;
const stage = (fields: Fields = {}) => ({ permission: "inspect", prompt: "Review the notes.", ...fields });
const manifest = (fields: Fields = {}, root: Fields = {}) => ({
  version: 1, id: "matrix-review", ui: { icon: "search", overlays: [] }, entry: "study",
  stages: { study: stage(fields) }, ...root,
});
const notes = { path: "notes/{runId}/working.md" };
const scope = { storage: "snapshot", path: "scope/{runId}/{revision}.md" };
const requireNotes = { require: "notes" };
const approveScope = { approve: "scope" };
const draft = stage({ output: ["artifact:scope", "history"], gates: [approveScope], next: "study" });

function parse(row: Fields, files: Partial<Pick<Parameters<typeof parseModeBundle>[0], "prompt" | "subagents" | "templates">> = {}) {
  const refs = readModeBundleReferences(stringify(row, { aliasDuplicateObjects: false }));
  if (!refs.ok) return refs;
  expect(refs.warnings).toEqual([]);
  return parseModeBundle({ ...refs, source: "user", prompt: undefined, subagents: [], ...files });
}
function load(row: Fields) {
  const result = parse(row);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  // Editor advice and compiler warnings need not prevent this stage from running.
  expect(result.definition.version).toBe(2);
  return result.definition;
}
function rejects(row: Fields, ...messages: string[]) {
  const result = parse(row);
  if (result.ok) throw new Error(`Unexpectedly compiled ${stringify(row)}`);
  for (const message of messages) expect(result.errors.join("\n")).toContain(message);
}
function subsets<T extends string>(values: readonly T[]): T[][] {
  return Array.from({ length: 2 ** values.length }, (_, mask) => values.filter((_, i) => (mask & (1 << i)) !== 0));
}
const request = "Original <request>";
const rawInput = "Raw turn input, not granted material";
const notesPath = "notes/run-42/working.md";
function turn(definition: ModeDefinition, workflowInputs: ModeWorkflowInputs, overrides: Partial<ModeTurnContext> = {}) {
  const { bundle: _bundle, ...snapshot } = definition;
  return parseModePromptTurn({
    runId: "run-42", stageId: "study", origin: "user", enteredStage: true, input: rawInput, artifactPaths: {},
    workflowInputs, workflowBudget: { ...definition.budget, roundsCompleted: 0, tokensUsed: 0 }, ...overrides,
  }, parseModeLaunchParams({ mode: snapshot.id, modeDefinition: snapshot }))!;
}
const noReads: ModeArtifactReader = async (path) => { throw new Error(`Undeclared context read: ${path}`); };
async function active(definition: ModeDefinition, claim: ModeTurnContext, read = noReads) {
  const state = new RuntimeModeState(definition.id, definition);
  await state.beginTurn(claim, read);
  return state;
}
function displayedInputs(prompt: string) {
  const block = /<workflow-inputs>\n([\s\S]*?)\n<\/workflow-inputs>/.exec(prompt);
  if (!block) throw new Error("Missing workflow input block");
  return JSON.parse(block[1]);
}

describe("P • stage permission × presentation", () => {
  for (const permission of ["inspect", "work"]) {
    for (const overlays of subsets(["goal", "todo", "background"])) {
      it(`${permission} with [${overlays}]`, async () => {
        const def = load(manifest({ permission }, { ui: { icon: "target", overlays } }));
        expect(def.composition).toEqual({ entry: "study", objective: false, rulesVersion: 2, ui: { icon: "target", overlays } });
        const state = await active(def, turn(def, { request }));
        expect(state.level()).toBe(permission === "inspect" ? "contract" : "agent");
        expect(state.isWorkflowInspect()).toBe(permission === "inspect");
        expect(state.offersAgentModeOnlyTools()).toBe(false);
        expect(def.stages[0]).toMatchObject({ loop: false, exit: [], composition: {
          inputs: ["request"], output: { history: false }, onPass: "finish",
        } });
      });
    }
  }
});

describe("IO • output channels × granted sources after a snapshot approval", () => {
  const approved = { scope: { artifactId: "scope", revision: 2, content: "Exact approved bytes.\n" } };
  for (const inputs of subsets(["request", "objective", "history", "approved:scope"])) {
    for (const primary of ["reply", "artifact:notes"]) {
      for (const writesHistory of [false, true]) {
        const output = writesHistory ? [primary, "history"] : [primary];
        it(`[${output}] with inputs [${inputs}]`, async () => {
          const def = load(manifest({}, { objective: "fromRequest", entry: "draft", artifacts: { notes, scope },
            stages: { draft, study: stage({ inputs, output }) } }));
          const granted = {
            ...(inputs.includes("request") && { request }), ...(inputs.includes("objective") && { objective: "Edited objective" }),
            ...(inputs.includes("history") && { history: ["Earlier handoff"] }), ...(inputs.includes("approved:scope") && { approved }),
          };
          const wire = { artifactPaths: { notes: notesPath }, origin: "approval" as const,
            workflowBudget: { ...def.budget, roundsCompleted: 1, tokensUsed: 12 } };
          expect(def.stages[1].composition?.inputs).toEqual(inputs);
          expect(def.stages[1].composition?.output).toEqual({ artifacts: primary === "reply" ? [] : ["notes"],
            reply: primary === "reply", history: writesHistory });
          const state = await active(def, turn(def, granted, wire));
          const prompt = state.instructions();
          expect(displayedInputs(prompt)).toEqual(granted);
          expect(prompt).not.toContain(rawInput);
          expect(prompt).toContain(primary === "reply" ? "no artifact output" : "declared output artifacts through CompleteStage: notes");
          state.recordWorkflowReply("This round's handoff");
          expect(state.workflowHandoff()).toBe(writesHistory ? "This round's handoff" : undefined);
          // Even an existing approval isn't automatically a grant to this stage.
          const wrong: ModeWorkflowInputs = { ...granted, approved };
          if (inputs.includes("approved:scope")) delete wrong.approved;
          expect(() => turn(def, wrong, wire)).toThrow("workflow inputs");
        });
      }
    }
  }
});

describe("G • gate × storage × this stage's output", () => {
  for (const kind of ["require", "check", "approve"]) {
    for (const storage of ["working", "snapshot"]) {
      for (const ownsOutput of [false, true]) {
        it(`${kind} ${storage} artifact with ${ownsOutput ? "matching output" : "reply output"}`, () => {
          const name = "artifact:nonempty";
          const gate = kind === "check" ? { check: { name, artifact: "item" } } : { [kind]: "item" };
          const row = manifest({ output: ownsOutput ? "artifact:item" : "reply", gates: [gate] }, {
            artifacts: { item: storage === "snapshot" ? scope : { ...notes, storage } },
          });
          const field = `stages.study.gates[0].${kind}: `;
          const errors = [];
          if (storage === "working" && kind === "approve") errors.push(field + "approval requires snapshot storage");
          if (!ownsOutput && (storage === "snapshot" || kind === "approve")) errors.push(field + "must refer to this stage's snapshot output");
          if (errors.length) return rejects(row, ...errors);
          expect(load(row).stages[0].exit).toEqual([{ kind, artifact: "item",
            ...(kind === "require" && { onFail: { retries: 0 } }), ...(kind === "check" && { name }),
          }]);
        });
      }
    }
  }
});

describe("T • explicit unmet self-edge", () => {
  for (const gated of [false, true]) for (const retry of [false, true]) {
    it(`gate=${gated}, unmet=${retry}`, () => {
      const row = manifest({ ...(gated && { gates: [requireNotes] }),
        next: { onPass: "finish", ...(retry && { onUnmet: "study" }) } }, { artifacts: { notes } });
      if (retry && !gated) return rejects(row, "stages.study.next.onUnmet: requires a gate");
      const result = load(row).stages[0];
      expect(result.loop).toBe(false);
      expect(result.exit.map(gate => gate.kind)).toEqual(gated ? ["require"] : []);
      expect(result.composition?.onPass).toBe("finish");
      expect(result.composition?.onUnmet).toEqual(retry ? { stage: "study", approval: "none" } : undefined);
    });
  }
});

describe("PGI • standing text × reminders × task material", () => {
  for (const named of [false, true]) for (const reminders of [false, true]) for (const grant of [false, true]) {
    it(`named=${named}, reminders=${reminders}, request=${grant}`, async () => {
      const def = load(manifest({ prompt: named ? ["second", "review"] : "review", inputs: grant ? ["request"] : [],
        ...(reminders && { guidance: ["helper", "review"] }) }, {
        prompts: { review: "Local review instructions.", second: "Read this first.", helper: "Private reminder." },
      }));
      const expected = named ? "Read this first.\n\nLocal review instructions." : "review";
      const granted = grant ? { request } : {};
      const state = await active(def, turn(def, granted));
      const prompt = state.instructions();
      expect(def.stages[0].prompt).toBe(expected);
      expect(prompt).toContain(`# Stage instructions\n${expected}\n\n`);
      expect(prompt.includes("Private reminder.")).toBe(reminders);
      // Registered list guidance wins over a same-name local prompt key.
      expect(prompt.includes("Check what changed since the last round")).toBe(reminders);
      expect(prompt.includes("Local review instructions.")).toBe(named);
      expect(displayedInputs(prompt)).toEqual(granted);
      expect(prompt.replace(/<workflow-inputs>[\s\S]*?<\/workflow-inputs>/, "")).not.toContain("Original");
      expect(state.isWorkflowInspect()).toBe(true);
    });
  }
});

describe("C • claim conditions in authored order", () => {
  it.each([
    ["first of two", 0, 2, "empty", ["Open round"]],
    ["first and last", 0, 1, "empty", ["Final round", "Open round"]],
    ["first unlimited", 0, null, "empty", ["Open round"]],
    ["later, history but not last", 1, 3, "present", ["Use handoff"]],
    ["later, last with history", 1, 2, "present", ["Final round", "Use handoff"]],
    ["later, last without handoff", 1, 2, "empty", ["Final round"]],
    ["later, unlimited without history grant", 1, null, "undeclared", []],
  ] as const)("%s", async (_label, roundsCompleted, maxTurns, history, expected) => {
    const study = stage({ inputs: history === "undeclared" ? [] : ["history"],
      guidance: { lastTurn: "final", hasHistory: "recall", firstTurn: "open" } });
    const def = load(manifest({}, { budget: { maxTurns }, prompts: { open: "Open round", recall: "Use handoff", final: "Final round" },
      entry: roundsCompleted ? "prior" : "study",
      stages: { ...(roundsCompleted && { prior: stage({ next: "study", output: ["reply", "history"] }) }), study } }));
    const state = await active(def, turn(def, history === "present" ? { history: ["Prior round"] } : {}, {
      enteredStage: true, origin: roundsCompleted ? "host" : "user", workflowBudget: { ...def.budget, roundsCompleted, tokensUsed: 0 },
    }));
    expect(state.instructions().split("\n").filter(l => l.startsWith("- ")).map(l => l.slice(2))).toEqual(expected);
    expect(state.instructions()).toContain("Review the notes.");
  });
});

it("applies all seven conditions in declaration order using cumulative stage usage and arrival", async () => {
  const guidance = [
    { when: "afterOnUnmet", text: "Retry branch" }, { when: "lastStageTurn", text: "Last stage round" },
    { when: "firstTurn", text: "First run round" }, { when: "lastTurn", text: "Last run round" },
    { when: "firstStageTurn", text: "First stage round" }, { when: "afterOnPass", text: "Passing branch" },
    { when: "hasHistory", text: "Read handoff" }, "budgetInPrompt",
  ];
  const def = load(manifest({ guidance, inputs: ["history"], budget: { maxTurns: 1, maxTokens: 80 } }, { budget: { maxTurns: 1 } }));
  const base = { roundsCompleted: 0, tokensUsed: 0, ...def.budget };
  const stageUsage = { roundsCompleted: 0, tokensUsed: 0, maxTurns: 1, maxTokens: 80 };
  const prompt = async (arrival: "onPass" | "onUnmet") => (await active(def, turn(def, { history: ["Passed notes"] }, {
    enteredStage: false, workflowBudget: { ...base, stageUsage: { ...stageUsage, arrival } },
  }))).instructions();
  const onPass = await prompt("onPass");
  const onUnmet = await prompt("onUnmet");
  const listed = (value: string) => value.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.slice(2));
  expect(listed(onPass).slice(0, -1)).toEqual(["Last stage round", "First run round", "Last run round", "First stage round", "Passing branch", "Read handoff"]);
  expect(listed(onUnmet).slice(0, -1)).toEqual(["Retry branch", "Last stage round", "First run round", "Last run round", "First stage round", "Read handoff"]);
  expect(onPass).toContain("Stage budget (cumulative across visits): 0 completed rounds / 1; 0 tokens used / 80.");
  expect(() => turn(def, {}, { workflowBudget: { ...base, stageUsage: { ...stageUsage, maxTurns: 2 } } })).toThrow("workflow stage budget");
});

it("admits working inputs and multiple outputs without treating either as approved bytes", async () => {
  const def = load(manifest({ inputs: [{ artifact: "notes" }, "request"], output: [{ artifact: "notes" }, "artifact:report", "reply"] }, {
    artifacts: { notes, report: {} },
  }));
  const wire = { artifactPaths: { notes: notesPath, report: "artifacts/run-42/report.md" } };
  const granted = { artifacts: { notes: "Working text </workflow-inputs>" }, request };
  const state = await active(def, turn(def, granted, wire));
  expect(displayedInputs(state.instructions())).toEqual(granted);
  expect(state.instructions()).toContain("declared output artifacts through CompleteStage: notes, report");
  expect(state.instructions()).toContain("reply in addition to the artifacts");
  expect(() => turn(def, { request }, wire)).toThrow("workflow inputs");
  expect(() => turn(def, { request, artifacts: { notes: "ok", report: "not granted" } }, wire)).toThrow("workflow inputs");
});

describe("B • independent run budget defaults, limits and explicit nulls", () => {
  for (const maxTurns of [undefined, null, 3]) for (const maxTokens of [undefined, null, 7]) {
    it(`turns=${maxTurns}, tokens=${maxTokens}`, async () => {
      const budget = { ...(maxTurns !== undefined && { maxTurns }), ...(maxTokens !== undefined && { maxTokens }) };
      const def = load(manifest({ guidance: ["budgetInPrompt"] }, { budget }));
      const turns = maxTurns ?? null;
      expect(def.budget).toEqual({ maxTurns: turns, maxTokens: maxTokens ?? null });
      const state = await active(def, turn(def, { request }));
      expect(state.instructions()).toContain(`0 completed rounds / ${turns ?? "unlimited"}; 0 tokens used / ${maxTokens ?? "unlimited"}`);
    });
  }
});

describe("F • accepted summary fallback × visible reply", () => {
  for (const fallback of [false, true]) for (const replied of [false, true]) for (const reply of [false, true]) {
    it(`fallback=${fallback}, visible=${replied}, reply channel=${reply}`, async () => {
      const def = load(manifest({ roundReplyFallback: fallback, output: [...(reply ? ["reply"] : []), "history"] }));
      const state = await active(def, turn(def, { request }));
      if (replied) state.recordWorkflowReply("Visible text");
      state.acceptWorkflowSummary("Accepted summary");
      expect(state.takeWorkflowReplyFallback()).toBe(reply && fallback && !replied ? "Accepted summary" : undefined);
      expect(state.takeWorkflowReplyFallback()).toBeUndefined();
      expect(state.workflowHandoff()).toBe(replied ? "Visible text" : undefined);
    });
  }
});

describe("K • frozen working context on entry × on compaction", () => {
  for (const enter of [false, true]) for (const compact of [false, true]) {
    it(`onEnter=${enter}, onCompaction=${compact}`, async () => {
      const def = load(manifest({}, { artifacts: { notes } }));
      const stage = def.stages[0];
      delete def.composition!.rulesVersion;
      stage.composition!.output = { history: false };
      stage.loop = true;
      if (enter) stage.onEnter = [{ kind: "artifact", artifact: "notes" }];
      if (compact) stage.onCompaction = [{ kind: "artifact", artifact: "notes" }];
      const claim = turn(def, { request }, { artifactPaths: { notes: notesPath } });
      const reads: string[] = [];
      let content = "";
      const read: ModeArtifactReader = async path => {
        reads.push(path);
        return content ? { status: "ok", text: content } : { status: "missing" };
      };
      const state = await active(def, claim, read);
      expect(state.instructions().includes("does not exist yet")).toBe(enter);
      content = "Updated working notes";
      expect(await state.afterCompaction(read)).toBe(compact);
      expect(state.instructions().includes(content)).toBe(compact);
      state.endTurn();
      content = "Next round's notes";
      await state.beginTurn({ ...claim, enteredStage: false }, read);
      expect(state.instructions()).not.toContain("does not exist yet");
      expect(state.instructions().includes(content)).toBe(compact);
      expect(reads).toEqual(Array(Number(enter) + 2 * Number(compact)).fill(notesPath));
    });
  }
});

// Boundary witnesses, not an exhaustive fuzzer for keys, IDs, paths or graphs.
describe("X • conflicting declarations and expressions outside manifest v1", () => {
  const artifactRoot = { artifacts: { notes, scope } };
  it.each([
    ["authored repeat", manifest({ repeat: "whileIncomplete" }), "stages.study.repeat: unknown key"],
    ["unknown output channel", manifest({ output: ["feedback"] }), "stages.study.output[0]"],
    ["duplicate output", manifest({ output: ["reply", "reply"] }), "stages.study.output"],
    ["undeclared output", manifest({ output: ["artifact:missing"] }, artifactRoot), "stages.study.output: unknown artifact missing"],
    ["unbound objective", manifest({ inputs: ["objective"] }), "stages.study.inputs: objective has no binding"],
    ["approved working file", manifest({ inputs: ["approved:notes"] }, artifactRoot), "stages.study.inputs[0]: expected a snapshot artifact"],
    ["approval bypass on rejection", manifest({}, { ...artifactRoot, entry: "draft", stages: {
      draft: { ...draft, next: { onPass: "study", onUnmet: { stage: "study", approval: "manual" } } },
      study: stage({ inputs: ["approved:scope"] }),
    } }), "stages.study.inputs: approved:scope can be reached without approval"],
    ["approval before content check", manifest({ output: "artifact:scope", gates: [approveScope, { require: "scope" }] }, artifactRoot),
      "stages.study.gates[0].approve: approval must be the last gate"],
    ["no gate target", manifest({ gates: [{ require: "absent" }] }), "stages.study.gates[0].require: unknown artifact absent"],
    ["unknown check", manifest({ gates: [{ check: { name: "all-tests-pass", artifact: "notes" } }] }, artifactRoot),
      "stages.study.gates[0].check.name: unknown registered check"],
    ["generic user ask", manifest({ gates: [{ ask: "user" }] }), "stages.study.gates[0].ask: unknown key"],
    ["auto start spelling", manifest({}, { stages: { study: stage({ next: { onPass: { stage: "end", approval: "auto" } } }), end: stage() } }),
      "stages.study.next.onPass.approval: expected manual or none"],
    ["pass cycle without exit", manifest({ next: { onPass: { stage: "study", approval: "manual" } } }), "cycle with no reachable normal exit"],
    ["conditional transition", manifest({ next: { if: "hasHistory", onPass: "finish" } }), "stages.study.next.if: unknown key"],
    ["numeric guidance condition", manifest({ guidance: [{ when: "tokensUsed > 2", text: "Wrap up." }] }), "stages.study.guidance[0].when: unknown condition"],
    ["conditional guidance reads raw input", manifest({ guidance: [{ when: "lastTurn", text: "Read {{run.input}}" }] }),
      "stages.study.guidance[0]: {{run.input}} is not allowed here"],
    ["guidance without standing instructions", manifest({ prompt: undefined, guidance: ["review"] }), "stages.study.prompt: expected nonempty text"],
    ["unresolved named instruction", manifest({ prompt: ["typo"] }), "stages.study.prompt: unknown prompt key typo"],
    ["missing conditional reminder", manifest({ guidance: { firstTurn: "typo" } }), "stages.study.guidance.firstTurn: unknown prompt key typo"],
    ["authored context", manifest({ context: { onCompaction: ["scope"] } }, artifactRoot), "stages.study.context: unknown key"],
    ["seeded snapshot", manifest({}, { artifacts: { scope: { ...scope, template: "templates/scope.md" } } }),
      "artifacts.scope.template: snapshots are created by submission, not seeded"],
    ["non-versioned snapshot path", manifest({}, { artifacts: { scope: { ...scope, path: notes.path } } }), "artifacts.scope.path: expected a portable relative file path"],
    ["invalid stage budget", manifest({ budget: { maxTurns: 0 } }), "stages.study.budget.maxTurns:"],
    ["zero budget", manifest({}, { budget: { maxTurns: 0 } }), "budget.maxTurns: expected an integer"],
    ["referenced private role missing", manifest({}, { subagents: ["agents/triage.md"] }), "subagents[0] (agents/triage.md): was not read"],
  ] as const)("%s", (_label, row, diagnostic) => rejects(row, diagnostic));
});

it("R • a private role's unknown tool is a warning, not a new grant or a blocked workflow", () => {
  const path = "agents/triage.md";
  const result = parse(manifest({}, { subagents: [path] }), { subagents: [{ path,
    text: "---\nname: triage\ndescription: Triage issues\ntools: Read, Hypothetical\n---\nReport the finding.\n",
  }] });
  if (!result.ok) throw new Error(result.errors.join("\n"));
  expect(result.warnings).toEqual([`subagents[0] (${path}): ignoring unknown tool "Hypothetical"`]);
  expect(result.definition.bundle).toMatchObject({ includeGlobalSubagents: false, subagents: [{ name: "triage", tools: ["Read"] }] });
  expect(result.definition.stages[0].permission).toBe("contract");
});
