/**
 * Desktop as a RACP Host for the user's own devices (ADR racp-unified-control).
 * The LAN and Public WebUI listeners authenticate a device and hand its socket
 * over; one server then serves both.
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { RacpError } from "@pi-desktop/agent-host";
import type { AgentHost } from "@pi-desktop/agent-host";
import {
  RacpServer, createNoiseAcceptor, createRacpSocketAcceptor,
  type ConnectionAuth, type DeviceTokenAuthenticator, type RacpCatalogAccess, type RacpDeviceAccess, type RacpHostOperations,
} from "@pi-desktop/racp";
import { base64urlnopad } from "@pi-desktop/racp-client";
import { AttachmentUploads } from "@pi-desktop/host-runtime";
import { IPC, RACP_DEFAULT_LIMITS, type McpOAuthLoginEvent, type OAuthLoginEvent, type PluginInstallProgress, type RacpRole } from "@pi-desktop/shared";
import type { EncryptionPort } from "../remote/remote-host-registry";
import { createAdminOperations } from "./admin";
import type { RemotePluginUi } from "../plugin-remote-ui";
import type { RemoteBrowser } from "./browser";
import type { RemoteLiveVoice } from "./live-voice";
import { createChangeFeed } from "./change-feed";
import { createHostIdentity } from "./identity";
import { createDesktopOperations, wireError, type RacpHostLink } from "./operations";

export type RacpDevice = { id: string; label: string; roles: readonly RacpRole[] };

/** Pairing and tokens of installed apps, kept in the LAN device table. */
export type AppCredentials = Pick<DeviceTokenAuthenticator, "pair"> & {
  authenticate(token: string): RacpDevice | { pairingTokenHash: string } | null;
};

export type DesktopRacpHostDeps = {
  dataDir: string;
  version: string;
  getAgentHost(): AgentHost | null;
  getHost(): RacpHostLink | null;
  invoke(channel: string, args: readonly unknown[]): Promise<unknown>;
  devices: RacpDeviceAccess;
  revokeDevice(deviceId: string): Promise<boolean>;
  apps: AppCredentials;
  catalog?: RacpCatalogAccess;
  admitTurn?: RacpHostOperations["admitTurn"];
  projectPath?(projectId: string): Promise<string>;
  /** Protects the app key; without it only file permissions do. */
  encryption?: EncryptionPort;
  liveVoice?: RemoteLiveVoice;
  browser?: RemoteBrowser;
  pluginUi?: RemotePluginUi;
  shrink?(jpeg: Buffer): Buffer;
  sendToRenderer(channel: string, payload: unknown): void;
  log(level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>): void;
  browseRoot?: string;
};

const deviceAuth = ({ id, label, roles }: RacpDevice): ConnectionAuth => ({
  kind: "device",
  principal: { subject: id, roles: [...roles], pairedDevice: true },
  device: { deviceId: id, label, roles: [...roles], tokenHash: "", createdAt: "" },
});

