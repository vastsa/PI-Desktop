import { expect, it, vi } from "vitest";
import { createSessionStorage } from "./session-storage.js";

function setup() {
  const controller = new AbortController();
  const send = vi.fn<(method: string, params: unknown) => Promise<unknown>>().mockResolvedValue({});
  const storage = createSessionStorage({
    sessionId: "current", extensionId: "plugin:example:main.js", signal: controller.signal,
    host: { call: async <T>(method: string, params?: unknown) => await send(method, params) as T },
  });
  return { controller, storage, send };
}

it("binds identity to this invocation and distinguishes null, missing, and deletion", async () => {
  const { storage, send } = setup();
  const owner = { sessionId: "current", extensionId: "plugin:example:main.js", key: "folds" };
  const value = { sessionId: "other", extensionId: "b", op: "delete", blocks: [null, true, { n: 2 }] };
  await storage.set("folds", value);
  expect(send).toHaveBeenLastCalledWith("session.extensionStorage", { ...owner, op: "set", value });
  send.mockResolvedValueOnce({ value: null });
  expect(await storage.get("folds")).toBeNull();
  expect(send).toHaveBeenLastCalledWith("session.extensionStorage", { ...owner, op: "get" });
  await storage.delete("folds");
  expect(send).toHaveBeenLastCalledWith("session.extensionStorage", { ...owner, op: "delete" });
  expect(await storage.get("folds")).toBeUndefined();
});

it("rejects non-JSON, oversized and deeply nested data before crossing the bridge", async () => {
  const { storage, send } = setup();
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  let deep: unknown = 0;
  for (let n = 0; n < 33; n++) deep = [deep];
  for (const value of [undefined, NaN, Infinity, new Date(), 1n, { x: undefined }, new Array(2),
    { toJSON: () => true }, new Map(), cyclic, deep, "\u03c0".repeat(132_000)]) {
    await expect(storage.set("data", value)).rejects.toThrow();
  }
  for (const key of ["", " ", "a\0b", "\u03c0".repeat(65)]) {
    await expect(storage.get(key)).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
});

it("stops waiting at cancellation and refuses calls from a retired invocation", async () => {
  const { controller, storage, send } = setup();
  send.mockReturnValueOnce(new Promise(() => {}));
  const pending = storage.get("folds");
  controller.abort(new Error("retired"));
  await expect(pending).rejects.toThrow("retired");
  await expect(storage.set("folds", [])).rejects.toThrow("retired");
  await expect(storage.delete("folds")).rejects.toThrow("retired");
  expect(send).toHaveBeenCalledTimes(1);
});

it("does not turn host failures into missing values or successful writes", async () => {
  const { storage, send } = setup();
  send.mockRejectedValue(new Error("offline"));
  await expect(storage.get("folds")).rejects.toThrow("offline");
  await expect(storage.set("folds", true)).rejects.toThrow("offline");
});
