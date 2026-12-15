import {
  BUILTIN_MODE_IDS,
  COMPOSED_MODE_EXPLICIT_MANIFEST_VERSION,
  COMPOSED_MODE_MANIFEST_VERSION_ERROR,
  COMPOSED_MODE_SNAPSHOT_VERSION,
  MODE_CHECKS,
  MODE_GUIDANCE,
  MODE_GUIDANCE_CONDITIONS,
  MODE_GUIDANCE_LIMIT,
  MODE_ICONS,
  MODE_INTERRUPT_POLICIES,
  MODE_LIMITS,
  MODE_OVERLAYS,
  isComposedModeManifestVersion,
  isModeId,
  type ComposedModeManifestVersion,
  type ModeArtifact,
  type ModeComposition,
  type ModeDestination,
  type ModeGate,
  type ModeInject,
  type ModeInput,
  type ModeParseOptions,
  type ModeParseResult,
  type ModeStageComposition,
  type ModeStage,
  type ModeStageGuidance,
} from "./mode-definition.js";
import { checkVariables, parseModeDefinition, readModeBudget } from "./mode-definition-parse.js";

type MapValue = Record<string, unknown>;
type Errors = string[];

function mapping(raw: unknown, at: string, keys: readonly string[] | null, errors: Errors): MapValue {
  if (!raw || typeof raw !== "object" || Object.getPrototypeOf(raw) !== Object.prototype) {
    errors.push(`${at}: expected a map`);
    return {};
  }
  const value = raw as MapValue;
  if (keys) for (const key of Object.keys(value)) {
    if (!keys.includes(key)) errors.push(`${at ? `${at}.` : ""}${key}: unknown key`);
  }
  return value;
}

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

function destination(raw: unknown, at: string, errors: Errors): ModeDestination {
  if (raw === "finish") return raw;
  if (isModeId(raw)) return { stage: raw, approval: "none" };
  const value = mapping(raw, at, ["stage", "approval"], errors);
  if (!isModeId(value.stage)) errors.push(`${at}.stage: expected a stage id`);
  if (value.approval !== undefined && value.approval !== "manual" && value.approval !== "none") {
    errors.push(`${at}.approval: expected manual or none`);
  }
  return { stage: isModeId(value.stage) ? value.stage : "", approval: value.approval === "manual" ? "manual" : "none" };
}

function readGates(raw: unknown, at: string, errors: Errors): ModeGate[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MODE_LIMITS.gatesPerStage) {
    errors.push(`${at}: expected at most ${MODE_LIMITS.gatesPerStage} gates`);
    return [];
  }
  const gates: ModeGate[] = [];
  raw.forEach((entry, index) => {
    const field = `${at}[${index}]`;
    const gate = mapping(entry, field, ["require", "approve", "check"], errors);
    if (Object.keys(gate).length !== 1) {
      errors.push(`${field}: expected exactly one gate action`);
      return;
    }
    if ("check" in gate) {
      const check = mapping(gate.check, `${field}.check`, ["name", "artifact"], errors);
      if (!choice(check.name, MODE_CHECKS)) errors.push(`${field}.check.name: unknown registered check`);
      else if (!isModeId(check.artifact)) errors.push(`${field}.check.artifact: expected an artifact id`);
      else gates.push({ kind: "check", name: check.name, artifact: check.artifact });
    } else if ("require" in gate && isModeId(gate.require)) {
      gates.push({ kind: "require", artifact: gate.require, onFail: { retries: 0 } });
    } else if ("approve" in gate && isModeId(gate.approve)) {
      if (index !== raw.length - 1) errors.push(`${field}.approve: approval must be the last gate`);
      gates.push({ kind: "approve", artifact: gate.approve });
    } else {
      errors.push(`${field}: expected an artifact id`);
    }
  });
  return gates;
}

function isInput(raw: unknown): raw is ModeInput {
  return raw === "request" || raw === "objective" || raw === "history"
    || (typeof raw === "string" && raw.startsWith("approved:") && isModeId(raw.slice(9)));
}

