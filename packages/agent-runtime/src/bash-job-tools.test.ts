import { describe, expect, it, vi } from "vitest";
import {
  BACKGROUND_JOBS_VERSION,
  type BackgroundJobSnapshot,
  type BackgroundJobSummary,
} from "@pi-desktop/shared";
import type { RuntimeHost } from "./host-client.js";
import {
  BASH_LIST_TOOL_NAME,
  BASH_OUTPUT_TOOL_NAME,
  BASH_STOP_TOOL_NAME,
  buildBashJobTools,
} from "./bash-job-tools.js";

function makeSnapshot(overrides: Partial<BackgroundJobSnapshot> = {}): BackgroundJobSnapshot {
  return {
    job: { kind: "bash", id: "job-1" },
    kind: "yielded",
    command: "pnpm test",
    state: "running",
    elapsedMs: 1200,
    exitCode: null,
    stopRequested: false,
    stdout: "running test suite...\n",
    stderr: "",
    truncated: false,
    ...overrides,
  };
}

function makeSummary(overrides: Partial<BackgroundJobSummary> = {}): BackgroundJobSummary {
  return {
    job: { kind: "bash", id: "job-1" },
    kind: "yielded",
    command: "pnpm test",
    state: "running",
    elapsedMs: 1200,
    exitCode: null,
    stopRequested: false,
    ...overrides,
  };
}

function createMockHost(
  handler: (method: string, params?: unknown) => unknown | Promise<unknown>,
) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const host: RuntimeHost = {
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      return (await handler(method, params)) as T;
    },
  };
  return { host, calls };
}

function getTools(host: RuntimeHost, options: { sessionId?: string; remote?: boolean } = {}) {
  const tools = buildBashJobTools({
    host,
    sessionId: options.sessionId ?? "sess-1",
    remote: options.remote ?? false,
  });
  const byName = new Map(tools.map((t) => [t.name, t]));
  return {
    tools,
    bashOutput: byName.get(BASH_OUTPUT_TOOL_NAME)!,
    bashList: byName.get(BASH_LIST_TOOL_NAME)!,
    bashStop: byName.get(BASH_STOP_TOOL_NAME)!,
  };
}

