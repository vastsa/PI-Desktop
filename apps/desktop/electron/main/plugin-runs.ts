import type { PluginRunEvent, PluginRunInput, PluginRunResult } from "@pi-desktop/plugin-sdk";
import type { RegisteredPluginTool } from "./plugin-runtime";
import { PluginRunQueue, type RunChannel } from "./plugin-run-queue";
import { parseRun, record, reject } from "./plugin-run-input";

export type BackgroundTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>, toolCallId?: string) => Promise<string>;
};

type Gateway = {
  active(): boolean;
  scoped(path: string | null): boolean;
  declaredLow(name: string): boolean;
  granted(permission: string): boolean;
  lookup(name: string): RegisteredPluginTool | undefined;
  audit(entry: Record<string, unknown>): void;
  emit?: (event: PluginRunEvent) => void;
};

export type PluginRunService = (request: RunChannel & {
  input: PluginRunInput;
  pluginId: string;
  check: () => void;
  bind: (sessionId?: string, projectId?: string, projectPath?: string) => void;
  cleanupFailed: () => void;
  external: BackgroundTool[];
  fileNames: string[];
  toolNames: string[];
}) => Promise<PluginRunResult>;

const fileTools = new Set(["Read", "Glob", "Grep", "Write", "Edit"]);
function bindTool(name: string, pluginId: string, gateway: Gateway, check: () => void,
  channel: RunChannel, history: string[], input: PluginRunInput): BackgroundTool {
  const { agentId } = input;
  if (name === "Delegate") {
    const targets = input.scope?.targets;
    if (!gateway.granted("agent.run.delegate") || !gateway.emit || !agentId || !targets?.length || targets.includes(agentId)) {
      reject("PERMISSION_DENIED");
    }
    return { name, description: "Ask the plugin to dispatch a task to a permitted peer. This is not a completion receipt.",
      parameters: { type: "object", properties: { target: { type: "string", enum: targets }, text: { type: "string" } },
        required: ["target", "text"], additionalProperties: false },
      async execute({ target, text }) {
        check();
        if (!gateway.granted("agent.run.delegate") || typeof target !== "string" || !targets.includes(target) ||
          typeof text !== "string" || !text.trim() || text.length > 16000) reject("DENIED");
        history.push(name);
        channel.emit({ type: "delegate", target, text });
        return "Delegation requested; the plugin decides whether to dispatch it.";
      },
    };
  }
  const tool = gateway.lookup(name);
  if (!tool || tool.pluginId !== pluginId || !record(tool.schema)) reject("PERMISSION_DENIED");
  const allowed = () => gateway.lookup(name) === tool && (tool.mcpPermission
    ? gateway.granted(tool.mcpPermission) && gateway.granted("agent.run.mcp")
    : tool.risk === "low" && gateway.granted("agent.tool.register") && gateway.granted("agent.run.tools") && gateway.declaredLow(tool.name));
  if (!allowed()) reject("PERMISSION_DENIED");
  const beforeDispatch = () => {
    check();
    if (!allowed()) reject("DENIED");
  };
  return {
    name, description: tool.description, parameters: tool.schema,
    async execute(args, toolCallId) {
      beforeDispatch();
      history.push(name);
      const value = await tool.execute(args, { signal: channel.signal, background: true, beforeDispatch,
        runId: channel.runId, agentId, toolCallId, projectId: channel.projectId, sessionId: channel.sessionId });
      beforeDispatch();
      const result = typeof value === "string" ? value : JSON.stringify(value ?? null);
      if (result.length > 200000) reject("LIMIT_EXCEEDED");
      return result;
    },
  };
}

export class PluginRuns {
  private readonly queues = new WeakMap<object, PluginRunQueue>();

  cancel(owner: object): void {
    this.queues.get(owner)?.cancel();
    this.queues.delete(owner);
  }

  async start(owner: object, pluginId: string, raw: unknown, service: PluginRunService, gateway: Gateway) {
    const input = parseRun(raw);
    if (!gateway.active() || !gateway.granted("agent.run")) reject("PERMISSION_DENIED");
    const queue = this.queues.get(owner) ?? new PluginRunQueue();
    this.queues.set(owner, queue);
    if ("runId" in input) return queue.control(input, path => gateway.granted("agent.run.project") && gateway.scoped(path));
    const { session, scope } = input;
    const names = input.tools ?? [];
    const fileNames = names.filter(name => fileTools.has(name));
    const writes = fileNames.some(name => name === "Write" || name === "Edit");
    if (writes && scope?.readOnly) reject("PERMISSION_DENIED");
    const authorized = (project: boolean) => gateway.active() && gateway.granted("agent.run") &&
      (!(session?.persist || session?.id) || gateway.granted("agent.run.session")) &&
      (!(input.keepTemporaryChat || session?.visible) || gateway.granted("session.import")) &&
      (!project || (gateway.granted("agent.run.project") && (!writes || gateway.granted("agent.run.project.write"))));
    if (!authorized(Boolean(session?.projectId))) reject("PERMISSION_DENIED");
    return queue.submit(input, gateway.emit, channel => {
      let path: string | null | undefined = session?.projectId || session?.id ? undefined : null;
      const check = () => {
        channel.signal.throwIfAborted();
        if (!authorized(Boolean(path || session?.projectId)) || (path !== undefined && !gateway.scoped(path))) reject("DENIED");
      };
      const bind = (sessionId?: string, projectId?: string, projectPath?: string) => {
        if ((session?.projectId && !projectPath) || (session?.id && sessionId !== session.id)) reject("DENIED");
        path = projectPath ?? null;
        channel.projectPath = projectPath;
        channel.sessionId = sessionId;
        channel.projectId = projectId ?? session?.projectId;
        check();
      };
      const toolNames: string[] = [];
      const external = names.filter(n => !fileTools.has(n)).map(n => bindTool(n, pluginId, gateway, check, channel, toolNames, input));
      return async () => {
        const now = Date.now();
        const cleanupFailed = () => gateway.audit({ api: "agent.run", pluginId, ok: false, errorCode: "CLEANUP_FAILED", ts: Date.now() });
        let status: PluginRunResult["stopReason"] = "failed";
        try {
          check();
          const result = await service({ ...channel, input, pluginId, check, bind, cleanupFailed, external, fileNames, toolNames });
          status = result.stopReason;
          return result;
        } finally {
          gateway.audit({ api: "agent.run", pluginId, ok: status === "completed", status, ts: Date.now(), durationMs: Date.now() - now });
        }
      };
    });
  }
}
