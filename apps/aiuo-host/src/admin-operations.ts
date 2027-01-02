import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";

import { RacpError, type AgentHost } from "@pi-desktop/agent-host";
import { canonicalDirectory, type HostRpc } from "@pi-desktop/host-runtime";
import type { RacpAdminAccess } from "@pi-desktop/racp";
import { redactNetworkProxy, type AppSettings, type ProviderPublic } from "@pi-desktop/shared";

import { hostError } from "./host-operations.js";
import {
  createAiuoProviderOperations,
  ensureDefaultModelForProvider,
  scrubSecrets,
  type FetchLike,
} from "./provider-operations.js";
import { createAiuoHostUpdateOperations } from "./update-check.js";

type ProviderResult = { provider: ProviderPublic | null };

async function containedDirectory(path: string, browseRoot: string): Promise<string> {
  const target = await canonicalDirectory(path);
  const rootReal = await realpath(browseRoot).catch(() => browseRoot);
  if (
    target !== rootReal &&
    !target.startsWith(rootReal.endsWith(sep) ? rootReal : rootReal + sep)
  ) {
    throw new RacpError("REMOTE_PATH_FORBIDDEN", "path is outside the browsable root");
  }
  return target;
}

/**
 * Settings and records a headless Host really acts on. MCP servers, plugins,
 * vendor accounts and goals need parts only Desktop runs, so they are not
 * offered rather than stored without effect.
 */
