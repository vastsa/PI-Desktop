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

function fileTool(name: string, execute: BackgroundTool["execute"]): BackgroundTool {
  const definition = files.get(name);
  if (!definition) throw new Error("Unknown background tool");
  const [description, required] = definition;
  return {
    name, description: description + " in the isolated scratch directory. Use relative paths.",
    parameters: {
      type: "object", additionalProperties: false, required,
      properties: Object.fromEntries(required.map(key => [key, { type: "string" }])),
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
  return async ({ pluginId, runId, input, signal, check, cleanupFailed, external, fileNames, toolNames }) => {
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
      { ...parsed, thinkingLevel: "off", fastMode: false }, settings, parsed));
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
    const { token } = await duringSetup(signal,
      host.call<{ token: string }>("pluginAgent.begin", { pluginId, runId, tools: fileNames }), release);
    const identity = { pluginId, runId, token };
    try {
      assertLive();
      const tools = [...external, ...fileNames.map(name => fileTool(name, async args => {
        assertLive();
        toolNames.push(name);
        const response = await host.call<{ text: string }>("pluginAgent.execute", { ...identity, name, args });
        assertLive();
        return response.text;
      }))];
      const result: PluginRunResult = { runId, ...await run({
        pluginId, profile: dataDir, modelId: binding.modelId, provider,
        messages: input.messages, system: input.system, cacheKey: input.cacheKey,
        maxTurns: input.maxTurns ?? 8, signal, tools,
      }) };
      if (input.keepTemporaryChat) {
        try {
          assertLive();
          const { sessionId } = await host.call<{ sessionId: string }>("pluginAgent.save", {
            ...identity, messages: input.messages, text: result.text, toolNames, stopReason: result.stopReason,
          });
          result.sessionId = sessionId;
          saved(pluginId, sessionId);
        } catch {
          result.saveError = result.sessionId ? "REFRESH_FAILED" : "SAVE_FAILED";
        }
      }
      return result;
    } finally {
      await release(identity);
    }
  };
}
