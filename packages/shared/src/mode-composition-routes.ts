import {
  MODE_LIMITS, isModeId, type ModeCheck, type ModeDestination, type ModeGate, type ModeStageComposition,
} from "./mode-definition.js";
import { isMapping, mapping } from "./mode-composition-fields.js";
import { stageRoutes, type GraphStage } from "./mode-stage-routes.js";

type UnmetDestination = ModeDestination | "wait";
type StageRouteFields = Pick<ModeStageComposition, "onPass" | "onUnmet" | "onInterrupt" | "unmetWait" | "passById" | "unmetById">;
type ResolveStage = (raw: unknown, at: string) => string | undefined;
const ACTIONS = ["require", "check", "approve"] as const;
const RESERVED_GATE_IDS = new Set(["all", "default", "stage", "approval", "start", "constructor", "prototype"]);

function checkName(raw: unknown): ModeCheck | undefined {
  if (raw === "check:nonempty" || raw === "artifact:nonempty") return "artifact:nonempty";
  if (raw === "check:evidence" || raw === "artifact:evidence") return "artifact:evidence";
  return undefined;
}

export function readGates(raw: unknown, at: string, errors: string[]): { exit: ModeGate[]; gateIds: (string | null)[] } {
  const exit: ModeGate[] = [];
  const gateIds: (string | null)[] = [];
  if (raw === undefined) return { exit, gateIds };
  if (!Array.isArray(raw) || raw.length > MODE_LIMITS.gatesPerStage) {
    errors.push(`${at}: expected at most ${MODE_LIMITS.gatesPerStage} gates`);
    return { exit, gateIds };
  }
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const field = `${at}[${index}]`;
    const gate = mapping(entry, field, ["id", ...ACTIONS], errors);
    const actions = ACTIONS.filter((action) => Object.hasOwn(gate, action));
    if (actions.length !== 1) {
      errors.push(`${field}: expected exactly one gate action`);
      continue;
    }
    const action = actions[0];
    const config = action === "check" || isMapping(gate[action])
      ? mapping(gate[action], `${field}.${action}`, action === "check" ? ["id", "artifact", "name"] : ["id", "artifact"], errors)
      : { artifact: gate[action] };
    if (gate.id !== undefined && config.id !== undefined) errors.push(`${field}.id: declare the gate ID only once`);
    const id = gate.id === undefined ? config.id : gate.id;
    const idPath = `${field}${gate.id === undefined ? `.${action}` : ""}.id`;
    let validId: string | null = null;
    if (id !== undefined) {
      if (!isModeId(id) || RESERVED_GATE_IDS.has(id)) errors.push(`${idPath}: invalid or reserved gate ID`);
      else if (seen.has(id)) errors.push(`${idPath}: duplicate gate ID ${id}`);
      else { seen.add(id); validId = id; }
    }
    const artifact = config.artifact;
    if (!isModeId(artifact)) {
      errors.push(`${field}.${action}${action === "check" ? ".artifact" : ""}: expected an artifact id`);
      continue;
    }
    if (action === "check") {
      const name = checkName(config.name);
      if (!name) { errors.push(`${field}.check.name: unknown registered check`); continue; }
      exit.push({ kind: "check", name, artifact });
    } else if (action === "require") {
      exit.push({ kind: "require", artifact, onFail: { retries: 0 } });
    } else {
      if (index !== raw.length - 1) errors.push(`${field}.approve: approval must be the last gate`);
      exit.push({ kind: "approve", artifact });
    }
    gateIds.push(validId);
  }
  return { exit, gateIds };
}

function destination(raw: unknown, at: string, resolve: ResolveStage, errors: string[]): ModeDestination {
  if (raw === "finish") return raw;
  if (typeof raw === "string") return { stage: resolve(raw, at) ?? "", approval: "none" };
  const value = mapping(raw, at, ["stage", "approval", "start"], errors);
  if (value.approval !== undefined && value.start !== undefined) errors.push(`${at}: declare approval or start, not both`);
  if (value.approval !== undefined && value.approval !== "manual" && value.approval !== "none") {
    errors.push(`${at}.approval: expected manual or none`);
  }
  if (value.start !== undefined && value.start !== "manual" && value.start !== "automatic") {
    errors.push(`${at}.start: expected automatic or manual`);
  }
  return { stage: resolve(value.stage, `${at}.stage`) ?? "", approval: value.approval === "manual" || value.start === "manual" ? "manual" : "none" };
}

function readBranch<T extends UnmetDestination>(
  raw: unknown, at: string, gateIds: ReadonlySet<string | null>, errors: string[], parse: (raw: unknown, at: string) => T,
): { all?: T; byId?: Record<string, T> } {
  if (raw === undefined) return {};
  if (!isMapping(raw) || Object.hasOwn(raw, "stage")) return { all: parse(raw, at) };
  let all: T | undefined;
  const scoped: [string, T][] = [];
  for (const [id, target] of Object.entries(raw)) {
    const field = `${at}.${id}`;
    if (id === "all") all = parse(target, field);
    else if (!gateIds.has(id)) errors.push(`${field}: unknown gate ID ${id} for this stage`);
    else scoped.push([id, parse(target, field)]);
  }
  return { all, ...(scoped.length ? { byId: Object.fromEntries(scoped) } : {}) };
}

