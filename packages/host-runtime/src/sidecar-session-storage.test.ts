import { expect, it, vi } from "vitest";
import { AgentSidecar } from "./agent-sidecar.js";

it("forwards storage only for the extensions bound to a live session launch", async () => {
  const source = `
    const input = require('node:readline').createInterface({ input: process.stdin });
    input.on('line', line => {
      const frame = JSON.parse(line);
      if (frame.method === 'probe') {
        console.log(JSON.stringify({ id: frame.id, method:'host.proxy', params:frame.params }));
      } else if (frame.method) {
        console.log(JSON.stringify({ id: frame.id, result:{} }));
      } else console.log(line);
    });`;
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", source] }, onStderr: () => {},
  });
  const invoke = vi.fn(async (_method: string, _params: unknown) => ({ value: 42 }));
  sidecar.setHost({
    call: async <T>(method: string, params?: unknown) => await invoke(method, params) as T,
    onNotification: () => () => {}, onExit: () => () => {},
  });
  const request = (sessionId: string, extensionId: string) => sidecar.call("probe", {
    method: "session.extensionStorage", params: { sessionId, extensionId, key: "folds", op: "get" },
  });
  try {
    await sidecar.call("agent.prompt", { sessionId: "s", trustedExtensions: [{ id: "a" }] });
    await expect(request("s", "a")).resolves.toEqual({ value: 42 });
    await expect(request("s", "b")).rejects.toThrow();
    await expect(request("other", "a")).rejects.toThrow();
    await sidecar.call("agent.prompt", { sessionId: "s", trustedExtensions: [{ id: "b" }] });
    await expect(request("s", "a")).rejects.toThrow();
    await sidecar.call("agent.disposeSession", { sessionId: "s" });
    await expect(request("s", "b")).rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally {
    await sidecar.dispose();
  }
});
