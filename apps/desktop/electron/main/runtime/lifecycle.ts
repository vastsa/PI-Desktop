import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  APP_NAME,
  APP_VERSION,
  ErrorCodes,
  IPC,
  PROTOCOL_VERSION,
  type ActivationScope,
  type HostStatusEvent,
} from "@pi-desktop/shared";
import { isGlibcUnsupportedError, GLIBC_UNSUPPORTED_STATUS } from "../linux-glibc";
import { resolveHostBinary } from "../host-process";
import {
  DB_SCHEMA_TOO_NEW_STATUS,
  detectRuntimeArch,
  schemaTooNewOf,
} from "../host-boot-diagnostics";
import type { Logger } from "../logger";
import {
  WINDOWS_EXECUTABLE_BLOCKED_STATUS,
  WindowsExecutableBlockedError,
  findCodeIntegrityBlockEvidence,
  isWindowsSpawnBlocked,
  isWindowsExecutableBlockedError,
} from "../windows-app-control";
import type { PluginRuntime } from "../plugin-runtime";
import type { RuntimeState } from "./context";
import { syncPluginDisplayLocale } from "../plugin-display-locale";
import { RuntimeSupervisor } from "@pi-desktop/host-runtime";

type RestartKind = "host" | "sidecar";
export type RuntimeLifecycleDependencies = {
  runtimeState: RuntimeState;
  dataDir: string;
  logger: Logger;
  sendToRenderer: (channel: string, payload: unknown) => void;
  startHost: () => Promise<void>;
  startSidecar: () => Promise<void>;
  drainApprovedPlanExecutions: () => Promise<void>;
  applyNetworkProxyFromAppSettings: (settings: unknown) => Promise<unknown>;
  plugins: PluginRuntime;
  setCurrentWorkspacePath: (path: string | null) => void;
  rememberPluginScopes: (
    list: Array<{ id?: string; scope?: ActivationScope }>,
  ) => void;
  refreshUserMcp: () => Promise<unknown>;
  isQuitting: () => boolean;
  /**
   * App language the plugin rows resolve their labels in. The host holds it,
   * and a fresh host process starts in English, so it is pushed again whenever
   * a host is (re)started.
   */
  getDisplayLocale: () => string;
};

