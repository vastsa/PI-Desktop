import { resolveRunSystem } from "./plugin-run-context";
import { record, reject } from "./plugin-run-input";
import { runPluginAgent, type RuntimeProviderConfig } from "@pi-desktop/agent-runtime";
import type { PluginRunResult } from "@pi-desktop/plugin-sdk";
import { OAUTH_AUTH_KIND, type AppSettings } from "@pi-desktop/shared";
import { parsePluginModelKey } from "./plugin-agent-complete";
import type { BackgroundTool, PluginRunService } from "./plugin-runs";
import type { PluginServicesDependencies } from "./services/plugin-services";

const files = new Map<string, [string, string[]]>([
  ["Read", ["Read a text file", ["path"]]],
  ["Write", ["Write a text file", ["path", "content"]]],
  ["Edit", ["Replace one exact occurrence in a text file", ["path", "old_string", "new_string"]]],
  ["Glob", ["Find files by glob pattern", ["pattern"]]],
  ["Grep", ["Search text files by pattern", ["pattern"]]],
]);

function fileTool(name: string, project: boolean, execute: BackgroundTool["execute"]): BackgroundTool {
  const definition = files.get(name);
  if (!definition) throw new Error("Unknown background tool");
  const [description, required] = definition;
  const fields = name === "Glob" || name === "Grep" ? [...required, "path"] : required;
  return {
    name, description: description + (project ? " in the authorized project." : " in the isolated scratch directory.") + " Use relative paths.",
    parameters: {
      type: "object", additionalProperties: false, required,
      properties: Object.fromEntries(fields.map(key => [key, { type: "string" }])),
    },
    execute,
  };
}

/** A host RPC may settle after revocation. Never start work with a late grant. */
function duringSetup<T>(signal: AbortSignal, pending: Promise<T>, late?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    pending.then(value => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) late?.(value);
      else resolve(value);
    }, error => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
  });
}

