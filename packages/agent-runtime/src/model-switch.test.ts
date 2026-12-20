import { describe, expect, it } from "vitest";
import { ModelSwitchLifecycle, requestModelBinding } from "./model-switch.js";

const binding = (id: string) => requestModelBinding({ id, name: id, modelId: id, apiKey: `key-${id}`,
  baseUrl: "https://fixture.invalid/v1", headers: { "x-model": id }, supportsReasoning: false,
  supportedThinkingLevels: ["off"] }, "off", false);

describe("request model lifecycle", () => {
  it("freezes headers and consumes the latest accepted selection only at a normal request boundary", () => {
    const lifecycle = new ModelSwitchLifecycle();
    const original = binding("A");
    expect(lifecycle.begin(() => original)).toBe(original);
    lifecycle.stage("turn", 1, binding("B"));
    lifecycle.stage("turn", 2, binding("C"));
    expect(() => lifecycle.stage("turn", 1, binding("B"))).toThrow("Stale");
    expect(lifecycle.active).toBe(original);
    const selected = lifecycle.begin(() => original);
    expect(selected.provider.id).toBe("C");
    expect(lifecycle.status?.state).toBe("queued");
    expect(lifecycle.dispatched(selected)?.state).toBe("applied");
    expect(lifecycle.dispatched(selected)).toBeUndefined();
  });

  it("recovery keeps A's full binding while B remains available for the next normal request", () => {
    const lifecycle = new ModelSwitchLifecycle();
    const original = binding("A");
    lifecycle.begin(() => original);
    lifecycle.stage("turn", 1, binding("B"));
    lifecycle.recover();
    expect(lifecycle.begin(() => binding("C"))).toBe(original);
    expect(lifecycle.dispatched(original)).toBeUndefined();
    expect(lifecycle.status?.state).toBe("queued");
    expect(lifecycle.begin(() => original).provider.id).toBe("B");
  });

  it("a late dispatch for a superseded selection cannot acknowledge the newer selection", () => {
    const lifecycle = new ModelSwitchLifecycle();
    lifecycle.stage("turn", 1, binding("B"));
    const first = lifecycle.begin(() => binding("A"));
    lifecycle.stage("turn", 2, binding("C"));
    expect(lifecycle.dispatched(first)).toBeUndefined();
    expect(lifecycle.status).toMatchObject({ modelId: "C", state: "queued" });
    lifecycle.clear("older-turn");
    expect(lifecycle.status?.modelId).toBe("C");
    lifecycle.clear("turn");
    expect(lifecycle.status).toBeUndefined();
    expect(lifecycle.begin(() => binding("A")).provider.id).toBe("A");
  });

  it("reports only the matching queued failure and never overrides a dispatch or newer choice", () => {
    const lifecycle = new ModelSwitchLifecycle();
    lifecycle.stage("turn", 1, binding("B"));
    const first = lifecycle.begin(() => binding("A"));
    lifecycle.stage("turn", 2, binding("C"));
    expect(lifecycle.failed(first, "old")).toBeUndefined();
    const next = lifecycle.preview(() => binding("A"));
    expect(lifecycle.failed(next, "local")).toMatchObject({ modelId: "C", state: "failed", error: "local" });
    expect(lifecycle.dispatched(next)).toBeUndefined();
    lifecycle.settle("turn");
    lifecycle.stage("next", 2, binding("D"));
    expect(lifecycle.failed(next, "late")).toBeUndefined();
    const current = lifecycle.begin(() => binding("A"));
    expect(lifecycle.dispatched(current)?.state).toBe("applied");
    expect(lifecycle.failed(current, "retry")).toBeUndefined();
  });

  it("copies the provider and header map before later configuration edits", () => {
    const provider = { ...binding("A").provider, headers: { "x-model": "A" } };
    const snapshot = requestModelBinding(provider, "off", false);
    provider.apiKey = "changed"; provider.headers["x-model"] = "changed";
    expect(snapshot.provider.apiKey).toBe("key-A");
    expect(snapshot.provider.headers).toEqual({ "x-model": "A" });
  });
});

it("retains a settled revoke-only identity through child cleanup until the next turn", () => {
  const lifecycle = new ModelSwitchLifecycle();
  lifecycle.stage("turn", 1, binding("B"));
  lifecycle.settle("turn");
  expect(lifecycle.status).toBeUndefined();
  expect(lifecycle.bindingTarget(true)).toEqual({ turnId: "turn", settled: true, childrenPending: true });
  expect(lifecycle.bindingTarget(false)).toEqual({ turnId: "turn", settled: true });
  lifecycle.openTurn();
  expect(lifecycle.bindingTarget(false)).toBeUndefined();
  lifecycle.stage("next", 2, binding("C"));
  expect(lifecycle.bindingTarget(false)).toMatchObject({ turnId: "next", modelId: "C", state: "queued" });
});