export function createRuntimeLifecycle({
  runtimeState,
  dataDir,
  logger,
  sendToRenderer,
  startHost,
  startSidecar,
  drainApprovedPlanExecutions,
  applyNetworkProxyFromAppSettings,
  plugins,
  setCurrentWorkspacePath,
  rememberPluginScopes,
  refreshUserMcp,
  isQuitting,
  getDisplayLocale,
}: RuntimeLifecycleDependencies): {
  superviseRestart: (kind: RestartKind) => Promise<void>;
  bootHostStatus: (bootError: unknown) => HostStatusEvent;
  runtimeArch: () => ReturnType<typeof detectRuntimeArch>;
  bootBackends: () => Promise<void>;
} {
  let runtimeArchCache: ReturnType<typeof detectRuntimeArch> | null = null;

  /**
   * A `spawn UNKNOWN` failure on Windows is only a candidate policy block.
   * The fatal branch is taken only when Windows' Code Integrity log confirms
   * a block event for the host-core executable; without that evidence the
   * original error is rethrown unchanged so the supervisor keeps its normal
   * retry path (#2744 review).
   */
  const startHostNamed = async (): Promise<void> => {
    // The launch boundary anchors evidence correlation: a Code Integrity event
    // only proves THIS attempt's block when it happened at/after this time.
    const launchStartedAtMs = Date.now();
    try {
      await startHost();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isWindowsSpawnBlocked(process.platform, message)) throw error;
      // Correlate the log with the actual host-core executable path; when it
      // cannot be resolved the query stays uncorrelated and returns false.
      let hostCorePath: string | null = null;
      try {
        hostCorePath = resolveHostBinary();
      } catch {
        hostCorePath = null;
      }
      const evidence = await findCodeIntegrityBlockEvidence({
        executablePath: hostCorePath,
        launchStartedAtMs,
      });
      if (!evidence) {
        logger.app(
          "runtime",
          "warn",
          "host spawn failed without policy evidence; recovery continues",
          { code: ErrorCodes.HOST_UNAVAILABLE, data: message },
        );
        throw error;
      }
      logger.app("runtime", "error", "windows blocked the host-core executable", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: message,
      });
      throw new WindowsExecutableBlockedError();
    }
  };

  /**
   * Fatal boot refusals a restart can never fix (D380): the schema check comes
   * first because its stderr line is the more specific one.
   */
  const fatalStatusFor = (kind: RestartKind, error: unknown): HostStatusEvent | null => {
    const schema = schemaTooNewOf(error);
    if (schema) {
      logger.app("runtime", "error", "local data schema is newer than this build", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: schema,
      });
      return {
        ok: false,
        component: kind,
        fatal: true,
        message: DB_SCHEMA_TOO_NEW_STATUS,
        schema,
      };
    }
    if (isGlibcUnsupportedError(error)) {
      logger.app("runtime", "error", "linux glibc is below the packaged host floor", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: String(error),
      });
      return {
        ok: false,
        component: kind,
        fatal: true,
        message: GLIBC_UNSUPPORTED_STATUS,
      };
    }
    if (isWindowsExecutableBlockedError(error)) {
      logger.app("runtime", "error", "windows blocked the host-core executable", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: String(error),
      });
      return {
        ok: false,
        component: kind,
        fatal: true,
        message: WINDOWS_EXECUTABLE_BLOCKED_STATUS,
      };
    }
    return null;
  };

  // The restart policy itself (backoff, window budget, single flight) is the
  // shared supervisor; everything renderer- or plugin-facing stays here.
  const supervisor = new RuntimeSupervisor({
    start: {
      host: async () => {
        await startHostNamed();
        const sidecar = runtimeState.sidecar;
        const host = runtimeState.host;
        if (sidecar && host) sidecar.setHost(host);
        // A fresh host process starts in English, so the app language and
        // the language-dependent rows it draws have to be restored here:
        // nothing else re-applies settings after a crash.
        await syncPluginDisplayLocale(host, getDisplayLocale());
      },
      sidecar: startSidecar,
    },
    afterRestart: () => drainApprovedPlanExecutions(),
    isUnrecoverable: (error) =>
      Boolean(schemaTooNewOf(error)) ||
      isGlibcUnsupportedError(error) ||
      isWindowsExecutableBlockedError(error),
    isShuttingDown: isQuitting,
    onEvent: (event) => {
      const { kind } = event;
      switch (event.phase) {
        case "fatal": {
          if (event.reason === "unrecoverable") {
            const status = fatalStatusFor(kind, event.error);
            if (status) sendToRenderer(IPC.event.hostStatus, status);
            return;
          }
          logger.app(
            "runtime",
            "error",
            kind + " restart limit reached; giving up",
            { code: ErrorCodes.HOST_UNAVAILABLE },
          );
          sendToRenderer(IPC.event.hostStatus, {
            ok: false,
            component: kind,
            fatal: true,
          });
          return;
        }
        case "restarted": {
          logger.app("runtime", "warn", kind + " restarted after crash");
          sendToRenderer(IPC.event.hostStatus, {
            ok: true,
            component: kind,
            restarted: true,
          });
          // The plugin rows were drawn from the dead process: re-read them so a
          // restart is invisible in the Extensions page and the launcher.
          sendToRenderer(IPC.event.pluginChanged, { reason: "hostRestart" });
          return;
        }
        case "restart_failed":
          logger.app("runtime", "error", kind + " restart failed", {
            data: String(event.error),
          });
          return;
        case "restarting":
          return;
      }
    },
  });

  const superviseRestart = (kind: RestartKind): Promise<void> =>
    supervisor.superviseRestart(kind);

  /**
   * Boot outcome pushed once the renderer has mounted. Known unrecoverable
   * failures travel as status tokens the UI can phrase; anything else is the
   * raw error. The architecture check rides along even on success so an Intel
   * build under Rosetta gets a hint instead of silently running slower.
   */
  const bootHostStatus = (bootError: unknown): HostStatusEvent => {
    const status: HostStatusEvent = { ok: !bootError };
    if (bootError) {
      status.component = "host";
      status.fatal = true;
      const schema = schemaTooNewOf(bootError);
      if (schema) {
        status.message = DB_SCHEMA_TOO_NEW_STATUS;
        status.schema = schema;
      } else if (isGlibcUnsupportedError(bootError)) {
        status.message = GLIBC_UNSUPPORTED_STATUS;
      } else if (isWindowsExecutableBlockedError(bootError)) {
        status.message = WINDOWS_EXECUTABLE_BLOCKED_STATUS;
      } else {
        status.message = String(bootError);
      }
    }
    const arch = runtimeArch();
    if (arch.mismatch) {
      status.archMismatch = {
        platform: arch.platform,
        processArch: arch.processArch,
        machineArch: arch.machineArch,
      };
    }
    return status;
  };

  const runtimeArch = (): ReturnType<typeof detectRuntimeArch> => {
    if (!runtimeArchCache) {
      runtimeArchCache = detectRuntimeArch();
      if (runtimeArchCache.mismatch) {
        logger.app("lifecycle", "warn", "build is not native to this cpu", {
          data: runtimeArchCache,
        });
      }
    }
    return runtimeArchCache;
  };

  const bootBackends = async (): Promise<void> => {
    mkdirSync(join(dataDir, "logs"), { recursive: true });
    logger.app("lifecycle", "info", "app boot " + APP_NAME + " " + APP_VERSION, {
      data: { protocolVersion: PROTOCOL_VERSION },
    });
    try {
      await startHostNamed();
    } catch (error) {
      if (isQuitting() || !(error instanceof Error) ||
          error.message !== "host RPC timeout: app.handshake") throw error;
      // startHost disposes the timed-out child before rejecting.
      logger.app("runtime", "warn", "retrying host startup after handshake timeout");
      await startHostNamed();
    }
    // Plugin rows are resolved in the host, so the app language is pushed once
    // the process answers. The startup sequence re-applies it with the stored
    // settings; this keeps a host that boots without that write honest.
    await syncPluginDisplayLocale(runtimeState.host, getDisplayLocale());
    try {
      const stored = await runtimeState.host!.call("settings.get");
      await applyNetworkProxyFromAppSettings(stored);
    } catch {
      await applyNetworkProxyFromAppSettings({ mode: "system" });
    }
    await startSidecar();

    // Keep plugin host services wired to live workspace / app metadata.
    plugins.setServices({
      getWorkspacePath: () => {
        try {
          // Best-effort sync cache; refreshed on demand by callers that await host.
          return (globalThis as any).__piWorkspacePath ?? null;
        } catch {
          return null;
        }
      },
      getAppVersion: () => APP_VERSION,
    });
    try {
      const workspace = await runtimeState.host!.call<{
        workspace: { path?: string } | null;
      }>("workspace.get");
      setCurrentWorkspacePath(workspace.workspace?.path ?? null);
    } catch {
      setCurrentWorkspacePath(null);
    }

    // Restore enabled plugins.
    try {
      const listed = await runtimeState.host!.call<{ plugins: any[] }>("plugins.list");
      rememberPluginScopes(listed.plugins ?? []);
      for (const plugin of listed.plugins ?? []) {
        if (plugin.enabled && plugin.path) {
          try {
            await plugins.loadFromPath(plugin.path, plugin.permissions ?? [], {
              development: plugin.source === "dev",
            });
            // Dev plugins keep hot reload across restarts: the folder was picked
            // once, and the edit loop should not have to pick it again.
            if (plugin.source === "dev") plugins.watchDevPlugin(plugin.id);
            logger.app("plugin", "info", "plugin restored", {
              pluginId: plugin.id,
            });
          } catch (error) {
            logger.app("plugin", "error", "plugin restore failed", {
              pluginId: plugin.id,
              data: String(error),
            });
          }
        }
      }
      // Renderer-side plugin surfaces — the Extensions page and every plugin
      // `renderer` module — re-read the plugin list only when this event
      // arrives, and the window has already fetched the list by now. Without it
      // a restored plugin keeps no renderer UI until something else changes.
      sendToRenderer(IPC.event.pluginChanged, { reason: "restore" });
    } catch (error) {
      logger.app("plugin", "error", "plugin list failed", {
        data: String(error),
      });
    }

    // The user's MCP servers are only registered here; each one connects the
    // first time a session that can see it is assembled.
    await refreshUserMcp();
    await drainApprovedPlanExecutions().catch((error) =>
      logger.app("runtime", "warn", "queued approved plan drain failed", {
        data: String(error),
      }),
    );
  };

  return { superviseRestart, bootHostStatus, runtimeArch, bootBackends };
}
