import {
  BUILTIN_MODE_IDS,
  COMPOSED_MODE_MANIFEST_VERSION_ERROR,
  COMPOSED_MODE_SNAPSHOT_VERSION,
  MODE_GUIDANCE,
  MODE_GUIDANCE_CONDITIONS,
  MODE_GUIDANCE_LIMIT,
  MODE_ICONS,
  MODE_LIMITS,
  MODE_OVERLAYS,
  isComposedModeManifestVersion,
  isModeId,
  type ModeArtifact,
  type ModeComposition,
  type ModeParseOptions,
  type ModeParseResult,
  type ModeStageComposition,
  type ModeStageGuidance,
} from "./mode-definition.js";
import { checkVariables, parseModeDefinition, readModeBudget } from "./mode-definition-parse.js";
import { checkArtifactInput, mapping, normalizeStageId, readInputs, readOutputs, readStageObjective } from "./mode-composition-fields.js";
import { readGates, readStageNext, validateStageGraph } from "./mode-composition-routes.js";

type Errors = string[];

function choice<T extends string>(raw: unknown, allowed: readonly T[]): raw is T {
  return allowed.some((value) => value === raw);
}

function list<T extends string>(
  raw: unknown, at: string, accepts: (value: unknown) => value is T, errors: Errors, limit = 32,
): T[] {
  if (!Array.isArray(raw) || raw.length > limit) {
    errors.push(`${at}: expected a list of at most ${limit} entries`);
    return [];
  }
  const entries: T[] = [];
  raw.forEach((value, index) => {
    if (!accepts(value)) errors.push(`${at}[${index}]: unknown or invalid value`);
    else if (entries.includes(value)) errors.push(`${at}[${index}]: duplicate value`);
    else entries.push(value);
  });
  return entries;
}

export const MAX_MODE_PROMPT_FIELDS = 32;

// Definition-local names, not executable IDs. Count code points, and never
// normalize, trim or case-fold a name on the way into the lookup table.
export function isModePromptKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-z\p{Script=Han}][A-Za-z0-9_\p{Script=Han}-]{0,63}$/u.test(value)
    && value !== "prototype" && !Object.hasOwn(Object.prototype, value);
}

function readPrompts(raw: unknown, errors: Errors): ReadonlyMap<string, string> {
  const prompts = new Map<string, string>();
  if (raw === undefined) return prompts;
  const entries = Object.entries(mapping(raw, "prompts", null, errors));
  if (entries.length > MAX_MODE_PROMPT_FIELDS) {
    errors.push(`prompts: at most ${MAX_MODE_PROMPT_FIELDS} entries`);
    return prompts;
  }
  for (const [key, text] of entries) {
    if (!isModePromptKey(key)) errors.push(`prompts.${key}: invalid or reserved prompt key`);
    else if (typeof text !== "string" || !text.trim()) errors.push(`prompts.${key}: expected nonempty text`);
    else if (new TextEncoder().encode(text).length > MODE_LIMITS.promptBytes) {
      errors.push(`prompts.${key}: larger than ${MODE_LIMITS.promptBytes} bytes`);
    } else prompts.set(key, text.trim());
  }
  return prompts;
}

// Resolve here, not during a run: the snapshot stores only the selected text,
// and the common stage parser validates its bytes and variables as usual.
function compilePrompt(raw: unknown, at: string, prompts: ReadonlyMap<string, string>, errors: Errors): string {
  if (typeof raw === "string" && raw.trim()) return raw;
  if (!Array.isArray(raw) || !raw.length) {
    errors.push(`${at}: expected nonempty text or a nonempty list of prompt keys`);
    return "";
  }
  const keys = list(raw, at, isModePromptKey, errors);
  const parts: string[] = [];
  for (const key of keys) {
    const text = prompts.get(key);
    if (text === undefined) errors.push(`${at}: unknown prompt key ${key}`);
    else parts.push(text);
  }
  return parts.join("\n\n");
}

