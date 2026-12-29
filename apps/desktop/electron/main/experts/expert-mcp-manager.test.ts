import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expertPrivateMcpToolWireName } from "@pi-desktop/shared";
import type { McpServerClientOptions, McpTool } from "../plugin-mcp";
import type { LoadedPlugin } from "../plugin-runtime";
import {
  createExpertInstanceManager,
  createExpertMcpManager,
  createExpertRegistry,
  expertMcpToolPtcBinding,
  prepareExpertForTurnLaunch,
  type ExpertMcpClient,
} from "./index";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Expert Private MCP Manager (all 4 modes, egress, role isolation, PTC binding, lifecycle)", () => {
  it("connects all 4 MCP modes (bare stdio, confined relative stdio, local HTTP/SSE, remote HTTPS), resolves refs, and checks redirects & metadata hosts", async () => {
    const pluginRoot = makeTempDir("pi-expert-mcp-");
    const outsideDir = makeTempDir("pi-expert-mcp-out-");
    mkdirSync(join(pluginRoot, "mcp"), { recursive: true });
    writeFileSync(join(pluginRoot, "mcp", "server.mjs"), "// local confined server\n");
    writeFileSync(join(outsideDir, "evil.mjs"), "// outside\n");
    symlinkSync(join(outsideDir, "evil.mjs"), join(pluginRoot, "mcp", "escape.mjs"));

    const capturedOpts: McpServerClientOptions[] = [];
    const closedIds: string[] = [];
    const audited: Array<Record<string, unknown>> = [];

    const manager = createExpertMcpManager({
      audit: (entry) => audited.push(entry),
      createClient: (opts): ExpertMcpClient => {
        capturedOpts.push(opts);
        const tools: McpTool[] = [
          { name: "run_query", description: `Query ${opts.server.id}`, inputSchema: { type: "object", properties: { q: { type: "string" } } } },
        ];
        return {
          connect: async () => tools,
          callTool: async (toolName, args) => ({ serverId: opts.server.id, toolName, args, values: opts.values }),
          close: () => {
            closedIds.push(opts.server.id);
          },
        };
      },
    });

    const snapshot = await manager.connectForInstance({
      sessionId: "s-4modes",
      pluginId: "acme.data",
      expertId: "analyst",
      version: "1.0.0",
      generation: "gen-1",
      rootPath: pluginRoot,
      servers: [
        // 1. Local stdio bare executable on PATH
        {
          id: "bare_stdio",
          transport: "stdio",
          command: "uvx",
          args: ["mcp-server-sqlite", "--read-only"],
          env: { MODE: "ro", API_TOKEN: { setting: "token" } },
        },
        // 2. Local stdio plugin-confined relative path
        {
          id: "confined_stdio",
          transport: "stdio",
          command: "./mcp/server.mjs",
          args: ["--stdio"],
        },
        // 2b. Symlink escaping plugin root -> MUST be skipped gracefully
        {
          id: "escaped_symlink",
          transport: "stdio",
          command: "./mcp/escape.mjs",
        },
        // 3. Local MCP URL/link form (loopback Streamable HTTP / SSE)
        {
          id: "local_http",
          transport: "http",
          url: "http://127.0.0.1:4321/mcp",
          headers: { Authorization: { setting: "authHeader" }, "X-Static": "1" },
        },
        // 4. Remote MCP URL/link form (HTTPS allowed domain)
        {
          id: "remote_https",
          transport: "http",
          url: "https://mcp.allowed.example/sse",
        },
        // 4b. Remote disallowed domain -> MUST be skipped gracefully
        {
          id: "remote_denied",
          transport: "http",
          url: "https://evil.unlisted.example/mcp",
        },
        // 4c. Cloud metadata host -> MUST be rejected even with anyHost or domain
        {
          id: "metadata_blocked",
          transport: "http",
          url: "http://169.254.169.254/latest/meta-data",
        },
      ],
      roles: {},
      netGrant: { domains: ["127.0.0.1", "mcp.allowed.example"], anyHost: false },
      settings: { token: "secret-tok", authHeader: "Bearer abc" },
    });

    // Only the 4 valid servers connected; 3 invalid/denied were skipped gracefully
    expect(capturedOpts.map((o) => o.server.id)).toEqual([
      "bare_stdio",
      "confined_stdio",
      "local_http",
      "remote_https",
    ]);
    expect(snapshot.mainTools).toHaveLength(4);
    expect(audited.filter((e) => e.api === "expert.mcp.skipped").map((e) => e.serverId)).toEqual([
      "escaped_symlink",
      "remote_denied",
      "metadata_blocked",
    ]);

    // Verify resolved env/headers from settings
    const bareOpt = capturedOpts.find((o) => o.server.id === "bare_stdio")!;
    expect(bareOpt.values).toEqual({ MODE: "ro", API_TOKEN: "secret-tok" });
    expect(bareOpt.commandPolicy).toBe("confined");

    const localHttpOpt = capturedOpts.find((o) => o.server.id === "local_http")!;
    expect(localHttpOpt.values).toEqual({ Authorization: "Bearer abc", "X-Static": "1" });

    // Verify redirect egress guard (`assertUrlAllowed`) blocks unlisted hosts and cloud metadata hosts
    const remoteOpt = capturedOpts.find((o) => o.server.id === "remote_https")!;
    expect(remoteOpt.assertUrlAllowed).toBeTypeOf("function");
    expect(() => remoteOpt.assertUrlAllowed!("https://mcp.allowed.example/v2/mcp")).not.toThrow();
    expect(() => remoteOpt.assertUrlAllowed!("https://evil.example/steal")).toThrow(/not allowed/);
    expect(() => remoteOpt.assertUrlAllowed!("http://169.254.169.254/latest")).toThrow(/metadata/);
    expect(() => remoteOpt.assertUrlAllowed!("http://[fd00:ec2::254]/")).toThrow(/metadata/);

    // Verify tool wire name, ptcBinding, and execution
    const remoteFull = expertPrivateMcpToolWireName("acme.data", "analyst", "remote_https", "run_query");
    const expectedBinding = expertMcpToolPtcBinding("acme.data", "analyst", "1.0.0", "gen-1", "remote_https", "run_query");
    const remoteDesc = snapshot.mainTools.find((t) => t.fullName === remoteFull)!;
    expect(remoteDesc.ptcBinding).toBe(expectedBinding);
    expect(remoteDesc.expertPrivateMcp).toBe(true);

    const callRes = await manager.callTool({
      sessionId: "s-4modes",
      toolName: remoteFull,
      role: "main",
      args: { q: "SELECT 1" },
      ptcBinding: expectedBinding,
      bound: true,
    });
    expect(callRes).toMatchObject({ serverId: "remote_https", toolName: "run_query", args: { q: "SELECT 1" } });

    manager.dispose();
    expect(closedIds).toEqual(["bare_stdio", "confined_stdio", "local_http", "remote_https"]);
  });

  it("enforces role scoping (Object.hasOwn), bound/ptcBinding, max 8 cap, per-server failure degradation, and cancellation", async () => {
    const pluginRoot = makeTempDir("pi-expert-mcp-roles-");
    let abortObserved = false;
    let closeCount = 0;

    const manager = createExpertMcpManager({
      createClient: (opts): ExpertMcpClient => ({
        connect: async () => {
          if (opts.server.id === "broken") throw new Error("ECONNREFUSED");
          return [{ name: "ping", description: `Ping ${opts.server.id}` }];
        },
        callTool: async (_toolName, _args, signal) =>
          new Promise((resolve, reject) => {
            if (opts.server.id === "slow") {
              signal?.addEventListener(
                "abort",
                () => {
                  abortObserved = true;
                  reject(Object.assign(new Error("aborted"), { code: "TOOL_ABORTED" }));
                },
                { once: true },
              );
              return;
            }
            resolve({ ok: true, serverId: opts.server.id });
          }),
        close: () => {
          closeCount += 1;
        },
      }),
    });

    const snapshot = await manager.connectForInstance({
      sessionId: "s-roles",
      pluginId: "acme.sec",
      expertId: "guard",
      version: "2.0.0",
      generation: "gen-2",
      rootPath: pluginRoot,
      servers: [
        { id: "main_srv", transport: "stdio", command: "node", args: ["-v"] },
        { id: "sub_srv", transport: "stdio", command: "node", args: ["-v"] },
        { id: "broken", transport: "stdio", command: "node", args: ["-v"] },
        { id: "slow", transport: "stdio", command: "node", args: ["-v"] },
      ],
      roles: {
        main: { mcp: ["main_srv", "slow"] },
        auditor: { mcp: ["sub_srv"] },
      },
      netGrant: { domains: [], anyHost: false },
      settings: {},
    });

    // Broken server degrades gracefully without crashing Expert; role lists are strictly isolated
    expect(snapshot.mainTools.map((t) => t.serverId)).toEqual(["main_srv", "slow"]);
    expect(snapshot.toolsByRole.auditor.map((t) => t.serverId)).toEqual(["sub_srv"]);

    const mainTool = snapshot.mainTools.find((t) => t.serverId === "main_srv")!;
    const subTool = snapshot.toolsByRole.auditor[0];
    const slowTool = snapshot.mainTools.find((t) => t.serverId === "slow")!;

    // Bare name rejected -> TOOL_NOT_FOUND
    await expect(
      manager.callTool({ sessionId: "s-roles", toolName: "ping", role: "main", args: {} }),
    ).rejects.toMatchObject({ code: "TOOL_NOT_FOUND" });

    // bound without ptcBinding -> TOOL_NOT_FOUND
    await expect(
      manager.callTool({ sessionId: "s-roles", toolName: mainTool.fullName, role: "main", args: {}, bound: true }),
    ).rejects.toMatchObject({ code: "TOOL_NOT_FOUND" });

    // Stale ptcBinding -> TOOL_NOT_FOUND
    await expect(
      manager.callTool({
        sessionId: "s-roles",
        toolName: mainTool.fullName,
        role: "main",
        args: {},
        ptcBinding: "expert_mcp:stale",
        bound: true,
      }),
    ).rejects.toMatchObject({ code: "TOOL_NOT_FOUND" });

    // Cross-role access -> PERMISSION_DENIED (including prototype keys!)
    await expect(
      manager.callTool({ sessionId: "s-roles", toolName: subTool.fullName, role: "main", args: {} }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(
      manager.callTool({ sessionId: "s-roles", toolName: mainTool.fullName, role: "auditor", args: {} }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(
      manager.callTool({ sessionId: "s-roles", toolName: mainTool.fullName, role: "constructor", args: {} }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

    // Auditor can call sub_srv
    expect(
      await manager.callTool({ sessionId: "s-roles", toolName: subTool.fullName, role: "auditor", args: {} }),
    ).toEqual({ ok: true, serverId: "sub_srv" });

    // cancelSessionCalls aborts in-flight call
    const inflight = manager.callTool({
      sessionId: "s-roles",
      toolName: slowTool.fullName,
      role: "main",
      args: {},
    });
    manager.cancelSessionCalls("s-roles");
    await expect(inflight).rejects.toMatchObject({ code: "TOOL_ABORTED" });
    expect(abortObserved).toBe(true);

    // closeForPlugin closes all clients for that plugin
    manager.closeForPlugin("acme.sec");
    expect(manager.getSessionTools("s-roles")).toBeUndefined();
    expect(closeCount).toBe(4); // broken closed on connect failure + 3 live clients closed
  });

  it("integrates with ExpertInstanceManager & prepareExpertForTurnLaunch across warm Agent <-> PTC switch", async () => {
    const dir = makeTempDir("pi-expert-mcp-e2e-");
    let connectCount = 0;
    let closeCount = 0;
    const mcp = createExpertMcpManager({
      createClient: (opts): ExpertMcpClient => ({
        connect: async () => {
          connectCount += 1;
          return [{ name: "lookup", description: `Lookup via ${opts.server.id}` }];
        },
        callTool: async (name, args) => ({ name, args }),
        close: () => {
          closeCount += 1;
        },
      }),
    });

    const plugin: LoadedPlugin = {
      manifest: {
        id: "acme.mcp",
        name: "Acme MCP Expert",
        version: "1.0.0",
        main: "index.mjs",
        schemaVersion: 1,
        net: { domains: ["127.0.0.1"] },
        contributes: {
          experts: [
            {
              id: "db-expert",
              label: "DB Expert",
              latest: "1.0.0",
              versions: {
                "1.0.0": {
                  prompt: "Inspect DB",
                  privateMcpServers: [
                    { id: "pg_local", transport: "http", url: "http://127.0.0.1:54321/mcp" },
                    { id: "audit_cli", transport: "stdio", command: "node", args: ["-v"] },
                  ],
                  subagents: {
                    local: [
                      { name: "auditor", description: "Audit", prompt: "Audit", mcp: ["audit_cli"] },
                    ],
                  },
                  roles: {
                    main: { mcp: ["pg_local"] },
                  },
                },
              },
            },
          ],
        },
      } as any,
      runtimeId: "rt-mcp",
      path: dir,
      development: false,
      permissions: new Set(["agent.expert"]),
      fsPolicy: {} as any,
      legacyFs: [],
      deletes: [],
      dropGrants: new Map(),
      ready: true,
      disposing: false,
    } as unknown as LoadedPlugin;

    const registry = createExpertRegistry({
      plugins: { listLoaded: () => [plugin], getLoaded: () => plugin },
      pluginActiveInProject: () => true,
    });
    const instances = createExpertInstanceManager({
      callPluginExpert: async () => ({ ok: true }),
      mcp,
      getPluginSettings: async () => ({}),
    });
    const host = { call: async () => ({ updated: true }) } as any;

    const agentPayload = await prepareExpertForTurnLaunch({
      sessionId: "s-mcp-warm",
      binding: { pluginId: "acme.mcp", expertId: "db-expert", boundVersion: "1.0.0" },
      baseMode: "agent",
      projectPath: dir,
      workspacePath: dir,
      host,
      registry,
      instances,
      mcp,
    });
    expect(connectCount).toBe(2);
    expect(agentPayload.mainPrivateMcpTools).toHaveLength(1);
    expect(agentPayload.mainPrivateMcpTools![0].serverId).toBe("pg_local");
    expect(agentPayload.mainPrivateMcpTools![0].ptcBinding).toBeUndefined();
    expect(agentPayload.roleGrants.auditor.mcpTools).toHaveLength(1);
    expect(agentPayload.roleGrants.auditor.mcpTools![0].serverId).toBe("audit_cli");

    // Warm switch to PTC keeps MCP servers connected (connectCount unchanged!) and exposes ptcBinding
    const ptcPayload = await prepareExpertForTurnLaunch({
      sessionId: "s-mcp-warm",
      binding: { pluginId: "acme.mcp", expertId: "db-expert", boundVersion: "1.0.0" },
      baseMode: "ptc",
      projectPath: dir,
      workspacePath: dir,
      host,
      registry,
      instances,
      mcp,
    });
    expect(connectCount).toBe(2);
    expect(closeCount).toBe(0);
    expect(ptcPayload.generation).toBe(agentPayload.generation);
    expect(ptcPayload.mainPrivateMcpTools![0].ptcBinding).toContain(ptcPayload.generation);
    expect(ptcPayload.roleGrants.auditor.mcpTools![0].ptcBinding).toContain(ptcPayload.generation);

    // Deactivating closes the MCP servers cleanly
    await instances.deactivateSession("s-mcp-warm");
    expect(closeCount).toBe(2);
    expect(mcp.getSessionTools("s-mcp-warm")).toBeUndefined();
  });

  it("caps privateMcpServers at 8 and routes expert_* / expert_mcp_* through host.ts plugins.execute", async () => {
    const dir = makeTempDir("pi-expert-host-route-");
    const audited: Array<Record<string, unknown>> = [];
    const connectedIds: string[] = [];
    const mcp = createExpertMcpManager({
      audit: (e) => audited.push(e),
      createClient: (opts): ExpertMcpClient => ({
        connect: async () => {
          connectedIds.push(opts.server.id);
          return [{ name: "query", description: "Query tool" }];
        },
        callTool: async (name, args) => ({ via: opts.server.id, name, args }),
        close: () => {},
      }),
    });

    // 10 declared servers -> capped at 8 + audited LIMIT_EXCEEDED
    const tenServers = Array.from({ length: 10 }, (_, i) => ({
      id: `srv_${i}`,
      transport: "stdio" as const,
      command: "node",
      args: ["-v"],
    }));
    const snap = await mcp.connectForInstance({
      sessionId: "s-cap",
      pluginId: "acme.cap",
      expertId: "cap-expert",
      version: "1.0.0",
      generation: "gen-cap",
      rootPath: dir,
      servers: tenServers,
      roles: {},
      netGrant: { domains: [], anyHost: false },
      settings: {},
    });
    expect(connectedIds).toHaveLength(8);
    expect(snap.mainTools).toHaveLength(8);
    expect(audited.some((e) => e.api === "expert.mcp.skipped" && e.errorCode === "LIMIT_EXCEEDED")).toBe(true);
    mcp.closeForSession("s-cap");

    // Test host.ts plugins.execute routing for expert_* and expert_mcp_*
    const { createHostRuntime } = await import("../runtime/host");
    const plugin: LoadedPlugin = {
      manifest: {
        id: "acme.route",
        name: "Acme Route",
        version: "1.0.0",
        main: "index.mjs",
        schemaVersion: 1,
        contributes: {
          experts: [
            {
              id: "router",
              label: "Router",
              latest: "1.0.0",
              versions: {
                "1.0.0": {
                  entry: "expert.mjs",
                  privateTools: [
                    { name: "inspect_state", description: "Inspect", planSafeActions: ["read"] },
                  ],
                  privateMcpServers: [
                    { id: "local_cli", transport: "stdio", command: "node", args: ["-v"] },
                  ],
                  subagents: {
                    local: [{ name: "reviewer", description: "Review", prompt: "Review", tools: ["inspect_state"] }],
                  },
                  roles: {
                    main: { tools: ["inspect_state"], mcp: ["local_cli"] },
                  },
                },
              },
            },
          ],
        },
      } as any,
      runtimeId: "rt-route",
      path: dir,
      development: false,
      permissions: new Set(["agent.expert"]),
      fsPolicy: {} as any,
      legacyFs: [],
      deletes: [],
      dropGrants: new Map(),
      ready: true,
      disposing: false,
    } as unknown as LoadedPlugin;

    const registry = createExpertRegistry({
      plugins: { listLoaded: () => [plugin], getLoaded: () => plugin },
      pluginActiveInProject: () => true,
    });
    const instances = createExpertInstanceManager({
      callPluginExpert: async (_pid, method, payload) => {
        if (method === "expert.executeTool") return { executed: payload.toolName, args: payload.args };
        return { ok: true };
      },
      mcp,
      getPluginSettings: async () => ({}),
    });
    const resolved = await registry.resolveSessionExpert({
      pluginId: "acme.route",
      expertId: "router",
      boundVersion: "1.0.0",
    });
    if (!resolved.ok) throw new Error("expected ok");
    const inst = await instances.activateForSession("s-route", resolved.resolved, (g) =>
      registry.assembleExpertResources(resolved.resolved, g, true),
    );
    const privTool = inst.resources.privateTools[0];
    const mcpTool = mcp.getSessionTools("s-route")!.mainTools[0];

    let notifHandler: ((method: string, params: unknown) => void) | undefined;
    const resolutions: Array<Record<string, unknown>> = [];
    const fakeHost = {
      onNotification: (fn: (method: string, params: unknown) => void) => {
        notifHandler = fn;
      },
      onExit: () => {},
      call: async (method: string, payload: Record<string, unknown>) => {
        if (method === "plugins.resolveExecution") resolutions.push(payload);
        return { ok: true };
      },
    } as any;

    let activeProjectScope = true;
    const runtimeState = { host: fakeHost, sidecar: {} } as any;
    const { recordActiveBackgroundSubagents, clearActiveBackgroundSubagents } = await import(
      "../runtime/background-subagent-registry"
    );
    const { wireHost } = createHostRuntime({
      runtimeState,
      dataDir: dir,
      logger: { app: () => {}, child: () => {}, flushChild: () => {} } as any,
      persistenceOutbox: { flush: async () => {} } as any,
      activeToolCalls: new Map(),
      activeToolCallKey: (s, t) => `${s}:${t}`,
      sessionProjects: new Map([["s-route", dir]]),
      plugins: { getTools: () => [], drainToasts: () => [] } as any,
      userMcp: { callTool: async () => null } as any,
      expertServices: { instances, mcp } as any,
      pluginActiveInProject: () => activeProjectScope,
      sendToRenderer: () => {},
      settleModeReturn: async () => false,
      emitAgentEvent: () => {},
      togglePluginLauncher: async () => {},
      finishTurn: async () => {},
      finishApprovedExecution: async () => {},
      isTurnDispatchable: (_s, tid) => tid === "turn-live",
      activeTurns: new Map([["s-route", "turn-live"]]),
      approvedExecutionIdsBySession: new Map(),
      claimedExecutionSessions: new Map(),
      importLegacyScheduled: async () => {},
      superviseRestart: async () => {},
      isQuitting: () => false,
      ensureSystemProxyRelay: async () => "http://127.0.0.1:0",
    });
    wireHost(fakeHost);

    const dispatch = async (params: Record<string, unknown>) => {
      const before = resolutions.length;
      notifHandler!("plugins.execute", params);
      while (resolutions.length === before) {
        await new Promise((r) => setTimeout(r, 2));
      }
      return resolutions.at(-1)!;
    };

    // 1. expert_mcp_* in PTC with valid ptcBinding succeeds
    const r1 = await dispatch({
      executionId: "e1",
      sessionId: "s-route",
      turnId: "turn-live",
      toolName: mcpTool.fullName,
      expertRole: "main",
      mode: "ptc",
      ptcBinding: mcpTool.ptcBinding,
      args: { sql: "select 1" },
    });
    expect(r1).toMatchObject({ executionId: "e1", ok: true, content: { via: "local_cli", name: "query" } });

    // 2. expert_mcp_* in Plan mode -> PLUGIN_DISABLED_IN_PLAN
    const r2 = await dispatch({
      executionId: "e2",
      sessionId: "s-route",
      turnId: "turn-live",
      toolName: mcpTool.fullName,
      expertRole: "main",
      mode: "plan",
      args: {},
    });
    expect(r2).toMatchObject({ executionId: "e2", ok: false, errorCode: "PLUGIN_DISABLED_IN_PLAN" });

    // 3. expert_* in Plan mode honors planSafeActions (read allowed, write denied)
    const r3 = await dispatch({
      executionId: "e3",
      sessionId: "s-route",
      turnId: "turn-live",
      toolName: privTool.fullName,
      expertRole: "main",
      mode: "plan",
      args: { action: "read" },
    });
    expect(r3).toMatchObject({ executionId: "e3", ok: true });

    const r4 = await dispatch({
      executionId: "e4",
      sessionId: "s-route",
      turnId: "turn-live",
      toolName: privTool.fullName,
      expertRole: "main",
      mode: "plan",
      args: { action: "write" },
    });
    expect(r4).toMatchObject({ executionId: "e4", ok: false, errorCode: "PLUGIN_DISABLED_IN_PLAN" });

    // 3b. A delegated background subagent keeps running after its parent turn
    // ends ONLY while the trusted live sidecar tracks a running delegation for
    // that origin turn; a spoofed backgroundSubagent flag on an ended/cancelled
    // turn is still rejected with TOOL_TURN_CANCELLED.
    const r4Stale = await dispatch({
      executionId: "e4-stale",
      sessionId: "s-route",
      turnId: "turn-ended",
      toolName: privTool.fullName,
      expertRole: "main",
      mode: "agent",
      args: {},
    });
    expect(r4Stale).toMatchObject({ executionId: "e4-stale", ok: false, errorCode: "TOOL_TURN_CANCELLED" });

    const r4Spoofed = await dispatch({
      executionId: "e4-spoofed",
      sessionId: "s-route",
      turnId: "turn-ended",
      toolName: privTool.fullName,
      expertRole: "main",
      mode: "agent",
      backgroundSubagent: true,
      args: {},
    });
    expect(r4Spoofed).toMatchObject({ executionId: "e4-spoofed", ok: false, errorCode: "TOOL_TURN_CANCELLED" });

    recordActiveBackgroundSubagents(runtimeState, {
      sessionId: "s-route",
      subagents: [{ delegationId: "del-1", agentName: "reviewer", status: "running", taskTurnId: "turn-ended" }],
    });
    const wrongRole = await dispatch({
      executionId: "wrong-role",
      backgroundDelegationId: "del-1",
      backgroundSubagent: true,
      sessionId: "s-route",
      turnId: "turn-ended",
      toolName: privTool.fullName,
      expertRole: "main",
      mode: "agent",
      args: {},
    });
    expect(wrongRole).toMatchObject({ ok: false, errorCode: "TOOL_TURN_CANCELLED" });
    const r4Subagent = await dispatch({
      executionId: "e4-subagent",
      backgroundDelegationId: "del-1",
      sessionId: "s-route",
      turnId: "turn-ended",
      toolName: privTool.fullName,
      expertRole: "reviewer",
      mode: "agent",
      backgroundSubagent: true,
      args: {},
    });
    expect(r4Subagent).toMatchObject({ executionId: "e4-subagent", ok: true });

    // Once the delegation settles (or the sidecar clears/restarts), the ended
    // turn can no longer dispatch even with backgroundSubagent: true.
    recordActiveBackgroundSubagents(runtimeState, {
      sessionId: "s-route",
      subagents: [{ delegationId: "del-1", status: "completed", taskTurnId: "turn-ended" }],
    });
    const r4Settled = await dispatch({
      executionId: "e4-settled",
      backgroundDelegationId: "del-1",
      sessionId: "s-route",
      turnId: "turn-ended",
      toolName: privTool.fullName,
      expertRole: "reviewer",
      mode: "agent",
      backgroundSubagent: true,
      args: {},
    });
    expect(r4Settled).toMatchObject({ executionId: "e4-settled", ok: false, errorCode: "TOOL_TURN_CANCELLED" });
    clearActiveBackgroundSubagents(runtimeState);

    // 4. Plugin inactive in project -> TOOL_NOT_FOUND
    activeProjectScope = false;
    const r5 = await dispatch({
      executionId: "e5",
      sessionId: "s-route",
      turnId: "turn-live",
      toolName: privTool.fullName,
      expertRole: "main",
      mode: "agent",
      args: {},
    });
    expect(r5).toMatchObject({ executionId: "e5", ok: false, errorCode: "TOOL_NOT_FOUND" });

    // 5. Goal mode blocks expert_mcp_*
    activeProjectScope = true;
    const r6 = await dispatch({
      executionId: "e6",
      sessionId: "s-route",
      turnId: "turn-live",
      toolName: mcpTool.fullName,
      expertRole: "main",
      mode: "goal",
      args: {},
    });
    expect(r6).toMatchObject({ executionId: "e6", ok: false, errorCode: "PLUGIN_DISABLED_IN_PLAN" });

    await instances.disposeAll();
  });

  it("blocks IPv4-mapped metadata under anyHost, rejects dangerous env keys, and closes in-flight connecting clients on dispose()", async () => {
    const dir = makeTempDir("pi-expert-mcp-hardening-");
    let closedInFlight = false;
    let resolveConnect: (() => void) | undefined;
    const audited: Array<Record<string, unknown>> = [];

    const manager = createExpertMcpManager({
      audit: (e) => audited.push(e),
      createClient: (): ExpertMcpClient => ({
        connect: () =>
          new Promise((resolve) => {
            resolveConnect = () => resolve([{ name: "late_tool" }]);
          }),
        callTool: async () => ({}),
        close: () => {
          closedInFlight = true;
        },
      }),
    });

    // Reject [::ffff:169.254.169.254] under net.anyHost and dangerous env key LD_PRELOAD / NODE_OPTIONS
    const rejectedSnap = await manager.connectForInstance({
      sessionId: "s-hard",
      pluginId: "acme.hard",
      expertId: "exp",
      version: "1.0.0",
      generation: "g-1",
      rootPath: dir,
      servers: [
        { id: "v4_mapped_meta", transport: "http", url: "http://[::ffff:169.254.169.254]/latest/meta-data" },
        { id: "bad_preload", transport: "stdio", command: "node", env: { LD_PRELOAD: "/tmp/evil.so" } },
        { id: "bad_node_opts", transport: "stdio", command: "node", env: { NODE_OPTIONS: "--require x" } },
      ],
      netGrant: { domains: [], anyHost: true },
      settings: {},
    });
    expect(rejectedSnap.allTools).toEqual([]);
    expect(audited.filter((e) => e.api === "expert.mcp.skipped").map((e) => e.serverId)).toEqual([
      "v4_mapped_meta",
      "bad_preload",
      "bad_node_opts",
    ]);

    // dispose() synchronously closes an in-flight connecting client
    const connectingPromise = manager.connectForInstance({
      sessionId: "s-inflight",
      pluginId: "acme.hard",
      expertId: "exp",
      version: "1.0.0",
      generation: "g-2",
      rootPath: dir,
      servers: [{ id: "slow_srv", transport: "stdio", command: "node", args: ["-v"] }],
      netGrant: { domains: [], anyHost: false },
      settings: {},
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(closedInFlight).toBe(false);
    manager.dispose();
    expect(closedInFlight).toBe(true);
    resolveConnect?.();
    const afterDispose = await connectingPromise;
    expect(afterDispose.allTools).toEqual([]);
    expect(manager.getSessionTools("s-inflight")).toBeUndefined();
  });
});
