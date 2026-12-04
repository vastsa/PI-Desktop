import { afterEach, expect, it, vi } from "vitest";
import { AgentSidecar, type SidecarHostLink } from "./agent-sidecar.js";

// A real stdio child forwards requested calls over the production reverse RPC.
const child = `const rl=require('node:readline').createInterface({input:process.stdin});
const pending=new Map(); rl.on('line',line=>{const m=JSON.parse(line);
if(m.method==='crash')process.exit(42);
else if(m.method==='probe'){pending.set('r'+m.id,m.id);console.log(JSON.stringify({id:'r'+m.id,method:'host.proxy',params:m.params}));}
else if(pending.has(m.id)){console.log(JSON.stringify({...m,id:pending.get(m.id)}));pending.delete(m.id);}});`;
const sidecars: AgentSidecar[] = [];
afterEach(async () => {
  await Promise.all(sidecars.splice(0).map((sidecar) => sidecar.dispose()));
});
function hostLink(call: (method: string, params?: unknown) => unknown): SidecarHostLink {
  return {
    async call<T>(method: string, params?: unknown): Promise<T> {
      return (await call(method, params)) as T;
    },
    onNotification: () => () => {},
    onExit: () => () => {},
  };
}

function harness(allowed = true, childSource = child, esm = false) {
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: [...(esm ? ["--input-type=module"] : []), "-e", childSource] },
    onStderr: () => {},
  });
  sidecars.push(sidecar);
  const calls: string[] = [];
  sidecar.setHost(hostLink((method) => {
    calls.push(method);
    return { ok: allowed, content: allowed ? { authorized: true } : "denied" };
  }));
  const execute = (mode = "agent", toolCallId = "i") =>
    sidecar.call<{ ok: boolean }>("probe", {
      method: "tools.execute",
      params: {
        sessionId: "s",
        toolCallId,
        mode,
        toolName: "GenerateImages",
        args: { items: [{ prompt: "image" }] },
      },
    });
  return { sidecar, calls, execute };
}

it("authorizes image calls through the host before executing the local handler", async () => {
  const { sidecar, calls, execute } = harness();
  sidecar.setLocalTool("GenerateImages", async () => {
    calls.push("generated");
    return { ok: true, content: "image" };
  });
  expect((await execute()).ok).toBe(true);
  expect(calls).toEqual(["tools.execute", "generated"]);
});

it("preserves stable local error codes through real reverse RPC", async () => {
  const { sidecar, execute } = harness();
  sidecar.setLocalTool("GenerateImages", async () => {
    throw Object.assign(new Error("Image request failed"), {
      errorCode: "IMAGE_TIMEOUT", data: { retryable: false }, secret: "must-not-cross",
    });
  });
  await expect(execute()).rejects.toMatchObject({
    code: -32000, errorCode: "IMAGE_TIMEOUT",
    data: { errorCode: "IMAGE_TIMEOUT", retryable: false },
  });
});

it("delivers stable error codes to the production ParentHostProxy in a real child", async () => {
  const receiverUrl = new URL("../../agent-runtime/src/parent-host-proxy.ts", import.meta.url).href;
  const source = `
    import { createInterface } from 'node:readline';
    const { ParentHostProxy } = await import(${JSON.stringify(receiverUrl)});
    const proxy = new ParentHostProxy();
    createInterface({input:process.stdin}).on('line', async line => {
      const message = JSON.parse(line);
      if (proxy.handleParentMessage(message)) return;
      try {
        const result = await proxy.call(message.params.method, message.params.params);
        console.log(JSON.stringify({id:message.id,result}));
      } catch (error) {
        console.log(JSON.stringify({id:message.id,result:{code:error.code,errorCode:error.errorCode,data:error.data}}));
      }
    });`;
  const { sidecar, execute } = harness(true, source, true);
  sidecar.setLocalTool("GenerateImages", async () => {
    throw Object.assign(new Error("limited"), { errorCode: "IMAGE_HTTP_429" });
  });
  expect(await execute()).toEqual({ code: -32000, errorCode: "IMAGE_HTTP_429", data: { errorCode: "IMAGE_HTTP_429" } });
});

it("denied and Plan calls never reach the image service", async () => {
  const { sidecar, execute } = harness(false);
  const generate = vi.fn().mockResolvedValue({ ok: true, content: "image" });
  sidecar.setLocalTool("GenerateImages", generate);
  expect((await execute()).ok).toBe(false);
  expect((await execute("plan")).ok).toBe(false);
  expect(generate).not.toHaveBeenCalled();
});

