import { RacpError, type AgentHost } from "@pi-desktop/agent-host";
import type { HostRpc } from "@pi-desktop/host-runtime";
import type { RacpAdminAccess } from "@pi-desktop/racp";
import type { ProviderPublic } from "@pi-desktop/shared";

import { hostError } from "./host-operations.js";

type ProviderResult = { provider: ProviderPublic | null };

/**
 * Settings and records a headless Host really acts on. MCP servers, plugins,
 * vendor accounts and goals need parts only Desktop runs, so they are not
 * offered rather than stored without effect.
 */
export function createAiuoHostAdmin({ getHost, agentHost, changed }: {
  getHost: () => HostRpc | null;
  agentHost: Pick<AgentHost, "reorderTurn">;
  changed(topic: "provider" | "skill" | "session"): void;
}): RacpAdminAccess {
  const call = async <T>(method: string, params: object = {}): Promise<T> => {
    const host = getHost();
    if (!host) throw new RacpError("AGENT_UNAVAILABLE", "host-core is not running", { retriable: true });
    return host.call<T>(method, params as Record<string, unknown>).catch(hostError);
  };
  const changing = async <T>(topic: Parameters<typeof changed>[0], work: Promise<T>): Promise<T> => {
    const result = await work;
    changed(topic);
    return result;
  };
  const ok = async (topic: Parameters<typeof changed>[0], work: Promise<unknown>) => { await changing(topic, work); return { ok: true }; };
  /** An error may quote the key that was just sent. */
  const withholding = async <T>(secret: string | undefined, work: Promise<T>): Promise<T> => work.catch((error: RacpError) => {
    throw secret ? new RacpError(error.code, error.message.replaceAll(secret, "***")) : error;
  });
  return {
    "provider/list": async () => ({ providers: (await call<{ providers: ProviderPublic[] }>("providers.list", { includeDisabled: true })).providers }),
    "provider/create": (input) => withholding(input.secretValue, changing("provider", call<{ provider: ProviderPublic }>("providers.create", input))),
    "provider/update": (input) => withholding(input.secretValue, changing("provider", call<ProviderResult>("providers.update", input))),
    "provider/setSecret": (input) => withholding(input.secretValue, changing("provider", call<ProviderResult>("providers.setSecret", input))),
    "provider/delete": (input) => ok("provider", call("providers.delete", input)),
    "provider/reorder": (input) => ok("provider", call("providers.reorder", input)),

    "skill/list": (input) => call("skills.list", input),
    "skill/read": (input) => call("skills.read", input),
    "skill/create": (input) => changing("skill", call("skills.create", input)),
    "skill/update": (input) => changing("skill", call("skills.update", input)),
    "skill/remove": (input) => ok("skill", call("skills.remove", input)),
    "skill/setEnabled": (input) => ok("skill", call("skills.setEnabled", input)),
    "skill/setScope": (input) => ok("skill", call("skills.setScope", input)),
    "skill/transfer": (input) => changing("skill", call("skills.transfer", input)),

    "projectGroup/list": () => call("project.groups.list"),
    "session/searchContext": (input) => call("search.context", input),
    "session/usageCost": (input) => call("session.usageCost", input),
    "stat/getTokenUsageHistory": (input) => call("stats.getTokenUsageHistory", input),
    "workspace/reviewTurns": (input) => call("review.turns", input),
    "workspace/reviewChanges": (input) => call("review.changes", input),
    "workspace/reviewContext": (input) => call("review.context", input),
    "workspace/reviewRollback": (input) => changing("session", call("review.rollback", input)),
    "workspace/reviewRollbackFile": (input) => changing("session", call("review.rollbackFile", input)),
    "turn/reorder": ({ turnId, direction }, principal) => agentHost.reorderTurn(principal, turnId, direction),
  };
}
