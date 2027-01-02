import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { RacpError } from "@pi-desktop/agent-host";
import type { RacpDeviceAccess, RacpHostOperations } from "@pi-desktop/racp";
import {
  IPC,
  RACP_WS_PATH,
  type LanAdminAction,
  type LanAdminView,
  type LanInterface,
} from "@pi-desktop/shared";
import { onLanAgentEvent } from "./agent-tap";
import { getLanOrganization } from "./organization";
import { LanError, createLanWorkspace, lanSubject, type LanWorkspaceDeps } from "@pi-desktop/host-runtime";
import { createPublicWebUi } from "./public-service";
import { createLanServer, type LanAsset, type LanServer, type RacpEdge } from "./server";
import { createLanStateStore, type LanBinding, type LanSavedState } from "./state";
import type { AppCredentials } from "../racp-host";

const DEFAULT_PORT = 37180;

function actionError(error: unknown): string {
  if (error instanceof LanError) return error.code;
  return (error as NodeJS.ErrnoException)?.code === "EADDRINUSE" ? "PORT_IN_USE" : "FAILED";
}

/** Bindable LAN address candidates: IPv4 private and RFC 6598 CGNAT ranges only. */
function isBindableAddress(entry: NetworkInterfaceInfo): boolean {
  if (entry.family !== "IPv4") return false;
  const [a, b] = entry.address.split(".").map(Number);
  const isPrivate = a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
  // RFC 6598 shared address space (100.64.0.0/10), used by Tailscale/Netbird/WireGuard tunnels.
  const isShared = a === 100 && b! >= 64 && b! <= 127;
  return isPrivate || isShared;
}

export function listLanInterfaces(source = networkInterfaces()): LanInterface[] {
  const result: LanInterface[] = [];
  for (const [name, entries] of Object.entries(source)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      if (isBindableAddress(entry)) result.push({ address: entry.address, name });
    }
  }
  result.push({ address: "127.0.0.1", name: "loopback" });
  return result;
}

