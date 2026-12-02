import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseStrictModeYaml } from "@pi-desktop/agent-runtime";
import { MAX_MODE_PROMPT_FIELDS, MODE_LIMITS, parseComposedModeDefinition } from "@pi-desktop/shared";
import { parseDocument, stringify } from "yaml";
import { readModeBundleFile, writeModePreference } from "./mode-bundle-storage";

function invalid(message: string) {
  return Object.assign(new Error(message), { errorCode: "MODE_DEFINITION_INVALID" });
}
function map(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Expected a prompt settings map");
  return value as Record<string, unknown>;
}
function read(source: string) {
  if (Buffer.byteLength(source) > MODE_LIMITS.fileBytes) throw invalid("Mode configuration is too large");
  const parsed = parseStrictModeYaml(source);
  if (!parsed.ok) throw invalid(parsed.errors.join("; "));
  return map(parsed.value);
}
function compile(recipe: Record<string, unknown>) {
  const result = parseComposedModeDefinition(recipe, "", { source: "builtin" });
  if (!result.ok) throw invalid(result.errors.join("; "));
  return result.definition;
}
function project(recipe: Record<string, unknown>) {
  const { prompts, stages, ...fixed } = recipe;
  const rows = Object.entries(map(stages)).map(([id, stage]) => {
    const { prompt, guidance, ...workflow } = map(stage);
    return { id, prompt, guidance, workflow };
  });
  return {
    fixed: { ...fixed, stages: Object.fromEntries(rows.map((r) => [r.id, r.workflow])) },
    editable: {
      prompts, references: Object.fromEntries(rows.map((r) => [r.id, r.prompt])),
      guidance: Object.fromEntries(rows.map((r) => [r.id, r.guidance ?? []])),
    },
  };
}

function protectedField(expected: unknown, actual: unknown, path = ""): string | undefined {
  if (isDeepStrictEqual(expected, actual)) return undefined;
  if (expected && actual && typeof expected === "object" && typeof actual === "object"
    && !Array.isArray(expected) && !Array.isArray(actual)) {
    const left = map(expected), right = map(actual);
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const changed = protectedField(left[key], right[key], path ? `${path}.${key}` : key);
      if (changed) return changed;
    }
  }
  return path || "mode";
}

/** Only local text and references cross this boundary, never a builtin permission or transition. */
export function builtinPromptSettings(root: string) {
  const dir = join(root, ".builtin-prompts");
  function check(shipped: string, incoming: string) {
    const recipe = read(incoming);
    compile(recipe);
    const { fixed, editable } = project(recipe);
    const changed = protectedField(project(read(shipped)).fixed, fixed);
    if (changed) throw invalid(`${changed}: builtin workflow fields are fixed; copy the mode to change its workflow`);
    return editable;
  }
  return {
    check,
    async save(id: string, shipped: string, incoming: string) {
      const content = stringify(check(shipped, incoming));
      if (Buffer.byteLength(content) > MODE_LIMITS.fileBytes) throw invalid("Prompt settings are too large");
      await writeModePreference(dir, id + ".yaml", content);
    },
    async load(id: string, shipped: string) {
      const file = await readModeBundleFile(dir, id + ".yaml", MODE_LIMITS.fileBytes);
      if (file.problem) throw invalid(file.problem);
      if (file.text === null) return undefined;
      const overlay = read(file.text);
      const recipe = read(shipped);
      // Render the overlay onto the authored YAML nodes so a prompt edit doesn't
      // expand unrelated flow collections or discard the shipped quoting style.
      const doc = parseDocument(shipped);
      const stages = map(recipe.stages);
      const refs = map(overlay.references);
      const guidance = overlay.guidance === undefined ? {} : map(overlay.guidance);
      if (Object.keys(overlay).some(k => !["prompts", "references", "guidance"].includes(k))
        || [...Object.keys(refs), ...Object.keys(guidance)].some(k => !Object.hasOwn(stages, k))) throw invalid("Invalid builtin prompt settings");
      const defaults = map(recipe.prompts ?? {});
      const prompts: Record<string, unknown> = overlay.prompts === undefined ? {} : map(overlay.prompts);
      recipe.prompts = prompts;
      for (const [stageId, value] of Object.entries(stages)) {
        const stage = map(value);
        if (Object.hasOwn(refs, stageId)) stage.prompt = refs[stageId];
        if (Object.hasOwn(guidance, stageId)) {
          stage.guidance = guidance[stageId]; // A saved array or an empty mapping is an explicit choice.
        } else if (stage.guidance && !Array.isArray(stage.guidance)) {
          // Pre-guidance overlays replaced the entire prompt table. Supply only
          // missing text needed by the inherited bindings, never a deleted stage prompt.
          const bindings = map(stage.guidance);
          for (const [when, key] of Object.entries(bindings)) {
            if (typeof key !== "string") continue;
            if (Object.hasOwn(prompts, key)) {
              // A coincidentally named old field wasn't authored as conditional guidance.
              if (prompts[key] !== defaults[key]) delete bindings[when];
              continue;
            }
            if (Object.keys(prompts).length < MAX_MODE_PROMPT_FIELDS) prompts[key] = defaults[key];
            else delete bindings[when]; // Keep all the user's fields when their table is full.
          }
        }
        doc.setIn(["stages", stageId, "prompt"], doc.createNode(stage.prompt, { flow: true }));
        const path = ["stages", stageId, "guidance"];
        // save() records [] even for a shipped stage with no guidance field.
        if (stage.guidance !== undefined && (doc.hasIn(path) || !Array.isArray(stage.guidance) || stage.guidance.length)) {
          doc.setIn(path, doc.createNode(stage.guidance, { flow: true }));
        }
      }
      doc.set("prompts", doc.createNode(prompts));
      return { source: doc.toString({ flowCollectionPadding: false, lineWidth: 0 }), definition: compile(recipe) };
    },
  };
}
