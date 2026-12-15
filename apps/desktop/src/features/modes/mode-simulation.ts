import type { ModeDefinition, ModeDestination, ModeStage, ModeStageComposition } from "@pi-desktop/shared";

export type SimulationAction = "submit" | "pass" | "fail" | "approve" | "reject" | "start" | "interrupt" | "resume" | "interlude";
type Phase = "run" | "check" | "approval" | "start" | "paused" | "waiting" | "finished" | "stopped" | "budget";
export type SimulationState = {
  stageId: string;
  phase: Phase;
  gateIndex: number;
  roundsCompleted: number;
  stageRounds: Record<string, number>;
  objective: string;
  inputs: string[];
  outputs: string[];
  trace: string[];
  actions: SimulationAction[];
  revisions: Record<string, number>;
  approved: Record<string, number>;
  outcomes: boolean[];
  pendingStage?: string;
  boundary: boolean;
};

function stageOf(definition: ModeDefinition, id: string): ModeStage & { composition: ModeStageComposition } {
  const stage = definition.stages.find(item => item.id === id);
  if (!stage?.composition) throw new Error("Expected a validated composition stage");
  return { ...stage, composition: stage.composition };
}

function phase(state: SimulationState, next: Phase): SimulationState {
  state.phase = next;
  switch (next) {
    case "run": state.actions = state.boundary ? ["submit", "interlude", "interrupt"] : ["submit", "interrupt"]; break;
    case "check": state.actions = ["pass", "fail"]; break;
    case "approval": state.actions = ["approve", "reject"]; break;
    case "start": state.actions = ["start"]; break;
    case "paused": state.actions = ["resume"]; break;
    default: state.actions = [];
  }
  return state;
}

function enter(definition: ModeDefinition, state: SimulationState, id: string): SimulationState {
  const { composition: stage } = stageOf(definition, id);
  const source = stage.objective;
  if (source && state.stageId !== id) {
    if (typeof source === "object") state.objective = source.text;
    else if (source.startsWith("approved:")) state.objective = source + " @" + state.approved[source.slice(9)];
    else state.objective = source;
  }
  state.boundary = Boolean(state.stageId);
  state.stageId = id;
  state.pendingStage = undefined;
  state.inputs = stage.inputs;
  state.outputs = [
    ...(stage.output.reply ? ["reply"] : []),
    ...(stage.output.artifacts ?? []).map(key => "artifact:" + key),
    ...(stage.output.history ? ["history"] : []),
  ];
  state.gateIndex = 0;
  state.outcomes = [];
  state.trace.push("→ " + id);
  const limit = stage.budget?.maxTurns;
  const global = definition.budget.maxTurns;
  // Simulated events consume rounds, never real tokens or a live run budget.
  if ((global != null && state.roundsCompleted >= global) ||
    (limit != null && (state.stageRounds[id] ?? 0) >= limit)) return phase(state, "budget");
  return phase(state, "run");
}

export function createSimulation(definition: ModeDefinition): SimulationState {
  if (!definition.composition) throw new Error("Expected a composed mode");
  return enter(definition, {
    stageId: "", phase: "run", gateIndex: 0, roundsCompleted: 0, stageRounds: {},
    objective: definition.composition.objective ? "fromRequest" : "", inputs: [], outputs: [],
    trace: [], actions: [], revisions: {}, approved: {}, outcomes: [], boundary: false,
  }, definition.composition.entry);
}

function route(definition: ModeDefinition, state: SimulationState, target: ModeDestination | "wait"): SimulationState {
  if (target === "wait") return phase(state, "waiting");
  state.roundsCompleted++;
  state.stageRounds[state.stageId] = (state.stageRounds[state.stageId] ?? 0) + 1;
  if (target === "finish") return phase(state, "finished");
  if (target.approval === "manual") {
    state.pendingStage = target.stage;
    state.trace.push("→ " + target.stage + " · manual");
    return phase(state, "start");
  }
  return enter(definition, state, target.stage);
}

/** One explicit event per step, including cycles. Never evaluate model output or access a workspace. */
export function stepSimulation(definition: ModeDefinition, previous: SimulationState, action: SimulationAction): SimulationState {
  if (!previous.actions.includes(action)) return previous;
  const state = structuredClone(previous);
  state.trace = state.trace.slice(-96);
  const { composition: stage, exit } = stageOf(definition, state.stageId);
  if (action === "start" && state.pendingStage) return enter(definition, state, state.pendingStage);
  if (action === "interrupt") return phase(state, stage.onInterrupt === "stop" ? "stopped" : "paused");
  if (action === "resume") return phase(state, "run");
  if (action === "interlude") {
    state.trace.push("↳ +0");
    return state;
  }
  if (action === "submit") {
    state.boundary = false;
    for (const key of stage.output.artifacts ?? []) {
      state.revisions[key] = (state.revisions[key] ?? 0) + 1;
      delete state.approved[key];
    }
  } else {
    const gate = exit[state.gateIndex];
    const id = stage.gateIds?.[state.gateIndex];
    const passed = action === "pass" || action === "approve";
    state.outcomes.push(passed);
    state.gateIndex++;
    if (passed && gate.kind === "approve") state.approved[gate.artifact] = state.revisions[gate.artifact];
    const routes = passed ? stage.passById : stage.unmetById;
    state.trace.push((id ?? gate.kind) + (passed ? " ✓" : " ✕"));
    if (id && routes && Object.hasOwn(routes, id)) return route(definition, state, routes[id]);
  }
  const next = exit[state.gateIndex];
  if (next) return phase(state, next.kind === "approve" ? "approval" : "check");
  if (state.outcomes.every(Boolean)) return route(definition, state, stage.onPass);
  if (state.outcomes.some(Boolean)) return route(definition, state, "finish");
  return route(definition, state, stage.unmetWait ? "wait" : stage.onUnmet ?? "finish");
}
