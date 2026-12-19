import { afterEach, expect, it, vi } from "vitest";
import { builtinModeDefinition, loadModeDefinitions } from "@pi-desktop/agent-runtime";
import type { ModeDefinition } from "@pi-desktop/shared";
import { AgentSidecar, type AgentSidecarOptions, type SidecarHostLink } from "./agent-sidecar.js";

const sidecars: AgentSidecar[] = [];
afterEach(async () => {
  await Promise.all(sidecars.splice(0).map((sidecar) => sidecar.dispose()));
});

/** A model boundary fixture; the production receiver handles every reverse RPC. */
function proxy(
  invoke: (method: string, params?: unknown) => Promise<unknown>,
  options: Pick<AgentSidecarOptions, "resolvePlanEntryDefinition" | "assertModeEnabled"> = {},
) {
  const source = `
    const pending = new Map();
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const frame = JSON.parse(line);
      if (frame.method === 'probe') {
        const id = 'reverse-' + frame.id;
        pending.set(id, frame.id);
        console.log(JSON.stringify({ jsonrpc: '2.0', id, method: 'host.proxy', params: frame.params }));
      } else if (pending.has(frame.id)) {
        const id = pending.get(frame.id);
        pending.delete(frame.id);
        console.log(JSON.stringify({ jsonrpc: '2.0', id, ...('error' in frame ? {error: frame.error} : {result: frame.result}) }));
      }
    });`;
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", source] },
    onStderr: () => {},
    ...options,
  });
  const host: SidecarHostLink = {
    call: async <T = unknown>(method: string, params?: unknown): Promise<T> => await invoke(method, params) as T,
    onNotification: () => () => {},
    onExit: () => () => {},
  };
  sidecar.setHost(host);
  sidecars.push(sidecar);
  return sidecar;
}

it.each(["modes.completeStage", "modes.gateResult"])("forwards %s through real stdio without changing the claim", async (method) => {
  const outcome = { status: "finished", run: { id: "run-1", state: "finished" } };
  const invoke = vi.fn(async () => outcome);
  const sidecar = proxy(invoke);
  const params = { sessionId: "session-1", runId: "run-1", turnId: "turn-1", input: "Original objective", summary: "Verified" };
  expect(await sidecar.call("probe", { method, params })).toEqual(outcome);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(method, params);
});

it.each(["modes.start", "modes.control", "modes.update", "modes.resolve", "modes.settleTurn", "provider.get"])(
  "does not expose %s to model-directed sidecar code",
  async (method) => {
    const invoke = vi.fn(async () => ({}));
    const sidecar = proxy(invoke);
    await expect(sidecar.call("probe", { method, params: {} })).rejects.toMatchObject({ code: -32601 });
    expect(invoke).not.toHaveBeenCalled();
  },
);

it.each(["MODE_CLAIM_MISMATCH", "MODE_INPUT_CHANGED", "MODE_INVALID_ARGUMENT"])("preserves Host rejection %s", async (errorCode) => {
  const sidecar = proxy(async () => {
    throw Object.assign(new Error(errorCode), { code: -32000, data: { errorCode } });
  });
  await expect(sidecar.call("probe", { method: "modes.completeStage", params: { runId: "stale" } })).rejects.toMatchObject({
    code: -32000, errorCode, data: { errorCode },
  });
});

const legacyPlan = (): ModeDefinition => {
  const plan = builtinModeDefinition("plan");
  if (!plan) throw new Error("Missing legacy Plan definition");
  return { ...plan, source: "user", prompt: "Official legacy Plan override" };
};

const composedPlan = (): ModeDefinition => {
  const plan = loadModeDefinitions({ userDocuments: [], composedBuiltins: true }).definitions.find(({ id }) => id === "plan");
  if (!plan) throw new Error("Missing composed Plan definition");
  return plan;
};

const sessionId = "session-1";
const legacyClaim = { sessionId, turnId: "turn-1", toolCallId: "plan-tool", kind: "plan" };
const composedClaim = { sessionId, turnId: "turn-1", runId: "run-1", objective: "Draft the migration" };

it("returns the latest legacy Plan override only after the Host accepts the live turn", async () => {
  let plan = legacyPlan();
  const invoke = vi.fn(async () => ({ ok: true, state: "planning" }));
  const sidecar = proxy(invoke, { resolvePlanEntryDefinition: async () => plan });
  await expect(sidecar.call("probe", { method: "plans.entryAvailable", params: { sessionId, engine: "legacy" } }))
    .resolves.toEqual({ enabled: true });
  plan = { ...plan, prompt: "Updated official legacy Plan override" };
  await expect(sidecar.call("probe", { method: "plans.enter", params: legacyClaim }))
    .resolves.toEqual({ ok: true, state: "planning", definition: plan });
  expect(invoke).toHaveBeenCalledExactlyOnceWith("plans.enter", legacyClaim);
});

