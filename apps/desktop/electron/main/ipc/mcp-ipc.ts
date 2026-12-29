import { IPC, parseMcpImport, type ActivationScope, type AgentCapabilityMove, type AgentCapabilityQuery, type MarketSource, type McpServerInput, type McpServerRecord, type McpServerStatus } from "@pi-desktop/shared";
import type { McpOAuthManager } from "../mcp-oauth";
import type { HostProcess } from "../host-process";
import type { McpRegistrySearchResult } from "../mcp-registry-catalog";
import type { UserMcpRuntime } from "../user-mcp";
import type { IpcRegistrar } from "./types";

export type McpIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  invalidateCacheWarming?: () => Promise<void>;
  userMcp: UserMcpRuntime;
  oauth?: McpOAuthManager;
  currentWorkspacePath: () => string | null;
  refreshUserMcp: (projectPath?: string | null) => Promise<McpServerRecord[]>;
  describeError: (error: unknown) => string;
  sendToRenderer: (channel: string, payload?: unknown) => void;
  searchMcpMarket: (
    query: string,
    sources: MarketSource[],
    options?: { more?: boolean },
  ) => Promise<McpRegistrySearchResult>;
};

/** Register user-owned MCP server registry and runtime channels. */
export function registerMcpIpc({
  registrar,
  getHost,
  invalidateCacheWarming,
  userMcp,
  oauth,
  currentWorkspacePath,
  refreshUserMcp,
  describeError,
  sendToRenderer,
  searchMcpMarket,
}: McpIpcDependencies): void {
  let host: HostProcess | null = null;
  /**
   * Re-read every workspace the runtime holds a list for. A saved server can
   * be active in several projects, so deleting, disabling or rescoping it has
   * to reach all of them, not only the project open in the window.
   */
  const refreshAllWorkspaces = async (): Promise<void> => {
    const current = currentWorkspacePath();
    const others = userMcp.listedWorkspaces().filter((projectPath) => projectPath !== current);
    for (const projectPath of others) await refreshUserMcp(projectPath);
    await refreshUserMcp(current);
  };
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      return fn(...args);
    });
  };

  // The market's source aggregator never touches the host process, so it
  // registers outside the host-bound wrapper.
  registrar.handle(
    IPC.invoke.mcpMarketSearch,
    async ({
      query,
      sources,
      more,
    }: { query?: string; sources?: MarketSource[]; more?: boolean } = {}) =>
      searchMcpMarket(query ?? "", Array.isArray(sources) ? sources : [], { more: more === true }),
  );

  handle(IPC.invoke.mcpList, async ({ catalogOnly, ...query }: Partial<AgentCapabilityQuery> & { catalogOnly?: boolean } = {}) => {
    if (!host) throw new Error("host unavailable");
    const result = await host.call<{ servers: McpServerRecord[]; statuses?: McpServerStatus[] }>(
      "mcp.list",
      query,
    );
    // Status belongs to the project the query names, because the settings page
    // can view a project other than the one open in the window; the list
    // itself must include disabled records for the settings page.
    const projectPath = query.projectPath ?? currentWorkspacePath();
    if (catalogOnly === true) {
      return { servers: result.servers ?? [], statuses: userMcp.listStatuses(projectPath) };
    }
    await refreshUserMcp(projectPath);
    const statuses = await Promise.all(
      (await userMcp.refreshStatuses(projectPath)).map(async (status) => ({
        ...status,
        hasOauth: oauth ? await oauth.hasOAuth(status.serverId) : false,
      })),
    );
    return { servers: result.servers ?? [], statuses };
  });

  handle(IPC.invoke.mcpUpsert, async (server: McpServerInput) => {
    if (!host) throw new Error("host unavailable");
    const res = await host.call<{ server: McpServerRecord }>("mcp.upsert", { server });
    await invalidateCacheWarming?.();
    await refreshAllWorkspaces();
    sendToRenderer(IPC.event.pluginChanged, { reason: "mcp", pluginId: res.server?.id });
    if (res.server && res.server.enabled !== false) {
      void userMcp
        .test(res.server.id, currentWorkspacePath())
        .then(() => {
          sendToRenderer(IPC.event.pluginChanged, { reason: "mcp", pluginId: res.server.id });
        })
        .catch(() => {});
    }
    return res;
  });

  handle(
    IPC.invoke.mcpRemove,
    async (payload: { id: string } & Partial<AgentCapabilityQuery>) => {
      if (!host) throw new Error("host unavailable");
      const res = await host.call("mcp.remove", payload);
      await invalidateCacheWarming?.();
      await oauth?.deleteOAuth(payload.id);
      await refreshAllWorkspaces();
      sendToRenderer(IPC.event.pluginChanged,{ reason: "mcp", pluginId: payload.id });
      return res;
    },
  );

  handle(
    IPC.invoke.mcpSetEnabled,
    async (payload: { id: string; enabled: boolean } & Partial<AgentCapabilityQuery>) => {
      if (!host) throw new Error("host unavailable");
      const res = await host.call("mcp.setEnabled", payload);
      await invalidateCacheWarming?.();
      await refreshAllWorkspaces();
      sendToRenderer(IPC.event.pluginChanged,{ reason: "mcp", pluginId: payload.id });
      return res;
    },
  );

  handle(
    IPC.invoke.mcpSetScope,
    async (payload: { id: string; scope: ActivationScope }) => {
      if (!host) throw new Error("host unavailable");
      const res = await host.call("mcp.setScope", payload);
      await invalidateCacheWarming?.();
      await refreshAllWorkspaces();
      sendToRenderer(IPC.event.pluginChanged,{ reason: "mcp", pluginId: payload.id });
      return res;
    },
  );

  /**
   * Move a server between the global and a project's `.agents/servers`.
   *
   * Ownership changes, so both levels change: the project runtime is rebuilt and
   * the renderer is told which id the server ended up under, because a move into
   * an occupied destination renames it.
   */
  handle(IPC.invoke.mcpTransfer, async (payload: AgentCapabilityMove) => {
    if (!host) throw new Error("host unavailable");
    const res = await host.call<{ server: McpServerRecord }>("mcp.transfer", payload);
    await invalidateCacheWarming?.();
    if (res.server?.id && payload.id && payload.id !== res.server.id) {
      await oauth?.transferOAuth(payload.id, res.server.id);
    }
    await refreshAllWorkspaces();
    sendToRenderer(IPC.event.pluginChanged,{ reason: "mcp", pluginId: res.server?.id });
    return res;
  });

  handle(
    IPC.invoke.mcpTest,
    async (payload: { id: string } & Partial<AgentCapabilityQuery>) => {
      if (!host) throw new Error("host unavailable");
      const query = {
        ...(payload.level ? { level: payload.level } : {}),
        ...(payload.projectPath ? { projectPath: payload.projectPath } : {}),
      } satisfies Partial<AgentCapabilityQuery>;
      const listed = await host.call<{ servers: McpServerRecord[] }>("mcp.list", query);
      // Test the saved record directly: it may be disabled or belong to a
      // project other than the open one, and no workspace's list changes.
      const saved = (listed.servers ?? []).find((record) => record.id === payload.id);
      const status = await userMcp.test(payload.id, payload.projectPath ?? currentWorkspacePath(), saved);
      await refreshUserMcp(currentWorkspacePath());
      sendToRenderer(IPC.event.pluginChanged,{ reason: "mcp", pluginId: payload.id });
      const hasOauth = oauth ? await oauth.hasOAuth(payload.id) : false;
      return { status: { ...status, hasOauth } };
    },
  );

  handle(
    IPC.invoke.mcpOauthStart,
    async (payload: { id: string; openBrowser?: boolean } & Partial<AgentCapabilityQuery>) => {
      if (!host) throw new Error("host unavailable");
      if (!oauth) throw new Error("OAuth manager unavailable");
      const query = {
        ...(payload.level ? { level: payload.level } : {}),
        ...(payload.projectPath ? { projectPath: payload.projectPath } : {}),
      } satisfies Partial<AgentCapabilityQuery>;
      const listed = await host.call<{ servers: McpServerRecord[] }>("mcp.list", query);
      const server = listed.servers.find((item) => item.id === payload.id);
      if (!server) throw new Error(`MCP server not found: ${payload.id}`);
      if (server.transport !== "http" || !server.url) {
        throw new Error(`MCP server ${payload.id} is not an HTTP transport server`);
      }

      return oauth.start(server.id, server.url, server, { openBrowser: payload.openBrowser !== false });
    },
  );

  handle(
    IPC.invoke.mcpOauthCancel,
    async (payload: { loginId?: string; id?: string }) => {
      if (!oauth) return { ok: false };
      const target = payload?.loginId || payload?.id;
      return { ok: typeof target === "string" && oauth.cancel(target) };
    },
  );

  // A device that cannot reach this computer's callback address pastes it.
  handle(IPC.invoke.mcpOauthRespond, async (payload: { loginId: string; url: string }) =>
    ({ ok: await oauth?.submitCallback(payload.loginId, payload.url) ?? false }));

  /**
   * Import a pasted MCP configuration. Servers are saved one at a time so a
   * single bad entry costs that entry rather than the whole paste.
   */
  handle(IPC.invoke.mcpImport, async (payload: { text: string }) => {
    if (!host) throw new Error("host unavailable");
    const parsed = parseMcpImport(String(payload?.text ?? ""));
    const imported: McpServerRecord[] = [];
    const failed = [...parsed.skipped];
    for (const server of parsed.servers) {
      try {
        const res = await host.call<{ server: McpServerRecord }>("mcp.upsert", { server });
        imported.push(res.server);
        await invalidateCacheWarming?.();
      } catch (error) {
        failed.push({ id: server.id, reason: describeError(error) });
      }
    }
    await refreshAllWorkspaces();
    if (imported.length) {
      sendToRenderer(IPC.event.pluginChanged,{ reason: "mcp" });
    }
    return { imported, failed };
  });

}