export function createPluginRunService(
  { getHost, resolveSessionModel, vendorOAuth, dataDir }: Pick<PluginServicesDependencies,
    "getHost" | "resolveSessionModel" | "vendorOAuth" | "dataDir">,
  saved: (pluginId: string, sessionId: string) => void,
  run = runPluginAgent,
): PluginRunService {
  return async request => {
    const { pluginId, runId, input, signal, check, cleanupFailed, external, fileNames, toolNames } = request;
    const host = getHost();
    const parsed = parsePluginModelKey(input.modelKey);
    if (!host || !parsed) throw new Error("Plugin model unavailable");
    const assertLive = () => {
      check();
      if (host !== getHost()) throw new Error("Host restarted");
    };
    const settings = await duringSetup(signal, host.call<AppSettings>("settings.get"));
    assertLive();
    // Resolve only the binding. Regular launch also reads skills and project instructions.
    const { binding } = await duringSetup(signal, resolveSessionModel(runId,
      { ...parsed, thinkingLevel: input.thinkingLevel ?? "off", fastMode: false }, settings, parsed));
    assertLive();
    if (binding.extensionAgentKey || binding.id !== parsed.providerId || binding.modelId !== parsed.modelId) {
      throw new Error("Unexpected model binding");
    }
    const provider: RuntimeProviderConfig = {
      ...binding, supportedThinkingLevels: [...binding.supportedThinkingLevels],
      ...(binding.authKind === OAUTH_AUTH_KIND ? { resolveAuth: () => {
        assertLive();
        return vendorOAuth.resolveAuth(binding.id);
      } } : {}),
    };
    const release = async ({ token }: { token: string }) => {
      try {
        await host.call("pluginAgent.end", { pluginId, runId, token });
      } catch {
        cleanupFailed();
      }
    };
    const { session, scope, agentId } = input;
    const grant = await duringSetup(signal, host.call<{
      token: string; sessionId?: string; projectId?: string; projectPath?: string; visible?: boolean;
      pathsRestricted?: boolean;
      messages?: typeof input.messages;
    }>("pluginAgent.begin", {
      pluginId, runId, agentId, session,
      tools: (input.context?.projectInstructions || input.context?.skills?.length) && !fileNames.includes("Read") ? [...fileNames, "Read"] : fileNames,
      scope: scope && { readOnly: scope.readOnly, paths: scope.paths },
    }), release);
    const identity = { pluginId, runId, token: grant.token };
    try {
      request.bind(grant.sessionId, grant.projectId, grant.projectPath);
      assertLive();
      const projectContext = input.context?.projectInstructions || input.context?.memory || input.context?.skills?.length;
      if ((scope?.paths && !grant.projectPath) || (projectContext && (!grant.projectPath || grant.pathsRestricted))) reject("DENIED");
      const readInstructions = async (path: string) => {
        assertLive();
        try {
          const response = await host.call<{ text: string }>("pluginAgent.execute", {
            ...identity, name: "Read", args: { path },
          });
          return response.text.trim();
        } catch (error) {
          if (record(error) && error.errorCode === "NOT_FOUND") return "";
          throw error;
        }
      };
      const system = await duringSetup(signal, resolveRunSystem(input, grant.projectPath, host, assertLive, readInstructions, identity));
      const authorize = async () => {
        await request.boundary();
        assertLive();
        try {
          await duringSetup(signal, host.call("pluginAgent.check", identity));
        } catch {
          reject("DENIED");
        }
        assertLive();
      };
      const tools = [...external.map(tool => ({ ...tool, execute: async (args: Record<string, unknown>, toolCallId: string) => {
        await authorize();
        return tool.execute(args, toolCallId);
      } })), ...fileNames.map(name => fileTool(name, Boolean(grant.projectPath), async args => {
        await request.boundary();
        assertLive();
        toolNames.push(name);
        try {
          const response = await host.call<{ text: string }>("pluginAgent.execute", { ...identity, name, args });
          assertLive();
          return response.text;
        } catch (error) {
          if (record(error) && error.errorCode === "PERMISSION_DENIED") reject("DENIED");
          throw error;
        }
      }))];
      const submitted = [...input.messages];
      let recordedTurn: number | undefined;
      const result: PluginRunResult = { runId, ...await run({
        pluginId, agentId, projectId: grant.projectId, profile: dataDir, modelId: binding.modelId, provider,
        messages: [...(grant.messages ?? []), ...submitted], system, cacheKey: input.cacheKey,
        maxTurns: input.maxTurns ?? 8, signal, tools, maxTokens: input.maxTokens,
        thinkingLevel: input.thinkingLevel, attachments: input.attachments,
        onEvent: request.emit, hasPending: request.hasPending,
        beforeTurn: async completedReply => {
          await authorize();
          const texts = await request.beforeTurn();
          if (texts.length && completedReply?.text) {
            submitted.push({ role: "assistant", content: completedReply.text });
            recordedTurn = completedReply.turn;
          }
          for (const content of texts) submitted.push({ role: "user", content });
          return texts;
        },
      }) };
      request.seal();
      if (input.keepTemporaryChat || session?.persist || session?.id) {
        let dispatched = false;
        try {
          assertLive();
          dispatched = true;
          const { sessionId } = await duringSetup(signal, host.call<{ sessionId: string }>("pluginAgent.save", {
            ...identity, messages: submitted, text: recordedTurn === result.turns ? "" : result.text,
            toolNames: [...new Set(toolNames)], stopReason: result.stopReason,
          }));
          result.sessionId = sessionId;
          assertLive();
          if (input.keepTemporaryChat || grant.visible) saved(pluginId, sessionId);
        } catch {
          if (result.sessionId) result.saveError = "REFRESH_FAILED";
          else if (dispatched && (signal.aborted || host !== getHost())) result.saveError = "SAVE_UNKNOWN";
          else result.saveError = "SAVE_FAILED";
        }
      }
      return result;
    } finally {
      await release(identity);
    }
  };
}
