import { PUBLIC_WEBUI_DEFAULT_PORT, normalizePublicUrl, publicRacpEndpoint, type PublicWebUiAction, type PublicWebUiView } from "@pi-desktop/shared";
import { LanError } from "@pi-desktop/host-runtime";
import { makeVerifier } from "./public-auth";
import { createLanServer, type LanAsset, type LanServer, type RacpEdge } from "./server";
import { createPublicStateStore, type PublicWebUiConfig } from "./state";

export function createPublicWebUi(deps: {
  dataDir: string;
  assets: () => ReadonlyMap<string, LanAsset>;
  onChange: () => void;
  disposing: () => boolean;
  warn: (code: string) => void;
  now?: () => number;
  racp?: RacpEdge;
  lanEndpoint?: () => string | null;
  onResetAppKey?: () => void;
}) {
  const store = createPublicStateStore(deps.dataDir);
  let config: PublicWebUiConfig | null = null;
  let server: LanServer | null = null;
  let error: string | null = null;

  function failure(cause: unknown) {
    error = cause instanceof LanError ? cause.code : (cause as NodeJS.ErrnoException)?.code === "EADDRINUSE" ? "PORT_IN_USE" : "FAILED";
    if (!(cause instanceof LanError)) deps.warn(error);
  }

  function save(next: PublicWebUiConfig | null) {
    try {
      store.write(next);
      config = next;
    } catch {
      deps.warn("SAVE_FAILED");
      throw new LanError(500, "SAVE_FAILED");
    }
  }

  async function open(settings: PublicWebUiConfig, remember: boolean) {
    if (server || deps.disposing()) throw new LanError(409, "NOT_RUNNING");
    const next = createLanServer({
      assets: deps.assets(), onChange: deps.onChange, publicVerifier: settings, now: deps.now, racp: deps.racp,
      pairings: {
        devices: settings.devices ?? [],
        save: (devices) => {
          if (!config) return;
          const apps = devices.filter(({ kind }) => kind === "app");
          save({ ...config, ...(apps.length ? { devices: apps } : { devices: undefined }) });
        },
      },
    });
    try {
      await next.start("127.0.0.1", settings.port);
      if (deps.disposing()) throw new LanError(409, "NOT_RUNNING");
      if (remember) save(settings);
      server = next;
    } catch (cause) {
      await next.stop();
      throw cause;
    }
  }

  async function close() {
    const current = server;
    server = null;
    await current?.stop();
  }

  async function apply(action: PublicWebUiAction) {
    switch (action.action) {
      case "start": {
        if (config) throw new LanError(409, "ALREADY_RUNNING");
        if (!Number.isInteger(action.port) || action.port < 1024 || action.port > 65535) throw new LanError(400, "INVALID_PORT");
        return open({ port: action.port, ...await makeVerifier(action.password) }, true);
      }
      case "retry":
        if (!config || server) throw new LanError(409, "NOT_RUNNING");
        return open(config, false);
      case "stop":
        try {
          save(null);
        } finally {
          await close();
        }
        return;
      case "password": {
        if (!config || !server) throw new LanError(409, "NOT_RUNNING");
        const next = { ...config, ...await makeVerifier(action.password) };
        if (deps.disposing()) throw new LanError(409, "NOT_RUNNING");
        save(next);
        server.changePassword(next);
        return;
      }
      case "issueAppPairing": {
        if (!config || !server) throw new LanError(409, "NOT_RUNNING");
        const publicUrl = normalizePublicUrl(action.publicUrl);
        if (!publicUrl) throw new LanError(400, "INVALID_PUBLIC_URL");
        save({ ...config, publicUrl });
        const primary = publicRacpEndpoint(publicUrl);
        const lan = deps.lanEndpoint?.();
        const endpoints = lan && lan !== primary ? [primary, lan] : [primary];
        server.issueAppPairing(endpoints);
        return;
      }
      case "resetAppKey":
        if (!server) throw new LanError(409, "NOT_RUNNING");
        if (deps.onResetAppKey) deps.onResetAppKey();
        else server.resetApps();
        return;
      case "revoke":
      case "setRoles":
        if (!server) throw new LanError(409, "NOT_RUNNING");
        if (typeof action.id !== "string") throw new LanError(400, "INVALID_ARGUMENT");
        if (action.action === "revoke") return void server.revoke(action.id);
        return server.setRoles(action.id, action.roles);
      default:
        throw new LanError(400, "INVALID_ARGUMENT");
    }
  }

  return {
    async restore() {
      try {
        config = store.read();
        if (config) await open(config, false);
      } catch (cause) {
        failure(cause);
      }
    },
    async admin(action: PublicWebUiAction) {
      error = null;
      try {
        await apply(action);
      } catch (cause) {
        failure(cause);
      }
      deps.onChange();
    },
    view(): PublicWebUiView {
      return {
        enabled: config !== null, running: server !== null, port: config?.port ?? PUBLIC_WEBUI_DEFAULT_PORT,
        publicUrl: config?.publicUrl ?? null,
        appPairing: server?.appPairing() ?? null,
        devices: server?.devices() ?? [], error,
      };
    },
    server: () => server,
    close,
  };
}