function readGuidance(
  raw: unknown, at: string, prompts: ReadonlyMap<string, string>, artifacts: ReadonlySet<string>, errors: Errors,
): ModeStageGuidance[] {
  if (raw === undefined) return [];
  const entries: ModeStageGuidance[] = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  function addConditional(when: (typeof MODE_GUIDANCE_CONDITIONS)[number], text: string, field: string) {
    checkVariables(text, field, { input: false, artifacts: true }, artifacts, { errors });
    bytes += encoder.encode(text).length;
    entries.push({ when, text });
  }
  if (!Array.isArray(raw)) {
    const conditions = mapping(raw, at, MODE_GUIDANCE_CONDITIONS, errors);
    for (const [when, key] of Object.entries(conditions)) {
      if (!choice(when, MODE_GUIDANCE_CONDITIONS)) continue;
      const field = `${at}.${when}`;
      if (!isModePromptKey(key)) { errors.push(`${field}: expected a prompt key`); continue; }
      const text = prompts.get(key);
      if (text === undefined) errors.push(`${field}: unknown prompt key ${key}`);
      else addConditional(when, text, field);
    }
    if (bytes > MODE_LIMITS.promptBytes) errors.push(`${at}: larger than ${MODE_LIMITS.promptBytes} bytes of custom text`);
    return entries;
  }
  if (raw.length > MODE_GUIDANCE_LIMIT) {
    errors.push(`${at}: expected a list of at most ${MODE_GUIDANCE_LIMIT} entries`);
    return entries;
  }
  const seen = new Set<string>();
  for (const [index, key] of raw.entries()) {
    const field = `${at}[${index}]`;
    if (typeof key !== "string") {
      const rule = mapping(key, field, ["when", "text"], errors);
      if (!choice(rule.when, MODE_GUIDANCE_CONDITIONS)) errors.push(`${field}.when: unknown condition`);
      else if (typeof rule.text !== "string" || !rule.text.trim()) errors.push(`${field}.text: expected nonempty text`);
      else addConditional(rule.when, rule.text.trim(), field);
      continue;
    }
    if (!isModePromptKey(key) || seen.has(key)) {
      errors.push(`${field}: duplicate or invalid guidance key`);
      continue;
    }
    seen.add(key);
    const text = prompts.get(key);
    if (choice(key, MODE_GUIDANCE)) entries.push(key); // Registered names retain their builtin behavior.
    else if (text !== undefined) {
      checkVariables(text, field, { input: true, artifacts: true }, artifacts, { errors });
      bytes += encoder.encode(text).length;
      entries.push({ text });
    }
    else errors.push(`${field}: unknown guidance key ${key}`);
  }
  if (bytes > MODE_LIMITS.promptBytes) errors.push(`${at}: larger than ${MODE_LIMITS.promptBytes} bytes of custom text`);
  return entries;
}

function readStage(
  raw: unknown, at: string, prompts: ReadonlyMap<string, string>, artifacts: ReadonlySet<string>,
  resolveStage: Parameters<typeof readStageNext>[3], errors: Errors,
) {
  const stage = mapping(raw, at, [
    "permission", "execution", "prompt", "inputs", "output", "guidance", "roundReplyFallback", "gates", "next", "objective", "budget",
  ], errors);
  if (stage.permission !== "work" && stage.permission !== "inspect") errors.push(`${at}.permission: expected work or inspect`);
  const execution = choice(stage.execution, ["direct", "ptc"] as const) ? stage.execution : undefined;
  if (stage.execution !== undefined && !execution) errors.push(`${at}.execution: expected direct or ptc`);
  const prompt = compilePrompt(stage.prompt, `${at}.prompt`, prompts, errors);
  const inputs = readInputs(stage.inputs, `${at}.inputs`, errors);
  const output = readOutputs(stage.output, `${at}.output`, errors);
  const objective = readStageObjective(stage.objective, `${at}.objective`, errors);
  const budget = stage.budget === undefined ? undefined : readModeBudget(stage.budget, { errors }, 1, `${at}.budget`, null);
  const guidance = readGuidance(stage.guidance, `${at}.guidance`, prompts, artifacts, errors);
  if (stage.roundReplyFallback !== undefined && typeof stage.roundReplyFallback !== "boolean") {
    errors.push(`${at}.roundReplyFallback: expected true or false`);
  }
  const { exit, gateIds } = readGates(stage.gates, `${at}.gates`, errors);
  const composition: ModeStageComposition = {
    inputs, output, guidance, roundReplyFallback: stage.roundReplyFallback !== false,
    ...(gateIds.some((id) => id !== null) ? { gateIds } : {}),
    ...(objective !== undefined ? { objective } : {}), ...(budget ? { budget } : {}),
    ...readStageNext(stage.next, `${at}.next`, gateIds, resolveStage, errors),
  };
  return { common: { permission: stage.permission === "inspect" ? "contract" : "agent", prompt }, execution, exit, composition };
}

function pathsOverlap(left: string, right: string): boolean {
  const segments = left.toLowerCase().split("/");
  const other = right.toLowerCase().split("/");
  for (let index = 0; index < Math.min(segments.length, other.length); index++) {
    const a = segments[index];
    const b = other[index];
    if (a === b) continue;
    const revision = a.startsWith("{revision}") ? a : b;
    const fixed = revision === a ? b : a;
    const suffix = revision.slice("{revision}".length);
    if (revision.startsWith("{revision}") && fixed.endsWith(suffix)
      && /^[1-9][0-9]*$/.test(fixed.slice(0, fixed.length - suffix.length))) continue;
    // A literal UUID could equal a run directory; reject possible aliases,
    // including cases where one artifact would occupy another's directory.
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    if ((a === "{runid}" && uuid.test(b)) || (b === "{runid}" && uuid.test(a))) continue;
    return false;
  }
  return true;
}