export function readStageNext(
  raw: unknown, at: string, gateIds: (string | null)[], resolve: ResolveStage, errors: string[],
): StageRouteFields {
  // Preserve the existing scalar shorthand without a version-specific dialect.
  const value = raw === undefined ? {} : typeof raw === "string" ? { onPass: raw }
    : mapping(raw, at, ["onPass", "onUnmet", "onInterrupt"], errors);
  const ids = new Set(gateIds);
  const asDestination = (input: unknown, field: string) => destination(input, field, resolve, errors);
  const pass = readBranch(value.onPass, `${at}.onPass`, ids, errors, asDestination);
  let unmet: ReturnType<typeof readBranch<UnmetDestination>> = {};
  if (!gateIds.length && value.onUnmet !== undefined && value.onUnmet !== "none") {
    errors.push(`${at}.onUnmet: requires a gate; use none on an ungated stage`);
  } else if (gateIds.length) {
    if (value.onUnmet === "none") errors.push(`${at}.onUnmet: none is only valid on an ungated stage`);
    else unmet = readBranch(value.onUnmet, `${at}.onUnmet`, ids, errors,
      (input, field) => input === "wait" ? input : asDestination(input, field));
  }
  const onInterrupt = value.onInterrupt;
  if (onInterrupt !== undefined && onInterrupt !== "pause" && onInterrupt !== "stop") errors.push(`${at}.onInterrupt: expected pause or stop`);
  return {
    onPass: pass.all ?? "finish",
    ...(pass.byId ? { passById: pass.byId } : {}),
    ...(unmet.all === "wait" ? { unmetWait: true } : unmet.all ? { onUnmet: unmet.all } : {}),
    ...(unmet.byId ? { unmetById: unmet.byId } : {}),
    ...(onInterrupt === "pause" || onInterrupt === "stop" ? { onInterrupt } : {}),
  };
}

export function validateStageGraph(
  entry: string, stages: ReadonlyMap<string, GraphStage>, authoredIds: ReadonlyMap<string, string>,
  snapshots: Iterable<string>, rootObjective: boolean, errors: string[],
): void {
  const byStage = new Map([...stages].map(([id, stage]) => [id, stageRoutes(stage)]));
  const edges = new Map([...byStage].map(([id, routes]) => [id, routes.flatMap(({ to }) => typeof to === "object" ? [to.stage] : [])]));
  const label = (id: string) => authoredIds.get(id) ?? id;
  const reachable = new Set<string>();
  const queue = [entry];
  for (const id of queue) {
    if (reachable.has(id) || !stages.has(id)) continue;
    reachable.add(id);
    queue.push(...(edges.get(id) ?? []));
  }
  for (const id of stages.keys()) if (!reachable.has(id)) errors.push(`stages.${label(id)}: unreachable from entry`);

  // Reverse reachability from a terminal finish distinguishes an escapable retry from a trapped cycle.
  const canFinish = new Set([...byStage].flatMap(([id, routes]) => routes.some(({ to }) => to === "finish") ? [id] : []));
  for (const end of canFinish) {
    for (const [id, targets] of edges) if (targets.includes(end)) canFinish.add(id);
  }
  const done = new Set<string>();
  const path: string[] = [];
  function visit(id: string): void {
    if (canFinish.has(id) || done.has(id) || !stages.has(id)) return;
    const cycle = path.indexOf(id);
    if (cycle !== -1) {
      errors.push(`stages.${label(path.at(-1) ?? id)}.next: cycle with no reachable normal exit (${[...path.slice(cycle), id].map(label).join(" -> ")})`);
      return;
    }
    path.push(id);
    for (const target of new Set(edges.get(id))) visit(target);
    path.pop();
    done.add(id);
  }
  for (const id of stages.keys()) visit(id);

  // The Host can also take an explicit unmet destination if the turn never
  // submits. That can affect input availability, but is not a normal graph exit.
  const missingSubmissionTarget = (stage: GraphStage) => {
    const target = stage.composition.onUnmet;
    return typeof target === "object" ? target.stage : undefined;
  };
  const bindingVisited = new Set<string>();
  const bindings: [string, boolean][] = [[entry, rootObjective]];
  for (const [id, inherited] of bindings) {
    const stage = stages.get(id);
    if (!stage) continue;
    const bound = inherited || stage.composition.objective !== undefined;
    const key = `${id}:${bound}`;
    if (bindingVisited.has(key)) continue;
    bindingVisited.add(key);
    if (!bound && stage.composition.inputs.includes("objective")) errors.push(`stages.${label(id)}.inputs: objective has no binding on one or more paths`);
    for (const target of edges.get(id) ?? []) bindings.push([target, bound]);
    const missingTarget = missingSubmissionTarget(stage);
    if (missingTarget) bindings.push([missingTarget, bound]);
  }

  const approvalErrors = new Set<string>();
  for (const artifact of snapshots) {
    const ref = `approved:${artifact}` as const;
    const visited = new Set<string>();
    const states: [string, boolean, boolean][] = [[entry, false, true]];
    for (const [id, approved, entering] of states) {
      const key = `${id}:${approved}:${entering}`;
      if (visited.has(key)) continue;
      visited.add(key);
      const stage = stages.get(id);
      if (!stage) continue;
      if (!approved && stage.composition.inputs.includes(ref)) {
        approvalErrors.add(`stages.${label(id)}.inputs: ${ref} can be reached without approval`);
      }
      if (!approved && entering && stage.composition.objective === ref) {
        approvalErrors.add(`stages.${label(id)}.objective: ${ref} can be reached without approval`);
      }
      const retained = approved && !stage.composition.output.artifacts?.includes(artifact);
      for (const { to, newApproval } of byStage.get(id) ?? []) {
        if (typeof to === "object") states.push([to.stage, retained || newApproval === artifact, to.stage !== id]);
      }
      const missingTarget = missingSubmissionTarget(stage);
      if (missingTarget) states.push([missingTarget, retained, missingTarget !== id]);
    }
  }
  errors.push(...approvalErrors);
}