it("tools.abort reaches the in-flight request and still forwards host cancellation", async () => {
  const { sidecar, calls, execute } = harness();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  sidecar.setLocalTool("GenerateImages", async ({ signal }) => {
    started();
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    return { ok: false, content: "cancelled" };
  });
  const pending = execute();
  await ready;
  await sidecar.call("probe", {
    method: "tools.abort",
    params: { sessionId: "s", toolCallId: "i" },
  });
  expect((await pending).ok).toBe(false);
  expect(calls).toEqual(["tools.execute", "tools.abort"]);
});

it.each(["Write", "GenerateImages"])(
  "cancels the pending host approval for %s before reporting a sidecar crash",
  async (toolName) => {
    const { sidecar } = harness();
    const awaitingApproval = Promise.withResolvers<void>();
    const approval = Promise.withResolvers<{ ok: boolean; content: unknown }>();
    const acknowledgeAbort = Promise.withResolvers<void>();
    const aborted: unknown[] = [];
    sidecar.setHost(hostLink(async (method, params) => {
      if (method === "tools.abort") {
        aborted.push(params);
        await acknowledgeAbort.promise;
        approval.resolve({ ok: false, content: "cancelled" });
        return { ok: true, aborted: true };
      }
      if (method === "tools.execute") {
        if ((params as { toolCallId: string }).toolCallId === "detached") {
          return { ok: true, content: { backgroundTaskId: "job" } };
        }
        awaitingApproval.resolve();
        return approval.promise;
      }
      throw new Error(`Unexpected host RPC: ${method}`);
    }));
    const imageHandler = vi.fn();
    sidecar.setLocalTool("GenerateImages", imageHandler);
    const execute = (toolCallId: string, name: string, args: unknown, runInBackground = false) =>
      sidecar.call("probe", {
        method: "tools.execute",
        params: { sessionId: "s", toolCallId, toolName: name, args, runInBackground },
      });
    await expect(execute("detached", "Bash", {}, true)).resolves.toEqual({
      ok: true,
      content: { backgroundTaskId: "job" },
    });
    const pending = expect(execute("approval", toolName, { items: [{ prompt: "image" }] }))
      .rejects.toThrow("agent sidecar exited");
    await awaitingApproval.promise;
    const atExit = Promise.withResolvers<unknown[]>();
    sidecar.onExit(() => atExit.resolve(aborted.slice()));
    await expect(sidecar.call("crash")).rejects.toThrow("agent sidecar exited");
    await pending;
    expect(await atExit.promise).toEqual([{ sessionId: "s", toolCallId: "approval", toolName }]);
    let cancellationFinished = false;
    const cancelled = sidecar.waitForHostToolCancellation().then(() => { cancellationFinished = true; });
    try {
      await Promise.resolve();
      expect(cancellationFinished).toBe(false);
    } finally {
      acknowledgeAbort.resolve();
      await cancelled;
    }
    expect(imageHandler).not.toHaveBeenCalled();
  },
);

it("does not send cancellation for an old tool to a replacement Host", async () => {
  const { sidecar, execute } = harness();
  const awaitingApproval = Promise.withResolvers<void>();
  const approval = Promise.withResolvers<unknown>();
  const firstHost = vi.fn(async (method: string) => {
    if (method !== "tools.execute") throw new Error(`Unexpected host RPC: ${method}`);
    awaitingApproval.resolve();
    return approval.promise;
  });
  sidecar.setHost(hostLink(firstHost));
  const pending = expect(execute()).rejects.toThrow("agent sidecar exited");
  await awaitingApproval.promise;

  const replacement = vi.fn();
  sidecar.setHost(hostLink(replacement));
  await expect(sidecar.call("crash")).rejects.toThrow("agent sidecar exited");
  await pending;
  await sidecar.waitForHostToolCancellation();
  approval.resolve({ ok: false, content: "host replaced" });

  expect(firstHost.mock.calls).toEqual([["tools.execute", expect.anything()]]);
  expect(replacement).not.toHaveBeenCalled();
});

it("reports a failed cancellation without rejecting crash settlement or logging tool data", async () => {
  const { sidecar, execute } = harness();
  const awaitingApproval = Promise.withResolvers<void>();
  const approval = Promise.withResolvers<unknown>();
  sidecar.setHost(hostLink(async (method) => {
    if (method === "tools.abort") {
      approval.resolve({ ok: false, content: "transport closed" });
      throw new Error("synthetic private tool data");
    }
    awaitingApproval.resolve();
    return approval.promise;
  }));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const pending = expect(execute()).rejects.toThrow("agent sidecar exited");
    await awaitingApproval.promise;
    await expect(sidecar.call("crash")).rejects.toThrow("agent sidecar exited");
    await pending;
    await expect(sidecar.waitForHostToolCancellation()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[RPC] Failed to cancel an in-flight host tool after agent sidecar exit");
    expect(warn.mock.calls.flat().join(" ")).not.toContain("synthetic private tool data");
  } finally {
    warn.mockRestore();
  }
});