/** Compile an explicit manifest version into the self-contained v2 snapshot.
 * The unversioned bundle and Markdown parser do not accept this grammar. */
export function parseComposedModeDefinition(raw: unknown, body: string, options: ModeParseOptions): ModeParseResult {
  const errors: Errors = [];
  const value = mapping(raw, "", ["version", "id", "label", "description", "ui", "entry", "objective", "budget", "prompts", "artifacts", "stages", "returnTo"], errors);
  if (!isComposedModeManifestVersion(value.version)) errors.push(COMPOSED_MODE_MANIFEST_VERSION_ERROR);
  if (!isModeId(value.id)) errors.push("id: expected a mode id");
  else if (choice(value.id, BUILTIN_MODE_IDS) !== (options.source === "builtin")) {
    errors.push("id: reserved for a built-in mode; save with a different id");
  }
  const rootObjective = value.objective === "fromRequest";
  if (value.objective !== undefined && !rootObjective) errors.push("objective: expected fromRequest");
  const ui = mapping(value.ui, "ui", ["icon", "overlays"], errors);
  const icon = choice(ui.icon, MODE_ICONS) ? ui.icon : "workflow";
  if (!choice(ui.icon, MODE_ICONS)) errors.push("ui.icon: expected a registered icon");
  const overlays = ui.overlays === undefined ? ["todo", "background"] as const : list(ui.overlays, "ui.overlays",
    (item): item is (typeof MODE_OVERLAYS)[number] => choice(item, MODE_OVERLAYS), errors);

  const artifacts: [string, unknown][] = [];
  const snapshots = new Map<string, string>();
  const paths: string[] = [];
  for (const [id, item] of Object.entries(value.artifacts === undefined ? {} : mapping(value.artifacts, "artifacts", null, errors))) {
    const at = `artifacts.${id}`;
    const artifact = mapping(item, at, ["path", "headings", "storage", "template"], errors);
    const snapshot = artifact.storage === "snapshot";
    const path = artifact.path === undefined
      ? `artifacts/{runId}/${id}${snapshot ? "/{revision}" : ""}.md`
      : typeof artifact.path === "string" ? artifact.path.trim() : "";
    if (artifact.storage !== undefined && !snapshot && artifact.storage !== "working") errors.push(`${at}.storage: expected working or snapshot`);
    const segments = path.split("/");
    const runSegments = segments.filter((segment) => segment === "{runId}").length;
    const revisionSegments = segments.filter((segment) => /^\{revision\}(?:\.[a-zA-Z0-9]+)?$/.test(segment)).length;
    const variableFree = path.replaceAll("{runId}", "run-id").replaceAll("{revision}", "revision");
    const expanded = path.replaceAll("{runId}", "00000000-0000-0000-0000-000000000000").replaceAll("{revision}", "9223372036854775807");
    const safeSegment = (segment: string) => /^[a-zA-Z0-9._-]+$/.test(segment) && segment !== "." && segment !== ".."
      && !segment.endsWith(".") && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment);
    if (runSegments !== 1 || segments.at(-1) === "{runId}" || !variableFree.split("/").every(safeSegment)
      || path.split("{runId}").length !== 2 || path.split("{revision}").length !== (snapshot ? 2 : 1)
      || revisionSegments !== (snapshot ? 1 : 0) || expanded.length > 300) {
      errors.push(`${at}.path: expected a portable relative file path with a {runId} directory${snapshot ? " and a distinct {revision} segment" : ""}`);
    }
    if (paths.some((other) => pathsOverlap(path, other))) errors.push(`${at}.path: conflicts with another artifact path`);
    paths.push(path);
    if (snapshot) {
      if (artifact.template !== undefined) errors.push(`${at}.template: snapshots are created by submission, not seeded`);
      snapshots.set(id, path);
    }
    artifacts.push([id, {
      path: path.replaceAll("{runId}", "{{run.id}}").replaceAll("{revision}", "revision"),
      requiredHeadings: artifact.headings,
      template: artifact.template,
    }]);
  }
  const stages = new Map<string, ReturnType<typeof readStage>>();
  const prompts = readPrompts(value.prompts, errors);
  const artifactIds = new Set(artifacts.map(([id]) => id));
  const stageEntries = Object.entries(mapping(value.stages, "stages", null, errors));
  if (stageEntries.length > MODE_LIMITS.stages) {
    return { ok: false, errors: [...errors, `stages: at most ${MODE_LIMITS.stages}`], warnings: [] };
  }
  const authoredIds = new Map<string, string>();
  const wireIds = new Map<string, string>();
  for (const [id] of stageEntries) {
    const normalized = normalizeStageId(id);
    if (!normalized) errors.push(`stages.${id}: invalid stage id; use letters, digits and dashes (max 40 after normalization)`);
    else if (authoredIds.has(normalized)) errors.push(`stages.${id}: stage ID collides with ${authoredIds.get(normalized)}`);
    else {
      authoredIds.set(normalized, id);
      wireIds.set(id, normalized);
    }
  }
  function resolveStage(raw: unknown, at: string): string | undefined {
    if (typeof raw !== "string" || !normalizeStageId(raw)) errors.push(`${at}: expected a stage id`);
    else if (!wireIds.has(raw)) errors.push(`${at}: unknown stage ${raw}`);
    else return wireIds.get(raw);
    return undefined;
  }
  const entry = resolveStage(value.entry, "entry") ?? "";
  for (const [id, rawStage] of stageEntries) {
    const normalized = wireIds.get(id);
    if (normalized) stages.set(normalized, readStage(rawStage, `stages.${id}`, prompts, artifactIds, resolveStage, errors));
  }
  const objective = rootObjective || [...stages.values()].some((stage) => stage.composition.objective !== undefined);
  const composition: ModeComposition = { entry, objective, rulesVersion: 2, ui: { icon, overlays: [...overlays] } };
  for (const [id, stage] of stages) {
    const at = `stages.${authoredIds.get(id)}`;
    const outputs = stage.composition.output.artifacts ?? [];
    for (const output of outputs) if (!artifactIds.has(output)) errors.push(`${at}.output: unknown artifact ${output}`);
    for (const [index, input] of stage.composition.inputs.entries()) {
      checkArtifactInput(input, `${at}.inputs[${index}]`, artifactIds, snapshots, errors);
    }
    if (stage.composition.objective !== undefined) {
      checkArtifactInput(stage.composition.objective, `${at}.objective`, artifactIds, snapshots, errors);
    }
    for (const [index, gate] of stage.exit.entries()) {
      if (!("artifact" in gate)) continue;
      const field = `${at}.gates[${index}].${gate.kind}`;
      if (!artifactIds.has(gate.artifact)) errors.push(`${field}: unknown artifact ${gate.artifact}`);
      else if (gate.kind === "approve" && !snapshots.has(gate.artifact)) errors.push(`${field}: approval requires snapshot storage`);
      if ((gate.kind === "approve" || snapshots.has(gate.artifact)) && !outputs.includes(gate.artifact)) {
        errors.push(`${field}: must refer to this stage's snapshot output`);
      }
    }
  }
  if (entry && errors.length === 0) validateStageGraph(entry, stages, authoredIds, snapshots.keys(), rootObjective, errors);
  const budget = readModeBudget(value.budget, { errors }, 1, "budget", null);
  const common = parseModeDefinition({
    name: value.id, label: value.label, description: value.description, returnTo: value.returnTo,
    artifacts: Object.fromEntries(artifacts),
    stages: Object.fromEntries([...stages].map(([id, stage]) => [id, stage.common])),
  }, body, options);
  if (!common.ok) errors.push(...common.errors);
  const warnings = common.warnings.filter((warning) => !warning.includes("unreachable from the first stage"));
  if (!common.ok || errors.length) return { ok: false, errors, warnings };

  const normalizedArtifacts: ModeArtifact[] = common.definition.artifacts.map((artifact) => {
    const path = snapshots.get(artifact.id);
    return path === undefined ? artifact : {
      ...artifact, storage: "snapshot", path: path.replaceAll("{runId}", "{{run.id}}").replaceAll("{revision}", "{{artifact.revision}}"),
    };
  });
  for (const artifact of normalizedArtifacts) {
    if (artifact.requiredHeadings.some((heading) => !heading.trim())) {
      errors.push(`artifacts.${artifact.id}.headings: heading must not be empty`);
    }
  }
  if (errors.length) return { ok: false, errors, warnings };
  return {
    ok: true, warnings,
    definition: {
      ...common.definition, version: COMPOSED_MODE_SNAPSHOT_VERSION, composition, artifacts: normalizedArtifacts, budget,
      stages: common.definition.stages.map((stage) => {
        const composed = stages.get(stage.id);
        return composed ? {
          ...stage, exit: composed.exit, composition: composed.composition,
          ...(composed.execution ? { execution: composed.execution } : {}),
        } : stage;
      }),
    },
  };
}
