import { existsSync } from "node:fs";

/** Exit status a host uses when its parent stopped answering pings (EX_TEMPFAIL). */
export const PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE = 75;
/** Restart backoff: 1s, 2s, 4s … so a crash loop cannot busy-spin the app. */
export const SERVICE_RESTART_BASE_MS = 1_000;
export const SERVICE_RESTART_MAX_DELAY_MS = 30_000;
/** After this many failed restarts the plugin is left down for the user to fix. */
export const MAX_SERVICE_RESTARTS = 5;
/** A host process that stays up this long is healthy; the backoff resets. */
export const SERVICE_HEALTHY_MS = 60_000;

export type CrashSupervisedPlugin = {
  manifest: { id: string; name: string };
  path: string;
  permissions: ReadonlySet<string>;
};

export type CrashSupervisorHost<T extends CrashSupervisedPlugin> = {
  isDisposed: () => boolean;
  isLoaded: (pluginId: string) => boolean;
  loadEpoch: (pluginId: string) => number;
  reload: (loaded: T, attempt: number, expectedLoadEpoch: number) => Promise<void>;
  showCrashToast: (loaded: T) => void;
  markServicesFailed: (loaded: T, attempts: number, message: string) => void;
  audit: (entry: Record<string, unknown>) => void;
  onRecovered: (loaded: T, attempt: number) => Promise<void> | void;
};

type RestartRecord = {
  attempts: number;
  /** Pending restart, so an explicit unload can cancel it. */
  timer?: ReturnType<typeof setTimeout>;
  /** Clears `attempts` once the process has stayed up long enough. */
  healthy?: ReturnType<typeof setTimeout>;
};

/**
 * Bounded crash-restart bookkeeping for plugin host processes.
 *
 * A host that exited on an unresponsive parent is reloaded even without
 * resident services; other exits keep the service-only restart policy.
 */
export class PluginCrashSupervisor<T extends CrashSupervisedPlugin> {
  private records = new Map<string, RestartRecord>();
  /** Plugins whose supervisor-driven reload is currently in flight. */
  private restarting = new Set<string>();

  private host: CrashSupervisorHost<T>;

  constructor(host: CrashSupervisorHost<T>) {
    this.host = host;
  }

  attempts(pluginId: string): number {
    return this.records.get(pluginId)?.attempts ?? 0;
  }

  supervise({
    loaded,
    codeLabel,
    parentUnresponsive,
    restartable,
  }: {
    loaded: T;
    codeLabel: string;
    parentUnresponsive: boolean;
    /** Resident-service policy or parent-stall recovery allows a restart. */
    restartable: boolean;
  }): void {
    if (this.host.isDisposed()) return;
    const pluginId = loaded.manifest.id;
    const record = this.records.get(pluginId) ?? { attempts: 0 };
    if (record.healthy) clearTimeout(record.healthy);
    record.healthy = undefined;
    this.records.set(pluginId, record);
    this.host.markServicesFailed(
      loaded,
      record.attempts,
      `plugin host process exited (${codeLabel})`,
    );
    if (!restartable) return;

    record.attempts += 1;
    if (record.attempts > MAX_SERVICE_RESTARTS) {
      this.host.markServicesFailed(loaded, record.attempts - 1, "restart limit reached");
      this.host.audit({
        pluginId,
        api: "plugin.service.restart",
        ok: false,
        errorCode: "LIMIT_EXCEEDED",
        attempts: record.attempts - 1,
        ...(parentUnresponsive ? { reason: "parent-unresponsive" } : {}),
        ts: Date.now(),
      });
      if (parentUnresponsive) this.host.showCrashToast(loaded);
      return;
    }
    const delayMs = Math.min(
      SERVICE_RESTART_BASE_MS * 2 ** (record.attempts - 1),
      SERVICE_RESTART_MAX_DELAY_MS,
    );
    this.host.audit({
      pluginId,
      api: "plugin.service.restart.scheduled",
      ok: true,
      attempt: record.attempts,
      delayMs,
      ...(parentUnresponsive ? { reason: "parent-unresponsive" } : {}),
      ts: Date.now(),
    });
    const timer = setTimeout(() => {
      record.timer = undefined;
      void this.restartAfterCrash(loaded, record.attempts, parentUnresponsive);
    }, delayMs);
    timer.unref?.();
    record.timer = timer;
  }

  private async restartAfterCrash(
    loaded: T,
    attempt: number,
    parentUnresponsive: boolean,
  ): Promise<void> {
    const pluginId = loaded.manifest.id;
    if (this.host.isDisposed()) return;
    // The user may have re-enabled, disabled or removed the plugin while we waited.
    if (this.host.isLoaded(pluginId) || !existsSync(loaded.path)) return;
    const epoch = this.host.loadEpoch(pluginId);
    this.restarting.add(pluginId);
    try {
      await this.host.reload(loaded, attempt, epoch);
      if (this.host.isDisposed()) return;
      this.host.audit({
        pluginId,
        api: "plugin.service.restart",
        ok: true,
        attempt,
        ...(parentUnresponsive ? { reason: "parent-unresponsive" } : {}),
        ts: Date.now(),
      });
      if (parentUnresponsive) {
        this.markHealthy(pluginId);
        try {
          await this.host.onRecovered(loaded, attempt);
        } catch {
          // Recovery succeeded; a notification failure must not mark it failed.
        }
      }
    } catch (error) {
      if (this.host.isDisposed()) return;
      if (this.host.loadEpoch(pluginId) !== epoch) return;
      const message = error instanceof Error ? error.message : String(error);
      this.host.markServicesFailed(loaded, attempt, message);
      this.host.audit({
        pluginId,
        api: "plugin.service.restart",
        ok: false,
        attempt,
        errorCode: (error as { code?: string })?.code ?? "PLUGIN_LOAD_FAILED",
        message,
        ...(parentUnresponsive ? { reason: "parent-unresponsive" } : {}),
        ts: Date.now(),
      });
      if (parentUnresponsive) this.host.showCrashToast(loaded);
    } finally {
      this.restarting.delete(pluginId);
    }
  }

  markHealthy(pluginId: string): void {
    const record = this.records.get(pluginId);
    if (!record) return;
    if (record.healthy) clearTimeout(record.healthy);
    record.healthy = setTimeout(() => {
      this.records.delete(pluginId);
    }, SERVICE_HEALTHY_MS);
    // Supervision must never be the reason the process stays alive.
    record.healthy.unref?.();
  }

  cancel(pluginId: string): void {
    const record = this.records.get(pluginId);
    if (!record) return;
    if (record.timer) clearTimeout(record.timer);
    if (record.healthy) clearTimeout(record.healthy);
    this.records.delete(pluginId);
  }

  cancelAll(): void {
    for (const pluginId of [...this.records.keys()]) this.cancel(pluginId);
  }
}
