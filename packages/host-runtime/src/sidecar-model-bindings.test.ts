import { afterEach, expect, it } from "vitest";
import { AgentSidecar } from "./agent-sidecar.js";

const sidecars: AgentSidecar[] = [];
afterEach(async () => { await Promise.all(sidecars.splice(0).map(sidecar => sidecar.dispose())); });

/** Real stdio and reverse auth RPC; the child stands in for the external runtime. */
function fixture() {
  const source = `
    const pending = new Map(); let sequence = 0;
    const send = value => console.log(JSON.stringify(value));
    require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
      const request = JSON.parse(line);
      if (!request.method) {
        pending.get(request.id)?.(request); pending.delete(request.id); return;
      }
      if (request.method === 'bindings') {
        send({ method: 'agent.modelBindings', params: request.params });
        send({ id: request.id, result: { ok: true } }); return;
      }
      if (request.method === 'probe') {
        const id = 'auth-' + sequence++;
        const response = new Promise(resolve => pending.set(id, resolve));
        send({ id, method: 'host.proxy', params: { method: 'provider.resolveAuth', params: request.params } });
        const reply = await response;
        send({ id: request.id, result: reply.error ? { allowed: false, errorCode: reply.error.data?.errorCode } : { allowed: true } });
      }
    });`;
  const sidecar = new AgentSidecar({ launch: { command: process.execPath, args: ["-e", source] }, onStderr: () => {} });
  sidecars.push(sidecar);
  sidecar.setVendorAuthResolver(async ({ providerId }) => ({ apiKey: `fixture-${providerId}` }));
  const allowed = async (providerId: string, sessionId = "session") => {
    const result = await sidecar.call<{ allowed: boolean }>("probe", { sessionId, providerId });
    return result.allowed;
  };
  const retain = (providerIds: string[], turnId = "turn", version = 2) => sidecar.call("bindings", { sessionId: "session", providerIds, turnId, version });
  return { sidecar, allowed, retain };
}

it("retains in-flight and delegate OAuth grants until the matching runtime releases them", async () => {
  const f = fixture();
  f.sidecar.setVendorAuthBindings("session", [{ providerId: "A" }, { providerId: "delegate" }]);
  expect(f.sidecar.addVendorAuthBinding("session", "B", { turnId: "turn", version: 1 })).toBe(true);
  expect(f.sidecar.addVendorAuthBinding("session", "C", { turnId: "turn", version: 2 })).toBe(true);
  expect(await f.allowed("A")).toBe(true);
  expect(await f.allowed("B")).toBe(true);
  await f.retain(["C"], "turn", 1);
  expect(await f.allowed("B")).toBe(true);
  await f.retain(["A", "C", "delegate"]);
  expect(await f.allowed("B")).toBe(false);
  expect(await f.allowed("A")).toBe(true);
  expect(await f.allowed("delegate")).toBe(true);
  await f.retain(["C", "delegate"]);
  expect(await f.allowed("A")).toBe(false);
  expect(await f.allowed("C")).toBe(true);
  expect(await f.allowed("delegate")).toBe(true);
});

it("runtime notifications cannot grant providers or release a newer turn's grants", async () => {
  const f = fixture();
  f.sidecar.setVendorAuthBindings("session", [{ providerId: "A" }]);
  f.sidecar.addVendorAuthBinding("session", "B", { turnId: "turn", version: 2 });
  await f.retain(["ungranted"], "older-turn");
  expect(await f.allowed("A")).toBe(true);
  expect(await f.allowed("B")).toBe(true);
  expect(await f.allowed("ungranted")).toBe(false);
  expect(await f.allowed("B", "other-session")).toBe(false);
  f.sidecar.setVendorAuthBindings("session", [{ providerId: "next-turn" }]);
  await f.retain([]);
  expect(await f.allowed("next-turn")).toBe(true);
  expect(await f.allowed("B")).toBe(false);
  f.sidecar.clearVendorAuthBindings("session");
  expect(await f.allowed("next-turn")).toBe(false);
});

it("releases the unused OAuth selection at settlement and retains the child grant", async () => {
  const f = fixture();
  f.sidecar.setVendorAuthBindings("session", [{ providerId: "A" }, { providerId: "child" }]);
  f.sidecar.addVendorAuthBinding("session", "B", { turnId: "turn", version: 1 });
  await f.retain(["A", "B", "child"], "turn", 1);
  expect(await f.allowed("A")).toBe(true);
  expect(await f.allowed("B")).toBe(true);
  await f.sidecar.call("bindings", { sessionId: "session", providerIds: [], turnId: "old", settled: true });
  expect(await f.allowed("B")).toBe(true);
  await f.sidecar.call("bindings", { sessionId: "session", providerIds: ["A", "child", "ungranted"], turnId: "turn", settled: true });
  expect(await f.allowed("B")).toBe(false);
  expect(await f.allowed("A")).toBe(true);
  expect(await f.allowed("child")).toBe(true);
  expect(await f.allowed("ungranted")).toBe(false);
  await f.retain([], "turn", 1);
  expect(await f.allowed("child")).toBe(true);
});