describe("buildBashJobTools", () => {
  it("exposes BashOutput, BashList, and BashStop and never exposes BashWait or TaskWait", () => {
    const { host } = createMockHost(() => undefined);
    const { tools, bashOutput, bashList, bashStop } = getTools(host);
    const names = tools.map((t) => t.name);

    expect(names).toEqual([BASH_OUTPUT_TOOL_NAME, BASH_LIST_TOOL_NAME, BASH_STOP_TOOL_NAME]);
    expect(names).not.toContain("BashWait");
    expect(names).not.toContain("TaskWait");
    expect(bashOutput.description).toMatch(/0ms non-blocking/i);
    expect(bashList.description).toMatch(/background Bash/i);
    expect(bashStop.description).toMatch(/Stop a running background Bash/i);
  });

  describe("BashOutput", () => {
    it("returns an immediate non-blocking snapshot for a running job with { id } and caches capabilities", async () => {
      const snap = makeSnapshot({
        job: { kind: "bash", id: "bg-123" },
        state: "running",
        stdout: "compiling...\n",
        stderr: "warn: unused var\n",
        truncated: true,
      });
      const { host, calls } = createMockHost((method) => {
        if (method === "backgroundJobs.capabilities") {
          return { version: BACKGROUND_JOBS_VERSION, supported: true };
        }
        if (method === "backgroundJobs.output") return snap;
        throw new Error(`unexpected ${method}`);
      });

      const { bashOutput } = getTools(host, { sessionId: "sess-a" });
      const res1 = await bashOutput.execute("call-1", { id: "  bg-123  " });
      const res2 = await bashOutput.execute("call-2", { id: "bg-123" });

      expect(calls).toEqual([
        { method: "backgroundJobs.capabilities", params: { sessionId: "sess-a" } },
        { method: "backgroundJobs.output", params: { id: "bg-123", sessionId: "sess-a" } },
        { method: "backgroundJobs.output", params: { id: "bg-123", sessionId: "sess-a" } },
      ]);

      expect(res1.details).toEqual({ status: "running", job: snap });
      const parsed = JSON.parse((res1.content[0] as { text: string }).text);
      expect(parsed).toMatchObject({
        status: "running",
        state: "running",
        exitCode: null,
        stdout: "compiling...\n",
        stderr: "warn: unused var\n",
        truncated: true,
      });
      expect(res2.details).toEqual({ status: "running", job: snap });
    });

    it("accepts legacy { job: { kind: 'bash', id } } input and reports completed status for settled states", async () => {
      for (const state of ["exited", "failed", "stopped"] as const) {
        const snap = makeSnapshot({
          job: { kind: "bash", id: `job-${state}` },
          state,
          exitCode: state === "exited" ? 0 : 1,
          stdout: "done",
          stderr: state === "failed" ? "boom" : "",
        });
        const { host, calls } = createMockHost((method) => {
          if (method === "backgroundJobs.capabilities") {
            return { version: BACKGROUND_JOBS_VERSION, supported: true };
          }
          if (method === "backgroundJobs.output") return snap;
          throw new Error(`unexpected ${method}`);
        });

        const { bashOutput } = getTools(host);
        const res = await bashOutput.execute("call-legacy", {
          job: { kind: "bash", id: ` job-${state} ` },
        });

        expect(calls[1]).toEqual({
          method: "backgroundJobs.output",
          params: { id: `job-${state}`, sessionId: "sess-1" },
        });
        expect(res.details).toEqual({ status: "completed", job: snap });
        const parsed = JSON.parse((res.content[0] as { text: string }).text);
        expect(parsed.status).toBe("completed");
        expect(parsed.state).toBe(state);
        expect(parsed.exitCode).toBe(state === "exited" ? 0 : 1);
      }
    });

    it("rejects missing, empty, or non-bash job identifiers before calling Host", async () => {
      const { host, calls } = createMockHost(() => ({
        version: BACKGROUND_JOBS_VERSION,
        supported: true,
      }));
      const { bashOutput } = getTools(host);

      await expect(bashOutput.execute("c1", null)).rejects.toThrow(/id is required/i);
      await expect(bashOutput.execute("c2", { id: "   " })).rejects.toThrow(/id is required/i);
      await expect(
        bashOutput.execute("c3", { job: { kind: "delegation", id: "del-1" } }),
      ).rejects.toThrow(/id is required/i);
      expect(calls).toHaveLength(0);
    });
  });

  describe("BashList", () => {
    it("returns formatted running and settled session jobs", async () => {
      const tasks: BackgroundJobSummary[] = [
        makeSummary({ job: { kind: "bash", id: "j-run" }, state: "running", kind: "daemon", command: "vite dev" }),
        makeSummary({ job: { kind: "bash", id: "j-done" }, state: "exited", exitCode: 0, command: "cargo check" }),
        makeSummary({ job: { kind: "bash", id: "j-fail" }, state: "failed", exitCode: 2, command: "pnpm test" }),
      ];
      const { host, calls } = createMockHost((method) => {
        if (method === "backgroundJobs.capabilities") {
          return { version: BACKGROUND_JOBS_VERSION, supported: true };
        }
        if (method === "backgroundJobs.list") return { tasks };
        throw new Error(`unexpected ${method}`);
      });

      const { bashList } = getTools(host, { sessionId: "sess-list" });
      const res = await bashList.execute("call-list", {});

      expect(calls).toEqual([
        { method: "backgroundJobs.capabilities", params: { sessionId: "sess-list" } },
        { method: "backgroundJobs.list", params: { sessionId: "sess-list" } },
      ]);
      expect(res.details).toEqual({ backgroundJobs: { supported: true, tasks } });
      expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({
        supported: true,
        tasks,
      });
    });

    it("handles an empty job list cleanly", async () => {
      const { host } = createMockHost((method) => {
        if (method === "backgroundJobs.capabilities") {
          return { version: BACKGROUND_JOBS_VERSION, supported: true };
        }
        if (method === "backgroundJobs.list") return { tasks: [] };
        throw new Error(`unexpected ${method}`);
      });

      const { bashList } = getTools(host);
      const res = await bashList.execute("call-empty", {});

      expect(res.details).toEqual({ backgroundJobs: { supported: true, tasks: [] } });
      expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({
        supported: true,
        tasks: [],
      });
    });
  });

  describe("BashStop", () => {
    it("stops a running job by { id } and returns stop_requested while still stopping", async () => {
      const snap = makeSnapshot({
        job: { kind: "bash", id: "j-run" },
        state: "running",
        stopRequested: true,
      });
      const { host, calls } = createMockHost((method) => {
        if (method === "backgroundJobs.capabilities") {
          return { version: BACKGROUND_JOBS_VERSION, supported: true };
        }
        if (method === "backgroundJobs.stop") return snap;
        throw new Error(`unexpected ${method}`);
      });

      const { bashStop } = getTools(host, { sessionId: "sess-stop" });
      const res = await bashStop.execute("call-stop", { id: "j-run" });

      expect(calls[1]).toEqual({
        method: "backgroundJobs.stop",
        params: { id: "j-run", sessionId: "sess-stop" },
      });
      expect(res.details).toEqual({ status: "stop_requested", job: snap });
      expect(JSON.parse((res.content[0] as { text: string }).text)).toMatchObject({
        status: "stop_requested",
        stopRequested: true,
      });
    });

    it("accepts legacy { job } input and returns completed if the job already exited", async () => {
      const snap = makeSnapshot({
        job: { kind: "bash", id: "j-done" },
        state: "exited",
        exitCode: 0,
      });
      const { host } = createMockHost((method) => {
        if (method === "backgroundJobs.capabilities") {
          return { version: BACKGROUND_JOBS_VERSION, supported: true };
        }
        if (method === "backgroundJobs.stop") return snap;
        throw new Error(`unexpected ${method}`);
      });

      const { bashStop } = getTools(host);
      const res = await bashStop.execute("call-stop-legacy", {
        job: { kind: "bash", id: "j-done" },
      });

      expect(res.details).toEqual({ status: "completed", job: snap });
    });

    it("surfaces Host RPC error cleanly when the target job is missing", async () => {
      const { host } = createMockHost((method) => {
        if (method === "backgroundJobs.capabilities") {
          return { version: BACKGROUND_JOBS_VERSION, supported: true };
        }
        if (method === "backgroundJobs.stop") {
          throw Object.assign(new Error("Background job not found"), { errorCode: "NOT_FOUND" });
        }
        throw new Error(`unexpected ${method}`);
      });

      const { bashStop } = getTools(host);
      await expect(bashStop.execute("call-missing", { id: "does-not-exist" })).rejects.toMatchObject({
        message: "Background job not found",
        errorCode: "NOT_FOUND",
      });
    });
  });

  describe("remote and unsupported capability handling", () => {
    it("disables controls on remote workspaces without issuing any Host RPC", async () => {
      const { host, calls } = createMockHost(() => {
        throw new Error("should not call host");
      });
      const { bashOutput, bashList, bashStop } = getTools(host, { remote: true });

      const listRes = await bashList.execute("c-list", {});
      expect(listRes.details).toEqual({ backgroundJobs: { supported: false, tasks: [] } });
      expect((listRes.content[0] as { text: string }).text).toMatch(/unavailable/i);

      await expect(bashOutput.execute("c-out", { id: "j1" })).rejects.toThrow(
        /does not support background Bash job controls/i,
      );
      await expect(bashStop.execute("c-stop", { id: "j1" })).rejects.toThrow(
        /does not support background Bash job controls/i,
      );
      expect(calls).toHaveLength(0);
    });

    it.each([
      { label: "JSON-RPC -32601", error: { code: -32601 } },
      { label: "METHOD_NOT_FOUND errorCode", error: { errorCode: "METHOD_NOT_FOUND" } },
      { label: "nested rpc.code -32601", error: { rpc: { code: -32601 } } },
    ])("treats $label as unsupported and caches the negative capability", async ({ error }) => {
      const { host, calls } = createMockHost((method) => {
        if (method === "backgroundJobs.capabilities") throw error;
        throw new Error(`unexpected ${method}`);
      });
      const { bashOutput, bashList } = getTools(host);

      const listRes = await bashList.execute("c1", {});
      expect(listRes.details).toEqual({ backgroundJobs: { supported: false, tasks: [] } });
      await expect(bashOutput.execute("c2", { id: "j1" })).rejects.toThrow(
        /does not support background Bash job controls/i,
      );
      // Capability probe ran only once and was cached as false.
      expect(calls).toHaveLength(1);
    });

    it("rejects mismatched capability version as unsupported", async () => {
      const { host } = createMockHost(() => ({
        version: BACKGROUND_JOBS_VERSION + 99,
        supported: true,
      }));
      const { bashOutput } = getTools(host);

      await expect(bashOutput.execute("c1", { id: "j1" })).rejects.toThrow(
        /does not support background Bash job controls/i,
      );
    });

    it("clears capability cache after transient errors so a later call can succeed", async () => {
      let attempt = 0;
      const snap = makeSnapshot({ state: "exited", exitCode: 0 });
      const { host } = createMockHost((method) => {
        if (method === "backgroundJobs.capabilities") {
          attempt += 1;
          if (attempt === 1) throw new Error("temporary socket hiccup");
          return { version: BACKGROUND_JOBS_VERSION, supported: true };
        }
        if (method === "backgroundJobs.output") return snap;
        throw new Error(`unexpected ${method}`);
      });

      const { bashOutput } = getTools(host);
      await expect(bashOutput.execute("c1", { id: "job-1" })).rejects.toThrow(
        "temporary socket hiccup",
      );
      const res = await bashOutput.execute("c2", { id: "job-1" });
      expect(res.details).toEqual({ status: "completed", job: snap });
      expect(attempt).toBe(2);
    });
  });

  describe("AbortSignal cancellation", () => {
    it.each(["capabilities", "stop"])("does not dispatch another stop after aborting %s", async (stalled) => {
      const capabilities = { version: BACKGROUND_JOBS_VERSION, supported: true };
      let finishRpc!: () => void;
      let notifyStarted!: () => void;
      const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
      const { host, calls } = createMockHost((method) => {
        if (method !== `backgroundJobs.${stalled}`) return capabilities;
        return new Promise((resolve, reject) => {
          finishRpc = stalled === "capabilities"
            ? () => resolve(capabilities)
            : () => reject(new Error("late transport failure"));
          notifyStarted();
        });
      });
      const controller = new AbortController();
      const pending = getTools(host).bashStop.execute("stop", { id: "job-1" }, controller.signal);
      await started;
      controller.abort();
      await expect(pending).rejects.toMatchObject({ errorCode: "TOOL_ABORTED" });
      finishRpc();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls.filter(({ method }) => method === "backgroundJobs.stop"))
        .toHaveLength(stalled === "capabilities" ? 0 : 1);
    });

    it("rejects immediately with TOOL_ABORTED when signal is already aborted", async () => {
      const { host } = createMockHost(() => new Promise(() => {}));
      const { bashOutput, bashList, bashStop } = getTools(host);

      const controller = new AbortController();
      controller.abort();

      await expect(
        bashOutput.execute("c1", { id: "j1" }, controller.signal),
      ).rejects.toMatchObject({ message: "Bash job control aborted", errorCode: "TOOL_ABORTED" });
      await expect(bashList.execute("c2", {}, controller.signal)).rejects.toMatchObject({
        message: "Bash job control aborted",
        errorCode: "TOOL_ABORTED",
      });
      await expect(
        bashStop.execute("c3", { id: "j1" }, controller.signal),
      ).rejects.toMatchObject({ message: "Bash job control aborted", errorCode: "TOOL_ABORTED" });
    });

    it("aborts in-flight Host RPC calls with TOOL_ABORTED", async () => {
      const onRpcStarted = vi.fn();
      const { host } = createMockHost((method) => {
        if (method === "backgroundJobs.capabilities") {
          return { version: BACKGROUND_JOBS_VERSION, supported: true };
        }
        onRpcStarted(method);
        return new Promise(() => {});
      });
      const { bashOutput } = getTools(host);

      const controller = new AbortController();
      const pending = bashOutput.execute("c1", { id: "j1" }, controller.signal);
      await vi.waitFor(() => expect(onRpcStarted).toHaveBeenCalledWith("backgroundJobs.output"));
      controller.abort();

      await expect(pending).rejects.toMatchObject({
        message: "Bash job control aborted",
        errorCode: "TOOL_ABORTED",
      });
    });
  });
});
