/**
 * Plugin-worker runtime support for Session Experts (loaded by plugin-host-process.mjs).
 *
 * Loads a specific Expert version's `entry` module inside the isolated plugin
 * process and builds the controlled `ExpertRuntimeContext`:
 * - `ctx.state`: proxied via broker to Host Core `experts.state.*` (strictly
 *   scoped to `sessionId`, 10 MiB limit, no credentials).
 * - `ctx.readWorkspaceFile`: bounded read-only workspace helper when workspacePath exists.
 * - Never grants `startTurn`, Goal state writes, or credentials.
 */
import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const loadedExpertModules = new Map();

function resolveSafePath(rootDir, relativePath) {
  const root = resolve(rootDir);
  const target = resolve(root, relativePath);
  if (target !== root && !target.startsWith(root + sep)) {
    const error = new Error(`Path escapes root directory: ${relativePath}`);
    error.code = "INVALID_ARGUMENT";
    throw error;
  }
  return target;
}

async function loadExpertModule(pluginPath, entryRelativePath, fallbackPluginModule) {
  if (!entryRelativePath) return fallbackPluginModule;
  const fullPath = resolveSafePath(pluginPath, entryRelativePath);
  const cached = loadedExpertModules.get(fullPath);
  if (cached) return cached;
  const mod = await import(pathToFileURL(fullPath).href);
  const expertMod = mod?.default && typeof mod.default === "object" ? mod.default : mod;
  loadedExpertModules.set(fullPath, expertMod);
  return expertMod;
}

function buildExpertRuntimeContext(payload, callBroker, signal) {
  const sessionId = String(payload?.sessionId ?? "");
  const pluginId = String(payload?.pluginId ?? "");
  const expertId = String(payload?.expertId ?? "");
  const version = String(payload?.version ?? "");
  const workspacePath = typeof payload?.workspacePath === "string" && payload.workspacePath.trim()
    ? payload.workspacePath.trim()
    : undefined;

  const state = {
    get: (key) => callBroker("experts.state.get", [sessionId, String(key)]),
    set: async (key, value) => {
      await callBroker("experts.state.set", [sessionId, String(key), value]);
    },
    delete: async (key) => {
      await callBroker("experts.state.delete", [sessionId, String(key)]);
    },
    list: () => callBroker("experts.state.list", [sessionId]),
    readFile: (name) => callBroker("experts.state.readFile", [sessionId, String(name)]),
    writeFile: async (name, content) => {
      await callBroker("experts.state.writeFile", [sessionId, String(name), String(content)]);
    },
    deleteFile: async (name) => {
      await callBroker("experts.state.deleteFile", [sessionId, String(name)]);
    },
  };

  return {
    sessionId,
    pluginId,
    expertId,
    version,
    ...(workspacePath ? { workspacePath } : {}),
    state,
    ...(signal ? { signal } : {}),
    readWorkspaceFile: workspacePath
      ? async (relativePath) => {
          try {
            const target = resolveSafePath(workspacePath, String(relativePath));
            return await readFile(target, "utf8");
          } catch (error) {
            if (error?.code === "ENOENT") return undefined;
            throw error;
          }
        }
      : undefined,
  };
}

export async function handleExpertParentCall({
  method,
  payload,
  pluginPath,
  pluginModule,
  callBroker,
  signal,
}) {
  const expertMod = await loadExpertModule(pluginPath, payload?.entry, pluginModule);
  const ctx = buildExpertRuntimeContext(payload, callBroker, signal);

  switch (method) {
    case "expert.activate": {
      if (typeof expertMod?.onActivate === "function") {
        await expertMod.onActivate(ctx);
      }
      return { ok: true };
    }
    case "expert.deactivate": {
      if (typeof expertMod?.onDeactivate === "function") {
        await expertMod.onDeactivate(ctx);
      }
      return { ok: true };
    }
    case "expert.executeTool": {
      const toolName = String(payload?.toolName ?? "");
      const handler = expertMod?.tools?.[toolName];
      if (typeof handler !== "function") {
        const error = new Error(`Expert private tool handler not found: ${toolName}`);
        error.code = "TOOL_NOT_FOUND";
        throw error;
      }
      return await handler(payload?.args ?? {}, ctx);
    }
    case "expert.beforeTurnFinish": {
      const checkId = String(payload?.context?.checkId ?? "");
      const handler = expertMod?.checks?.[checkId] ?? expertMod?.beforeTurnFinish;
      if (typeof handler !== "function") {
        return { action: "accept" };
      }
      return await handler(payload.context, ctx);
    }
    default: {
      const error = new Error(`unknown expert method: ${method}`);
      error.code = "UNSUPPORTED";
      throw error;
    }
  }
}

export function clearLoadedExpertModules() {
  loadedExpertModules.clear();
}