export function createLanWebUiService(deps: {
  workspace: Omit<LanWorkspaceDeps, "organization" | "notifyDesktop" | "log">;
  dataDir: string;
  assets: () => ReadonlyMap<string, LanAsset>;
  sendToRenderer(channel: string, payload: unknown): void;
  log(level: "info" | "warn", message: string, data?: unknown): void;
  now?: () => number;
  /** Builds the RACP Host that serves both listeners, given their device table. */
  createRacpHost?: (access: { devices: RacpDeviceAccess; revokeDevice(deviceId: string): Promise<boolean>; apps: AppCredentials } & Pick<RacpHostOperations, "catalog" | "admitTurn"> & { projectPath(projectId: string): Promise<string> }) => RacpEdge & { dispose(): void };
}) {
  const organization = getLanOrganization(deps.dataDir);
  organization.setNotifier((event) => deps.sendToRenderer(IPC.event.lanWebUiCatalogChanged, event));
  const workspace = createLanWorkspace({
    ...deps.workspace,
    log: deps.log,
    organization,
    notifyDesktop: (sessionId) =>
      deps.sendToRenderer(IPC.event.sessionsChanged, { reason: "lan.webui", ...(sessionId ? { sessionId } : {}) }),
  });
  const offAgent = onLanAgentEvent((event) => workspace.ingest(event));
  let server: LanServer | null = null;
  const store = createLanStateStore(deps.dataDir);
  let saved: LanSavedState = { enabled: false, binding: null, devices: [] };
  let restoreError: string | null = null;
  let disposal: Promise<void> | null = null;
  const notifyAdmin = () => deps.sendToRenderer(IPC.event.lanWebUiChanged, null);
  const listeners = () => [server, publicAccess.server()].filter((entry) => entry !== null);
  const listenerOf = (deviceId: string) => {
    const owner = listeners().find((entry) => entry.devices().some(({ id }) => lanSubject(id) === deviceId));
    if (!owner) throw new RacpError("NOT_FOUND", "the device is not paired");
    return owner;
  };
  const localId = (deviceId: string) => deviceId.slice(lanSubject("").length);
  const racp = deps.createRacpHost?.({
    catalog: workspace.catalog,
    admitTurn: workspace.admitTurn,
    projectPath: workspace.projectPath,
    devices: {
      list: async () => listeners().flatMap((entry) => entry.devices()).map(({ id, label, kind, roles, lastActiveAt }) =>
        ({ id: lanSubject(id), label, kind, roles, lastSeenAt: new Date(lastActiveAt).toISOString() })),
      setRoles: async (deviceId, roles) => listenerOf(deviceId).setRoles(localId(deviceId), roles),
    },
    revokeDevice: async (deviceId) => listeners().some((entry) => entry.revoke(localId(deviceId))),
    // Either listener (LAN or Public) may hold paired Noise apps and pending app pairings.
    apps: {
      authenticate: (token) => {
        for (const entry of listeners()) {
          const match = entry.authenticateApp(token);
          if (match) return match;
        }
        return null;
      },
      pair: async (tokenHash, label, roles) => {
        for (const entry of listeners()) {
          if (entry.hasAppPairing(tokenHash)) return entry.pairApp(tokenHash, label, roles);
        }
        throw new RacpError("PAIRING_FAILED", "the pairing code was already used or has expired");
      },
    },
  });
  const resetAllApps = () => {
    for (const entry of listeners()) entry.resetApps(false);
    racp?.rotateAppKey();
  };
  const publicAccess: ReturnType<typeof createPublicWebUi> = createPublicWebUi({
    racp,
    dataDir: deps.dataDir, assets: deps.assets, onChange: notifyAdmin,
    disposing: () => disposal !== null,
    warn: (code) => deps.log("warn", "public webui action failed", { code }),
    now: deps.now,
    lanEndpoint: () => {
      const origin = server?.origin();
      if (!origin) return null;
      try {
        const parsed = new URL(origin);
        return parsed.hostname === "127.0.0.1" ? null : `ws://${parsed.host}${RACP_WS_PATH}`;
      } catch {
        return null;
      }
    },
    onResetAppKey: resetAllApps,
  });

  function save(state: LanSavedState) {
    try {
      store.write(state);
    } catch {
      deps.log("warn", "lan webui could not save local state");
      throw new LanError(500, "SAVE_FAILED");
    }
    saved = state;
  }

  async function open(binding: LanBinding, remember: boolean) {
    if (server) throw new LanError(409, "ALREADY_RUNNING");
    if (!listLanInterfaces().some(({ address }) => address === binding.address)) {
      throw new LanError(400, "INVALID_ADDRESS");
    }
    const sameBinding = saved.binding?.address === binding.address && saved.binding.port === binding.port;
    // A cookie belongs to one address; an app knows this Host by its key.
    const devices = saved.enabled ? saved.devices.filter(({ kind }) => sameBinding || kind === "app") : [];
    const next = createLanServer({
      assets: deps.assets(), onChange: notifyAdmin, racp, now: deps.now,
      pairings: { devices, save: (devices) => save({ ...saved, devices }) },
    });
    try {
      const bound = await next.start(binding.address, binding.port);
      if (disposal) throw new LanError(409, "NOT_RUNNING");
      if (remember) save({ enabled: true, binding: bound, devices });
      server = next;
      restoreError = null;
      deps.log("info", "lan webui started", { port: bound.port });
      notifyAdmin();
    } catch (error) {
      await next.stop();
      throw error;
    }
  }

  async function close() {
    const current = server;
    server = null;
    await current?.stop();
  }

  async function restore() {
    try {
      saved = store.read();
      if (saved.enabled && saved.binding) await open(saved.binding, false);
    } catch (error) {
      restoreError = actionError(error);
      deps.log("warn", "lan webui restore failed", { code: restoreError });
    }
  }

  // State reads and start/stop actions wait for restore and for each other.
  let pending = restore().then(() => publicAccess.restore());
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = pending.then(work);
    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  function view(error = restoreError): LanAdminView {
    return {
      publicAccess: publicAccess.view(),
      enabled: saved.enabled,
      running: server !== null,
      origin: server?.origin() ?? null,
      address: saved.binding?.address ?? null,
      port: saved.binding?.port ?? null,
      code: server?.code() ?? null,
      appPairing: server?.appPairing() ?? null,
      devices: server?.devices() ?? [],
      interfaces: listLanInterfaces(),
      error,
    };
  }

  async function admin(action: LanAdminAction): Promise<LanAdminView> {
    try {
      if (disposal) throw new LanError(409, "NOT_RUNNING");
      switch (action?.kind) {
        case "public":
          await publicAccess.admin(action);
          break;
        case "state":
          break;
        case "start": {
          const port = Number.isInteger(action.port) && action.port > 0 && action.port < 65_536 ? action.port : DEFAULT_PORT;
          await open({ address: action.address, port }, true);
          break;
        }
        case "stop":
          try {
            if (saved.enabled) save({ ...saved, enabled: false, devices: [] });
            restoreError = null;
          } catch (error) {
            restoreError = actionError(error);
            throw error;
          } finally {
            // Always stop serving, even when the setting could not be saved.
            await close();
            deps.log("info", "lan webui stopped");
            notifyAdmin();
          }
          break;
        case "issueCode":
          if (!server) throw new LanError(409, "NOT_RUNNING");
          server.issueCode();
          break;
        case "issueAppPairing":
          if (!server) throw new LanError(409, "NOT_RUNNING");
          server.issueAppPairing();
          break;
        case "resetAppKey":
          if (!server) throw new LanError(409, "NOT_RUNNING");
          resetAllApps();
          break;
        case "revoke":
          server?.revoke(String(action.id));
          break;
        case "setRoles":
          if (!server) throw new LanError(409, "NOT_RUNNING");
          server.setRoles(String(action.id), action.roles);
          break;
        case "ack":
          if (Number.isInteger(action.seq)) organization.ack(action.seq);
          break;
        default:
          throw new LanError(400, "INVALID_ARGUMENT");
      }
    } catch (error) {
      const code = actionError(error);
      if (!(error instanceof LanError)) deps.log("warn", "lan webui action failed", { kind: action?.kind, code });
      return view(code);
    }
    return view();
  }

  return {
    admin: (action: LanAdminAction) => enqueue(() => admin(action)),
    dispose(): Promise<void> {
      if (disposal) return disposal;
      offAgent();
      disposal = enqueue(async () => {
        try {
          await Promise.all([close(), publicAccess.close()]);
        } finally {
          racp?.dispose();
          workspace.dispose();
        }
      });
      return disposal;
    },
  };
}

export type LanWebUiService = ReturnType<typeof createLanWebUiService>;
