/**
 * Desktop as a RACP Host for the user's own devices (ADR racp-unified-control).
 * The LAN and Public WebUI listeners authenticate a device and hand its socket
 * over; one server then serves both.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";

import type { AgentHost } from "@pi-desktop/agent-host";
import {
  DeviceTokenAuthenticator, MemoryCredentialStore, RacpServer, createRacpSocketAcceptor, type RacpDeviceAccess,
} from "@pi-desktop/racp";
import { IPC, type RacpRole } from "@pi-desktop/shared";
import { createChangeFeed } from "./change-feed";
import { createDesktopOperations, type RacpHostLink } from "./operations";

export type RacpDevice = { id: string; label: string; roles: readonly RacpRole[] };

export type DesktopRacpHostDeps = {
  dataDir: string;
  version: string;
  getAgentHost(): AgentHost | null;
  getHost(): RacpHostLink | null;
  invoke(channel: string, args: readonly unknown[]): Promise<unknown>;
  devices: RacpDeviceAccess;
  revokeDevice(deviceId: string): Promise<boolean>;
  sendToRenderer(channel: string, payload: unknown): void;
  log(level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>): void;
  browseRoot?: string;
};

function loadHostId(dataDir: string): string {
  const path = join(dataDir, "racp-host.json");
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as { hostId?: unknown };
    if (typeof saved.hostId === "string" && /^host_[0-9a-f-]{36}$/.test(saved.hostId)) return saved.hostId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  const hostId = `host_${randomUUID()}`;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(`${path}.tmp`, JSON.stringify({ version: 1, hostId }), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  return hostId;
}

export function createDesktopRacpHost(deps: DesktopRacpHostDeps) {
  const operations = createDesktopOperations(deps);
  const feed = createChangeFeed({
    getAgentHost: deps.getAgentHost,
    listSessions: () => operations.sessions.list(),
    warn: (message, error) => deps.log("warn", message, { error: String(error) }),
  });
  /** Sessions with a remote turn: Desktop holds no optimistic row for it, so its end re-reads the transcript. */
  const remoteTurns = new Set<string>();
  let current: { agentHost: AgentHost; server: RacpServer; acceptor: ReturnType<typeof createRacpSocketAcceptor> } | null = null;
  let disposed = false;

  function runtime() {
    const agentHost = deps.getAgentHost();
    if (!agentHost || disposed) return null;
    if (current?.agentHost === agentHost) return current;
    current?.server.close();
    const server = new RacpServer({
      agentHost,
      operations,
      // Devices are authenticated by the listener; nothing pairs over RACP here yet.
      authenticator: new DeviceTokenAuthenticator(new MemoryCredentialStore()),
      hostId: loadHostId(deps.dataDir),
      kind: "desktop",
      serverName: "PI-Desktop",
      serverVersion: deps.version,
      policy: agentHost.policy,
      log: deps.log,
      onMutation: ({ operation, sessionId }) => {
        if (operation === "turn/start" && sessionId) remoteTurns.add(sessionId);
        const approval = operation === "approval/respond" || operation === "input/respond";
        deps.sendToRenderer(IPC.event.sessionsChanged, {
          reason: approval ? "lan.webui.approval" : "lan.webui", ...(sessionId ? { sessionId } : {}),
        });
      },
    });
    current = { agentHost, server, acceptor: createRacpSocketAcceptor({ server, log: deps.log }) };
    void feed.start();
    return current;
  }

  return {
    /** Serve one upgraded socket of a device the listener has authenticated. */
    accept(request: IncomingMessage, socket: Duplex, head: Buffer, device: RacpDevice): boolean {
      const live = runtime();
      if (!live) return false;
      live.acceptor.accept(request, socket, head, {
        kind: "device",
        principal: { subject: device.id, roles: [...device.roles], pairedDevice: true },
        device: { deviceId: device.id, label: device.label, roles: [...device.roles], tokenHash: "", createdAt: "" },
      });
      return true;
    },
    /** Close a device's connections. Revoking also cancels its queued turns and bars it for good. */
    async closeDevice(deviceId: string, options: { revoked: boolean }): Promise<void> {
      await current?.server.closeDevice(deviceId, options);
    },
    observeEvent(channel: string, payload: unknown): void {
      if (!current) return;
      feed.observeEvent(channel);
      if (channel !== IPC.event.agentMessage) return;
      const { sessionId, event } = (payload ?? {}) as { sessionId?: string; event?: { type?: string } };
      if (!sessionId || (event?.type !== "agent_end" && event?.type !== "error") || !remoteTurns.has(sessionId)) return;
      if (current.agentHost.queuedTurns(sessionId).length === 0) remoteTurns.delete(sessionId);
      setImmediate(() => deps.sendToRenderer(IPC.event.sessionsChanged, { reason: "lan.webui", sessionId }));
    },
    observeInvoke(channel: string): void {
      if (current) feed.observeInvoke(channel);
    },
    dispose(): void {
      disposed = true;
      feed.dispose();
      current?.server.close();
      current = null;
    },
  };
}
export type DesktopRacpHost = ReturnType<typeof createDesktopRacpHost>;