export function createAiuoHostAdmin({
  getHost,
  agentHost,
  changed,
  browseRoot,
  dataDir,
  currentVersion,
  projectPath,
  fetchFn,
  log,
}: {
  getHost: () => HostRpc | null;
  agentHost: Pick<AgentHost, "reorderTurn">;
  changed(topic: "provider" | "skill" | "session" | "project" | "update"): void;
  browseRoot?: string;
  dataDir?: string;
  currentVersion?: string;
  projectPath?: (projectId: string) => Promise<string>;
  fetchFn?: FetchLike;
  log?: (level: "warn", message: string, data?: Record<string, unknown>) => void;
}): RacpAdminAccess {
  const root = resolve(browseRoot ?? homedir());
  const requireHost = (): HostRpc => {
    const host = getHost();
    if (!host) throw new RacpError("AGENT_UNAVAILABLE", "host-core is not running", { retriable: true });
    return host;
  };
  const call = async <T>(method: string, params: object = {}): Promise<T> =>
    requireHost().call<T>(method, params as Record<string, unknown>).catch(hostError);
  const changing = async <T>(topic: Parameters<typeof changed>[0], work: Promise<T>): Promise<T> => {
    const result = await work;
    changed(topic);
    return result;
  };
  const ok = async (topic: Parameters<typeof changed>[0], work: Promise<unknown>) => { await changing(topic, work); return { ok: true }; };
  /** An error or reply may quote the key that was just sent. */
  const withholding = async <T>(secret: string | undefined, work: Promise<T>): Promise<T> => {
    try {
      return scrubSecrets(await work, [secret]);
    } catch (error) {
      const racp = error instanceof RacpError ? error : new RacpError("INTERNAL", error instanceof Error ? error.message : String(error));
      throw secret ? new RacpError(racp.code, scrubSecrets(racp.message, [secret]), { retriable: racp.retriable, details: scrubSecrets(racp.details, [secret]) }) : racp;
    }
  };
  const savingProvider = async <T extends { provider: ProviderPublic | null }>(
    secret: string | undefined,
    work: Promise<T>,
  ): Promise<T> =>
    withholding(
      secret,
      changing(
        "provider",
        work.then(async (result) => {
          const host = getHost();
          if (host && result.provider) await ensureDefaultModelForProvider(host, result.provider, log);
          return result;
        }),
      ),
    );
  const providerOps = createAiuoProviderOperations({
    getHost,
    changed: () => changed("provider"),
    fetchFn,
    log,
  });
  const updateOps = createAiuoHostUpdateOperations({
    currentVersion,
    dataDir,
    changed: () => changed("update"),
    fetchFn,
    log,
  });
  return {
    ...updateOps,
    "setting/get": async () => {
      const current = await call<AppSettings>("settings.get", {});
      return { settings: current.networkProxy ? { ...current, networkProxy: redactNetworkProxy(current.networkProxy) } : current };
    },
    "commandShell/list": () => call("commandShells.list"),
    "provider/list": async () => ({ providers: (await call<{ providers: ProviderPublic[] }>("providers.list", { includeDisabled: true })).providers }),
    "provider/create": (input) => savingProvider(input.secretValue, call<{ provider: ProviderPublic }>("providers.create", input)),
    "provider/update": (input) => savingProvider(input.secretValue, call<ProviderResult>("providers.update", input)),
    "provider/setSecret": (input) => savingProvider(input.secretValue, call<ProviderResult>("providers.setSecret", input)),
    "provider/delete": (input) => ok("provider", call("providers.delete", input)),
    "provider/reorder": (input) => ok("provider", call("providers.reorder", input)),
    ...providerOps,

    "skill/list": (input) => call("skills.list", input),
    "skill/read": (input) => call("skills.read", input),
    "skill/create": (input) => changing("skill", call("skills.create", input)),
    "skill/update": (input) => changing("skill", call("skills.update", input)),
    "skill/remove": (input) => ok("skill", call("skills.remove", input)),
    "skill/setEnabled": (input) => ok("skill", call("skills.setEnabled", input)),
    "skill/setScope": (input) => ok("skill", call("skills.setScope", input)),
    "skill/transfer": (input) => changing("skill", call("skills.transfer", input)),

    "subagent/list": () => call("agents.list"),
    "subagent/read": (input) => call("agents.read", input),
    "subagent/create": (input) => changing("skill", call("agents.create", input)),
    "subagent/update": (input) => changing("skill", call("agents.update", input)),
    "subagent/remove": (input) => ok("skill", call("agents.remove", input)),
    "subagent/setEnabled": (input) => ok("skill", call("agents.setEnabled", input)),
    "subagent/setScope": (input) => ok("skill", call("agents.setScope", input)),
    "subagent/setBuiltinEnabled": (input) => changing("skill", call("agents.setBuiltinEnabled", input)),

    "projectGroup/list": () => call("project.groups.list"),
    "projectGroup/create": async (input) => {
      const folders = await Promise.all(input.folders.map((folder) => containedDirectory(folder, root)));
      return changing("project", call("project.group.create", { name: input.name, folders }));
    },
    "projectGroup/rename": (input) => changing("project", call("project.group.rename", input)),
    "projectGroup/update": async (input) => {
      const folders = await Promise.all(input.folders.map((folder) => containedDirectory(folder, root)));
      const primary = input.primary ? await containedDirectory(input.primary, root) : undefined;
      return changing("project", call("project.group.update", {
        groupId: input.groupId,
        name: input.name,
        folders,
        ...(primary ? { primary } : {}),
      }));
    },
    "projectGroup/memoryGet": (input) => call("project.group.memory.get", input),
    "projectGroup/memorySave": (input) => changing("project", call("project.group.memory.set", input)),
    "projectGroup/instructionsGet": (input) => call("project.group.instructions.get", input),
    "projectGroup/instructionsSave": (input) => changing("project", call("project.group.instructions.set", input)),
    "project/memoryGet": ({ projectPath }) => call("project.memory.get", { path: projectPath }),
    "project/memorySave": ({ projectPath, entries }) => changing("project", call("project.memory.set", { path: projectPath, entries })),
    "project/remove": ({ path, deleteGroup }) =>
      changing("project", call("projects.remove", { path, ...(deleteGroup === true ? { deleteGroup: true } : {}) })),

    "session/searchContext": (input) => call("search.context", input),
    "session/usageCost": (input) => call("session.usageCost", input),
    "session/deleteMessage": (input) => changing("session", call("session.deleteMessage", input)),
    "session/moveProject": async ({ sessionId, projectId }) => {
      const targetPath = projectId === null
        ? null
        : projectPath
          ? await projectPath(projectId).catch(hostError)
          : await containedDirectory(projectId, root);
      return ok("session", call("session.moveProject", { sessionId, projectPath: targetPath }));
    },
    "backgroundTask/list": () => call("backgroundTasks.list"),
    "backgroundTask/output": (input) => call("backgroundTasks.output", input),
    "backgroundTask/stop": (input) => call("backgroundTasks.stop", input),
    "backgroundTask/stopSession": (input) => call("backgroundTasks.stopSession", input),
    "stat/getTokenUsageHistory": (input) => call("stats.getTokenUsageHistory", input),
    "workspace/reviewTurns": (input) => call("review.turns", input),
    "workspace/reviewChanges": (input) => call("review.changes", input),
    "workspace/reviewContext": (input) => call("review.context", input),
    "workspace/reviewRollback": (input) => changing("session", call("review.rollback", input)),
    "workspace/reviewRollbackFile": (input) => changing("session", call("review.rollbackFile", input)),
    "turn/reorder": ({ turnId, direction }, principal) => agentHost.reorderTurn(principal, turnId, direction),
  };
}