function isOutput(raw: unknown): raw is "reply" | "history" | `artifact:${string}` {
  return raw === "reply" || raw === "history"
    || (typeof raw === "string" && raw.startsWith("artifact:") && isModeId(raw.slice(9)));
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

function readContext(
  raw: unknown, at: string, artifacts: ReadonlySet<string>, snapshots: ReadonlyMap<string, string>, errors: Errors,
): Pick<ModeStage, "onEnter" | "onCompaction"> {
  const context = raw === undefined ? {} : mapping(raw, at, ["onEnter", "onCompaction"], errors);
  function event(key: "onEnter" | "onCompaction"): ModeInject[] {
    if (context[key] === undefined) return [];
    const field = `${at}.${key}`;
    return list(context[key], field, isModeId, errors, MODE_LIMITS.injectsPerEvent).map((artifact, i) => {
      if (!artifacts.has(artifact)) errors.push(`${field}[${i}]: unknown artifact ${artifact}`);
      else if (snapshots.has(artifact)) errors.push(`${field}[${i}]: read immutable snapshots through approved inputs`);
      return { kind: "artifact", artifact };
    });
  }
  return { onEnter: event("onEnter"), onCompaction: event("onCompaction") };
}

function readStageNext(
  raw: unknown, at: string, version: ComposedModeManifestVersion, gated: boolean, repeat: boolean, errors: Errors,
): Pick<ModeStageComposition, "onPass" | "onUnmet" | "onInterrupt"> {
  const field = `${at}.next`;
  const strict = version !== 1;
  const explicit = version === COMPOSED_MODE_EXPLICIT_MANIFEST_VERSION;
  if (raw === undefined && !explicit) {
    if (strict) errors.push(`${field}: required; expected a map`);
    return { onPass: "finish" };
  }
  if (!strict && typeof raw === "string") return { onPass: destination(raw, field, errors) };

  const branches: MapValue = raw === undefined ? {} : mapping(raw, field,
    strict ? ["onPass", "onUnmet", "onInterrupt"] : ["onPass", "onUnmet"], errors);
  if (strict && branches.onPass === undefined) {
    errors.push(`${field}.onPass: required${explicit ? "; expected finish or a stage destination" : ""}`);
  }
  const onPass: ModeDestination = branches.onPass === undefined ? "finish" : destination(branches.onPass, `${field}.onPass`, errors);

  const hasUnmet = strict ? Object.hasOwn(branches, "onUnmet") : branches.onUnmet !== undefined;
  // Wait and v3's none both compile without an unmet edge; neither is a snapshot destination.
  let onUnmet: ModeDestination | undefined;
  if (explicit && (!gated || repeat)) {
    if (branches.onUnmet !== "none") {
      errors.push(`${field}.onUnmet: ${hasUnmet ? "" : "required; "}expected none ${repeat ? "when repeat is used" : "on an ungated stage"}`);
    }
  } else if (explicit && (!hasUnmet || branches.onUnmet === "none")) {
    errors.push(`${field}.onUnmet: ${hasUnmet ? "" : "required; "}expected wait, finish or a stage destination`);
  } else if (hasUnmet) {
    if (!strict || branches.onUnmet !== "wait") onUnmet = destination(branches.onUnmet, `${field}.onUnmet`, errors);
    if (!gated) errors.push(`${field}.onUnmet: requires a gate`);
    if (repeat) errors.push(`${at}.repeat: cannot combine with next.onUnmet`);
  } else if (strict && gated && !repeat) {
    errors.push(`${field}.onUnmet: required on a gated stage without repeat`);
  }

  const onInterrupt = strict && choice(branches.onInterrupt, MODE_INTERRUPT_POLICIES) ? branches.onInterrupt : undefined;
  if (strict && onInterrupt === undefined) {
    errors.push(`${field}.onInterrupt: ${branches.onInterrupt === undefined ? "required; " : ""}expected pause or stop`);
  }
  return { onPass, ...(onUnmet !== undefined ? { onUnmet } : {}), ...(onInterrupt !== undefined ? { onInterrupt } : {}) };
}

function readStage(
  raw: unknown, at: string, version: ComposedModeManifestVersion, prompts: ReadonlyMap<string, string>,
  artifacts: ReadonlySet<string>, snapshots: ReadonlyMap<string, string>, errors: Errors,
) {
  const stage = mapping(raw, at, [
    "permission", "prompt", "inputs", "output", "guidance", "roundReplyFallback", "repeat",
    "gates", "next", "context",
  ], errors);
  if (stage.permission !== "work" && stage.permission !== "inspect") {
    errors.push(`${at}.permission: expected work or inspect`);
  }
  const prompt = compilePrompt(stage.prompt, `${at}.prompt`, prompts, errors);
  const inputs = stage.inputs === undefined ? ["request" as const] : list(stage.inputs, `${at}.inputs`, isInput, errors);
  const outputs = stage.output === undefined ? ["reply" as const] : list(
    Array.isArray(stage.output) ? stage.output : [stage.output], `${at}.output`, isOutput, errors,
  );
  const primary = outputs.filter((entry) => entry !== "history");
  if (primary.length !== 1) errors.push(`${at}.output: declare one reply or artifact, with optional history`);
  const artifact = primary.find((entry) => entry.startsWith("artifact:"))?.slice(9);
  const guidance = readGuidance(stage.guidance, `${at}.guidance`, prompts, artifacts, errors);
  const context = readContext(stage.context, `${at}.context`, artifacts, snapshots, errors);
  if (stage.repeat !== undefined && stage.repeat !== "whileIncomplete") {
    errors.push(`${at}.repeat: expected whileIncomplete`);
  }
  if (stage.roundReplyFallback !== undefined && typeof stage.roundReplyFallback !== "boolean") {
    errors.push(`${at}.roundReplyFallback: expected true or false`);
  }
  const exit = readGates(stage.gates, `${at}.gates`, errors);
  const loop = stage.repeat === "whileIncomplete";
  const composition: ModeStageComposition = {
    inputs, output: { ...(artifact ? { artifact } : {}), history: outputs.includes("history") },
    guidance, roundReplyFallback: stage.roundReplyFallback !== false,
    ...readStageNext(stage.next, at, version, exit.length > 0, loop, errors),
  };
  return {
    common: {
      permission: stage.permission === "inspect" ? "contract" : "agent",
      prompt,
      loop,
    },
    exit,
    context,
    composition,
  };
}

type Stages = Map<string, ReturnType<typeof readStage>>;

function target(branch: ModeDestination | undefined): string | undefined {
  return branch && branch !== "finish" ? branch.stage : undefined;
}

function checkGraph(entry: string, stages: Stages, snapshots: ReadonlySet<string>, errors: Errors): void {
  const reachable = new Set<string>();
  const queue = [entry];
  for (const id of queue) {
    if (reachable.has(id)) continue;
    const stage = stages.get(id);
    if (!stage) continue;
    reachable.add(id);
    for (const branch of [stage.composition.onPass, stage.composition.onUnmet]) {
      const next = target(branch);
      if (next) queue.push(next);
    }
  }
  for (const [id, stage] of stages) {
    const at = `stages.${id}`;
    if (!reachable.has(id)) errors.push(`${at}: unreachable from entry`);
    for (const key of ["onPass", "onUnmet"] as const) {
      const next = target(stage.composition[key]);
      if (next && !stages.has(next)) errors.push(`${at}.next.${key}: unknown stage ${next}`);
    }
  }
  // Include both outcomes and manual starts. Only the explicit unmet self-edge
  // is a retry of the same stage, rather than a forbidden transition cycle.
  const done = new Set<string>();
  const path: string[] = [];
  function visit(id: string): void {
    const stage = stages.get(id);
    if (!stage || done.has(id)) return;
    path.push(id);
    for (const branch of ["onPass", "onUnmet"] as const) {
      const next = target(stage.composition[branch]);
      if (!next || (branch === "onUnmet" && next === id)) continue;
      const cycle = path.indexOf(next);
      if (cycle >= 0) errors.push(`stages.${id}.next.${branch}: cycle ${[...path.slice(cycle), next].join(" -> ")}`);
      else visit(next);
    }
    path.pop();
    done.add(id);
  }
  for (const id of stages.keys()) visit(id);
  // An approval belongs to the latest submitted version. Resubmitting on
  // a later path can invalidate a previous approval even inside the same run.
  for (const artifact of snapshots) {
    const visited = new Set<string>();
    const queue: [string, boolean][] = [[entry, false]];
    for (const [id, approved] of queue) {
      const key = `${id}:${approved}`;
      if (visited.has(key)) continue;
      visited.add(key);
      const stage = stages.get(id);
      if (!stage) continue;
      if (!approved && stage.composition.inputs.includes(`approved:${artifact}`)) {
        errors.push(`stages.${id}.inputs: approved:${artifact} can be reached without approval`);
      }
      const retained = approved && stage.composition.output.artifact !== artifact;
      const approves = stage.exit.some((gate) => gate.kind === "approve" && gate.artifact === artifact);
      const pass = target(stage.composition.onPass);
      const unmet = target(stage.composition.onUnmet);
      if (pass) queue.push([pass, retained || approves]);
      if (unmet) queue.push([unmet, retained]);
    }
  }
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
  const version = isComposedModeManifestVersion(value.version) ? value.version : undefined;
  if (version === undefined) errors.push(COMPOSED_MODE_MANIFEST_VERSION_ERROR);
  if (!isModeId(value.id)) errors.push("id: expected a mode id");
  else if (choice(value.id, BUILTIN_MODE_IDS) !== (options.source === "builtin")) {
    errors.push("id: reserved for a built-in mode; save with a different id");
  }
  const entry = isModeId(value.entry) ? value.entry : "";
  if (!entry) errors.push("entry: expected a stage id");
  const objective = value.objective === "fromRequest";
  if (value.objective !== undefined && !objective) errors.push("objective: expected fromRequest");
  const ui = mapping(value.ui, "ui", ["icon", "overlays"], errors);
  const icon = choice(ui.icon, MODE_ICONS) ? ui.icon : "workflow";
  if (!choice(ui.icon, MODE_ICONS)) errors.push("ui.icon: expected a registered icon");
  const overlays = ui.overlays === undefined ? ["todo", "background"] as const : list(ui.overlays, "ui.overlays",
    (item): item is (typeof MODE_OVERLAYS)[number] => choice(item, MODE_OVERLAYS), errors);
  const composition: ModeComposition = { entry, objective, ui: { icon, overlays: [...overlays] } };

  const artifacts: [string, unknown][] = [];
  const snapshots = new Map<string, string>();
  const paths: string[] = [];
  for (const [id, item] of Object.entries(value.artifacts === undefined ? {} : mapping(value.artifacts, "artifacts", null, errors))) {
    const at = `artifacts.${id}`;
    const artifact = mapping(item, at, ["path", "headings", "storage", "template"], errors);
    const path = typeof artifact.path === "string" ? artifact.path.trim() : "";
    const snapshot = artifact.storage === "snapshot";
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
  const stages: Stages = new Map();
  const prompts = readPrompts(value.prompts, errors);
  const artifactIds = new Set(artifacts.map(([id]) => id));
  const stageEntries = Object.entries(mapping(value.stages, "stages", null, errors));
  if (stageEntries.length > MODE_LIMITS.stages) {
    return { ok: false, errors: [...errors, `stages: at most ${MODE_LIMITS.stages}`], warnings: [] };
  }
  for (const [id, rawStage] of stageEntries) {
    stages.set(id, readStage(rawStage, `stages.${id}`, version ?? 1, prompts, artifactIds, snapshots, errors));
  }
  if (!stages.has(entry)) errors.push("entry: unknown stage");
  for (const [id, stage] of stages) {
    const at = `stages.${id}`;
    const output = stage.composition.output.artifact;
    if (output && !artifacts.some(([artifact]) => artifact === output)) errors.push(`${at}.output: unknown artifact ${output}`);
    for (const [index, input] of stage.composition.inputs.entries()) {
      if (input === "objective" && !objective) errors.push(`${at}.inputs[${index}]: objective has no binding`);
      if (input.startsWith("approved:") && !snapshots.has(input.slice(9))) errors.push(`${at}.inputs[${index}]: expected a snapshot artifact`);
    }
    for (const [index, gate] of stage.exit.entries()) {
      if (!("artifact" in gate)) continue;
      const field = `${at}.gates[${index}].${gate.kind}`;
      if (!artifacts.some(([artifact]) => artifact === gate.artifact)) errors.push(`${field}: unknown artifact ${gate.artifact}`);
      else if (gate.kind === "approve" && !snapshots.has(gate.artifact)) errors.push(`${field}: approval requires snapshot storage`);
      if ((gate.kind === "approve" || snapshots.has(gate.artifact)) && gate.artifact !== output) {
        errors.push(`${field}: must refer to this stage's snapshot output`);
      }
    }
  }
  checkGraph(entry, stages, new Set(snapshots.keys()), errors);
  const budget = value.budget === undefined ? { maxTurns: null, maxTokens: null } : readModeBudget(value.budget, { errors }, 1);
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
        return composed ? { ...stage, ...composed.context, exit: composed.exit, composition: composed.composition } : stage;
      }),
    },
  };
}
