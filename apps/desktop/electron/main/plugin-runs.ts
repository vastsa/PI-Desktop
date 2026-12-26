import { randomUUID } from "node:crypto";
import type { PluginRunInput, PluginRunResult } from "@pi-desktop/plugin-sdk";
import type { RegisteredPluginTool } from "./plugin-runtime";

export type BackgroundTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<string>;
};

type Gateway = {
  active(): boolean;
  granted(permission: string): boolean;
  lookup(name: string): RegisteredPluginTool | undefined;
  audit(entry: Record<string, unknown>): void;
};

export type PluginRunService = (request: {
  input: PluginRunInput;
  pluginId: string;
  runId: string;
  signal: AbortSignal;
  check: () => void;
  cleanupFailed: () => void;
  external: BackgroundTool[];
  fileNames: string[];
  toolNames: string[];
}) => Promise<PluginRunResult>;

const fileTools = new Set(["Read", "Glob", "Grep", "Write", "Edit"]);
function reject(code: string): never {
  throw Object.assign(new Error("agent.run: " + code), { code });
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function valid(value: unknown): asserts value {
  if (!value) reject("INVALID_ARGUMENT");
}
function parse(raw: unknown): PluginRunInput {
  valid(record(raw));
  const { modelKey, messages, tools = [], system, cacheKey, maxTurns = 8, timeoutMs = 120000, keepTemporaryChat = false } = raw;
  valid(Object.keys(raw).every(key => ["modelKey", "messages", "tools", "system", "cacheKey", "maxTurns", "timeoutMs", "keepTemporaryChat"].includes(key)));
  valid(typeof modelKey === "string" && modelKey.length <= 512 && /^[^/\s]+\/\S+$/.test(modelKey));
  valid(typeof keepTemporaryChat === "boolean");
  valid(typeof maxTurns === "number" && Number.isInteger(maxTurns) && maxTurns >= 1 && maxTurns <= 32);
  valid(typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 300000);
  valid(system === undefined || (typeof system === "string" && system.length <= 32768));
  valid(cacheKey === undefined || (typeof cacheKey === "string" && cacheKey.trim().length > 0 && cacheKey.length <= 256));
  valid(Array.isArray(tools) && tools.length <= 32 && tools.every(t => typeof t === "string" && t.length && t.length <= 256));
  valid(new Set(tools).size === tools.length);
  valid(Array.isArray(messages) && messages.length > 0 && messages.length <= 512);
  let remaining = 200000;
  const clean = messages.map((message: unknown) => {
    valid(record(message));
    const { role, content } = message;
    valid(role === "user" || role === "assistant");
    valid(typeof content === "string" && content.trim().length > 0);
    remaining -= content.length;
    valid(remaining >= 0);
    return { role, content } as const;
  });
  return { modelKey, messages: clean, tools: [...tools], system, cacheKey, maxTurns, timeoutMs, keepTemporaryChat };
}

function bindTool(name: string, pluginId: string, gateway: Gateway, check: () => void,
  signal: AbortSignal, history: string[]): BackgroundTool {
  const tool = gateway.lookup(name);
  if (!tool || tool.pluginId !== pluginId || !record(tool.schema)) reject("PERMISSION_DENIED");
  const allowed = () => gateway.lookup(name) === tool && (tool.mcpPermission
    ? gateway.granted(tool.mcpPermission) && gateway.granted("agent.run.mcp")
    : tool.risk === "low" && gateway.granted("agent.tool.register"));
  if (!allowed()) reject("PERMISSION_DENIED");
  const beforeDispatch = () => {
    check();
    if (!allowed()) reject("DENIED");
  };
  return {
    name, description: tool.description, parameters: tool.schema,
    async execute(args) {
      beforeDispatch();
      history.push(name);
      const value = await tool.execute(args, { signal, background: true, beforeDispatch });
      beforeDispatch();
      const result = typeof value === "string" ? value : JSON.stringify(value ?? null);
      if (result.length > 200000) reject("LIMIT_EXCEEDED");
      return result;
    },
  };
}

/** Key cancellation by the loaded generation, never by a reusable plugin or cache id. */
export class PluginRuns {
  private readonly pending = new WeakMap<object, Set<AbortController>>();
  private readonly starts = new WeakMap<object, number[]>();

  cancel(owner: object): void {
    for (const controller of this.pending.get(owner) ?? []) controller.abort("cancelled");
  }

  async start(owner: object, pluginId: string, raw: unknown, service: PluginRunService, gateway: Gateway) {
    const input = parse(raw);
    const authorized = () => gateway.active() && gateway.granted("agent.run") &&
      (!input.keepTemporaryChat || gateway.granted("session.import"));
    if (!authorized()) reject("PERMISSION_DENIED");
    const pending = this.pending.get(owner) ?? new Set<AbortController>();
    const now = Date.now();
    const recent = (this.starts.get(owner) ?? []).filter(at => now - at < 60000);
    if (pending.size >= 2 || recent.length >= 8) reject("RATE_LIMITED");
    const controller = new AbortController();
    const { signal } = controller;
    const check = () => {
      signal.throwIfAborted();
      if (!authorized()) reject("DENIED");
    };
    const toolNames: string[] = [];
    const names = input.tools ?? [];
    const fileNames = names.filter(name => fileTools.has(name));
    const external = names.filter(name => !fileTools.has(name)).map(name => bindTool(name, pluginId, gateway, check, signal, toolNames));
    pending.add(controller);
    this.pending.set(owner, pending);
    this.starts.set(owner, [...recent, now]);
    const timer = setTimeout(() => controller.abort("timeout"), input.timeoutMs);
    const runId = randomUUID();
    let status: PluginRunResult["stopReason"] = "failed";
    try {
      const cleanupFailed = () => gateway.audit({ api: "agent.run", pluginId, ok: false, errorCode: "CLEANUP_FAILED", ts: Date.now() });
      const result = await service({ input, pluginId, runId, signal, check, cleanupFailed, external, fileNames, toolNames });
      status = result.stopReason;
      return result;
    } catch (error) {
      if (signal.aborted) status = signal.reason === "timeout" ? "timeout" : "cancelled";
      else if (record(error) && error.code === "DENIED") status = "denied";
      return { runId, text: "", stopReason: status, turns: 0, toolCalls: toolNames.length,
        usage: { inputTokens: 0, outputTokens: 0, incomplete: true } };
    } finally {
      clearTimeout(timer);
      pending.delete(controller);
      controller.abort("finished");
      gateway.audit({ api: "agent.run", pluginId, ok: status === "completed", status, ts: Date.now(), durationMs: Date.now() - now });
    }
  }
}