export function createDesktopRacpHost(deps: DesktopRacpHostDeps) {
  const identity = createHostIdentity(deps.dataDir, deps.encryption);
  const uploads = new AttachmentUploads({ dataDir: deps.dataDir, limits: { maxBytes: RACP_DEFAULT_LIMITS.maxAttachmentBytes } });
  const admin = createAdminOperations({
    browser: deps.browser,
    pluginUi: deps.pluginUi,
    shrink: deps.shrink,
    liveVoice: deps.liveVoice,
    uploads,
    invoke: <T>(channel: string, ...args: unknown[]) => (deps.invoke(channel, args) as Promise<T>).catch(wireError),
    sessionIds: async () => new Set((await operations.sessions.list()).map(({ id }) => id).filter((id) => !/^(remote|native-pi):/.test(id))),
    projectPath: (projectId) => (deps.projectPath
      ? deps.projectPath(projectId).catch(wireError)
      : Promise.reject(new RacpError("CAPABILITY_UNAVAILABLE", "projects are not offered"))),
    // Desktop must re-read its snapshot before its next save.
    changed: () => deps.sendToRenderer(IPC.event.settingsChanged, { refresh: true }),
  });
  const operations: RacpHostOperations = createDesktopOperations({ ...deps, uploads, admin: admin.operations });
  const feed = createChangeFeed({
    getAgentHost: deps.getAgentHost,
    listSessions: () => operations.sessions.list(),
    warn: (message, error) => deps.log("warn", message, { error: String(error) }),
  });
  /** Sessions with a remote turn: Desktop holds no optimistic row for it, so its end re-reads the transcript. */
  const remoteTurns = new Set<string>();
  let current: { agentHost: AgentHost; server: RacpServer; acceptor: ReturnType<typeof createRacpSocketAcceptor> } | null = null;
  let apps: { server: RacpServer; acceptor: ReturnType<typeof createNoiseAcceptor> } | null = null;
  let disposed = false;

  function closeApps(): void {
    apps?.acceptor.close();
    apps = null;
  }

  function appAcceptor(server: RacpServer) {
    if (apps?.server === server) return apps.acceptor;
    closeApps();
    const key = identity.appKey();
    if (!key) return null;
    const acceptor = createNoiseAcceptor({
      server, key, hostId: identity.hostId(), log: deps.log,
      authenticate: async (token) => {
        const found = deps.apps.authenticate(token);
        if (!found) return null;
        if ("id" in found) return deviceAuth(found);
        const tokenHash = found.pairingTokenHash;
        return { kind: "pairing", tokenHash, principal: { subject: `pairing:${tokenHash.slice(0, 12)}`, roles: [] } };
      },
    });
    apps = { server, acceptor };
    return acceptor;
  }

  function runtime() {
    const agentHost = deps.getAgentHost();
    if (!agentHost || disposed) return null;
    if (current?.agentHost === agentHost) return current;
    current?.server.close();
    const server = new RacpServer({
      agentHost,
      operations,
      // Listeners authenticate devices; only an app pairs over RACP.
      authenticator: deps.apps,
      hostId: identity.hostId(),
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
    current = { agentHost, server, acceptor: createRacpSocketAcceptor({ server, log: deps.log, compress: true }) };
    void feed.start();
    return current;
  }

  return {
    /** Serve one upgraded socket of a device the listener has authenticated. */
    accept(request: IncomingMessage, socket: Duplex, head: Buffer, device: RacpDevice): boolean {
      const live = runtime();
      if (!live) return false;
      live.acceptor.accept(request, socket, head, deviceAuth(device));
      return true;
    },
    /** Serve an installed app, which proves itself inside its encrypted channel. */
    acceptApp(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
      const live = runtime();
      let acceptor: ReturnType<typeof appAcceptor> = null;
      try {
        acceptor = live && appAcceptor(live.server);
      } catch (error) {
        deps.log("warn", "racp app key is unreadable", { error: String(error) });
      }
      acceptor?.accept(request, socket, head);
      return acceptor !== null;
    },
    /** What a pairing QR code says about this Host. The first call creates the key. */
    appIdentity(): { hostId: string; hostPublicKey: string } {
      return { hostId: identity.hostId(), hostPublicKey: base64urlnopad.encode(identity.ensureAppKey().publicKey) };
    },
    /** Paired apps no longer trust this Host afterwards; the caller revokes them. */
    rotateAppKey(): void {
      identity.rotateAppKey();
      closeApps();
    },
    /** Close a device's connections. Revoking also cancels its queued turns and bars it for good. */
    async closeDevice(deviceId: string, options: { revoked: boolean }): Promise<void> {
      deps.liveVoice?.callers.drop(deviceId);
      deps.pluginUi?.drop(deviceId);
      await current?.server.closeDevice(deviceId, options);
    },
    observeEvent(channel: string, payload: unknown): void {
      if (!current) return;
      // Kept before the notice goes out, so the device that asks finds it.
      if (channel === IPC.event.providersOauth) admin.observeVendorLogin(payload as OAuthLoginEvent);
      if (channel === IPC.event.mcpOauth) admin.observeMcpLogin(payload as McpOAuthLoginEvent);
      if (channel === IPC.event.pluginInstallProgress) admin.observeInstall(payload as PluginInstallProgress);
      admin.observeSync(channel, payload);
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
      closeApps();
      current?.server.close();
      current = null;
    },
  };
}
export type DesktopRacpHost = ReturnType<typeof createDesktopRacpHost>;
