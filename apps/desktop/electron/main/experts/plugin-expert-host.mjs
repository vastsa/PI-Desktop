/**
 * Plugin-worker runtime support for Session Experts (loaded by plugin-host-process.mjs).
 *
 * Loads a specific Expert version's `entry` module inside the isolated plugin
 * process and builds the controlled `ExpertRuntimeContext`:
 * - `ctx.state`: proxied via broker to Host Core `experts.state.*` (strictly
 *   scoped to host-authoritative `sessionId` via invocation token, 10 MiB limit, no credentials).
 * - `ctx.readWorkspaceFile`: bounded (<= 1 MiB) read-only workspace helper with
 *   `realpathSync` containment that refuses reading inside `dataDir`.
 * - Never grants `startTurn`, Goal state writes, or credentials.
 */
import { realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const MAX_WORKSPACE_READ_BYTES = 1024 * 1024;
const loadedExpertModules = new Map();

function resolveSafePath(rootDir, relativePath) {
  if (typeof relativePath !== "string" || !relativePath.trim() || relativePath.includes("\0")) {
    const error = new Error(`Invalid relative path: ${String(relativePath)}`);
    error.code = "INVALID_ARGUMENT";
    throw error;
  }
  const root = resolve(rootDir);
  const target = resolve(root, relativePath);
  if (target === root || !target.startsWith(root + sep)) {
    const error = new Error(`Path escapes root directory: ${relativePath}`);
    error.code = "INVALID_ARGUMENT";
    throw error;
  }
  const realRoot = realpathSync(root);
  const realTarget = realpathSync(target);
  const rel = relative(realRoot, realTarget);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    const error = new Error(`Path escapes root directory via symlink: ${relativePath}`);
    error.code = "INVALID_ARGUMENT";
    throw error;
  }
  return realTarget;
}

function isInsideDir(targetRealPath, dirPath) {
  if (typeof dirPath !== "string" || !dirPath.trim()) return false;
  let dirRealPath;
  try {
    dirRealPath = realpathSync(dirPath.trim());
  } catch {
    dirRealPath = resolve(dirPath.trim());
  }
  const rel = relative(dirRealPath, targetRealPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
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
  const stateToken = typeof payload?.stateToken === "string" ? payload.stateToken : "";
  const pluginId = String(payload?.pluginId ?? "");
  const expertId = String(payload?.expertId ?? "");
  const version = String(payload?.version ?? "");
  const workspacePath =
    typeof payload?.workspacePath === "string" && payload.workspacePath.trim()
      ? payload.workspacePath.trim()
      : undefined;
  const dataDir =
    typeof payload?.dataDir === "string" && payload.dataDir.trim()
      ? payload.dataDir.trim()
      : process.env.PI_DATA_DIR;

  const state = {
    get: (key) => callBroker("experts.state.get", [sessionId, String(key), stateToken]),
    set: async (key, value) => {
      await callBroker("experts.state.set", [sessionId, String(key), value, stateToken]);
    },
    delete: async (key) => {
      await callBroker("experts.state.delete", [sessionId, String(key), stateToken]);
    },
    list: () => callBroker("experts.state.list", [sessionId, stateToken]),
    readFile: (name) => callBroker("experts.state.readFile", [sessionId, String(name), stateToken]),
    writeFile: async (name, content) => {
      await callBroker("experts.state.writeFile", [sessionId, String(name), String(content), stateToken]);
    },
    deleteFile: async (name) => {
      await callBroker("experts.state.deleteFile", [sessionId, String(name), stateToken]);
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
            if (isInsideDir(target, dataDir)) {
              const error = new Error("Workspace read inside application data directory is denied");
              error.code = "PERMISSION_DENIED";
              throw error;
            }
            const st = await stat(target);
            if (!st.isFile()) {
              const error = new Error("Workspace target is not a regular file");
              error.code = "INVALID_ARGUMENT";
              throw error;
            }
            if (st.size > MAX_WORKSPACE_READ_BYTES) {
              const error = new Error(`Workspace file exceeds ${MAX_WORKSPACE_READ_BYTES} byte limit`);
              error.code = "LIMIT_EXCEEDED";
              throw error;
            }
            const buf = await readFile(target);
            if (buf.byteLength > MAX_WORKSPACE_READ_BYTES) {
              const error = new Error(`Workspace file exceeds ${MAX_WORKSPACE_READ_BYTES} byte limit`);
              error.code = "LIMIT_EXCEEDED";
              throw error;
            }
            return buf.toString("utf8");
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
      const toolsObj = expertMod?.tools;
      const handler =
        toolsObj && typeof toolsObj === "object" && Object.hasOwn(toolsObj, toolName)
          ? toolsObj[toolName]
          : undefined;
      if (typeof handler !== "function") {
        const error = new Error(`Expert private tool handler not found: ${toolName}`);
        error.code = "TOOL_NOT_FOUND";
        throw error;
      }
      return await handler(payload?.args ?? {}, ctx);
    }
    case "expert.beforeTurnFinish": {
      const checkId = String(payload?.context?.checkId ?? "");
      const checksObj = expertMod?.checks;
      const handler =
        checksObj && typeof checksObj === "object" && Object.hasOwn(checksObj, checkId)
          ? checksObj[checkId]
          : typeof expertMod?.beforeTurnFinish === "function"
            ? expertMod.beforeTurnFinish
            : undefined;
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