it("uses the resolved composed Plan snapshot and preserves its draft limits and approval", async () => {
  const plan = { ...composedPlan(), prompt: "Resolved Plan" };
  const draft = plan.stages.find(({ id }) => id === plan.composition?.entry);
  const invoke = vi.fn(async () => ({ claimed: true }));
  const sidecar = proxy(invoke, { resolvePlanEntryDefinition: async () => plan });
  await expect(sidecar.call("probe", { method: "plans.entryAvailable", params: { sessionId, engine: "composed" } }))
    .resolves.toEqual({ enabled: true });
  await expect(sidecar.call("probe", { method: "modes.enterPlan", params: { ...composedClaim, modeSnapshot: legacyPlan() } }))
    .resolves.toEqual({ claimed: true });
  expect(draft?.composition?.budget?.maxTurns).toBe(5);
  expect(draft?.exit).toContainEqual(expect.objectContaining({ kind: "approve" }));
  expect(invoke).toHaveBeenCalledExactlyOnceWith("modes.enterPlan", {
    ...composedClaim,
    modeSnapshot: { ...plan, composition: { ...plan.composition, objective: true }, stages: plan.stages.map(stage =>
      stage === draft ? { ...stage, composition: { ...stage.composition, inputs: ["objective"] } } : stage) },
  });
});

it.each([
  { engine: "composed", method: "modes.enterPlan", claim: composedClaim, initially: composedPlan, changed: legacyPlan },
  { engine: "legacy", method: "plans.enter", claim: { ...legacyClaim, kind: false }, initially: legacyPlan, changed: composedPlan },
])("fails closed when the effective Plan changes after advertising $engine entry", async ({ engine, method, claim, initially, changed }) => {
  let plan = initially();
  const invoke = vi.fn(async () => ({}));
  const sidecar = proxy(invoke, { resolvePlanEntryDefinition: async () => plan });
  const availability = { method: "plans.entryAvailable", params: { sessionId, engine } };
  await expect(sidecar.call("probe", availability)).resolves.toEqual({ enabled: true });
  plan = changed();
  await expect(sidecar.call("probe", { method, params: claim })).rejects.toMatchObject({ errorCode: "MODE_ENTRY_ENGINE_MISMATCH" });
  await expect(sidecar.call("probe", availability)).resolves.toEqual({ enabled: false });
  expect(invoke).not.toHaveBeenCalled();
});

it("rejects a stale composed tool call when Plan is disabled after advertisement", async () => {
  let enabled = true;
  const invoke = vi.fn(async () => ({ claimed: true }));
  const sidecar = proxy(invoke, {
    resolvePlanEntryDefinition: async () => composedPlan(),
    assertModeEnabled: async id => {
      if (id === "plan" && !enabled) throw Object.assign(new Error("Plan is disabled"), { errorCode: "MODE_DISABLED" });
    },
  });
  const availability = { method: "plans.entryAvailable", params: { sessionId, engine: "composed" } };
  await expect(sidecar.call("probe", availability)).resolves.toEqual({ enabled: true });
  enabled = false;
  await expect(sidecar.call("probe", { method: "modes.enterPlan", params: composedClaim }))
    .rejects.toMatchObject({ errorCode: "MODE_DISABLED" });
  await expect(sidecar.call("probe", availability)).resolves.toEqual({ enabled: false });
  expect(invoke).not.toHaveBeenCalled();
});

it.each(["disabled", "invalid", "custom"] as const)("does not forward a previously available entry after Plan becomes %s", async (state) => {
  let plan: ModeDefinition | undefined = legacyPlan();
  let enabled = true;
  const invoke = vi.fn(async () => ({}));
  const sidecar = proxy(invoke, {
    resolvePlanEntryDefinition: async () => plan,
    assertModeEnabled: async () => {
      if (!enabled) throw Object.assign(new Error("Plan is disabled"), { errorCode: "MODE_DISABLED" });
    },
  });
  const availability = { method: "plans.entryAvailable", params: { sessionId, engine: "legacy" } };
  await expect(sidecar.call("probe", availability)).resolves.toEqual({ enabled: true });
  if (state === "disabled") enabled = false;
  else plan = state === "custom" ? { ...legacyPlan(), id: "review" } : undefined;
  await expect(sidecar.call("probe", { method: "plans.enter", params: legacyClaim })).rejects.toMatchObject({
    errorCode: state === "disabled" ? "MODE_DISABLED" : "MODE_NOT_FOUND",
  });
  await expect(sidecar.call("probe", availability)).resolves.toEqual({ enabled: false });
  expect(invoke).not.toHaveBeenCalled();
});
