import { existsSync } from "node:fs";

/** Convert Electron's signed Windows status into the process's unsigned code. */
export function childExitUnsigned(code: number): number {
  if (!Number.isFinite(code)) return code;
  return code < 0 ? code + 0x1_0000_0000 : code;
}

/** Hex form for Windows hard-fault codes, when the status is in that range. */
export function childExitHex(code: number): string | undefined {
  const unsigned = childExitUnsigned(code);
  if (!Number.isFinite(unsigned) || unsigned < 0x8000_0000 || unsigned > 0xffff_ffff) {
    return undefined;
  }
  return `0x${unsigned.toString(16).toUpperCase()}`;
}

/**
 * `exit code N`, plus the unsigned hex form in the range a Windows process
 * reports for a hard fault. Electron hands `code` through as a signed int, so
 * `-1073741819` is the same value as `0xC0000005`; printing both keeps the
 * number usable without interpreting what it means.
 */
export function childExitLabel(code: number): string {
  if (!Number.isFinite(code)) return "exit code unknown";
  const unsigned = childExitUnsigned(code);
  const hex = childExitHex(code);
  return `exit code ${unsigned}${hex ? ` (${hex})` : ""}`;
}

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
  /** Bumped by every supervised crash so stale reload outcomes are ignored. */
  revision: number;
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
    const existing = this.records.get(pluginId);
    const record = existing ?? { attempts: 0, revision: 0 };
    if (record.healthy) clearTimeout(record.healthy);
    record.healthy = undefined;
    if (record.timer) clearTimeout(record.timer);
    record.timer = undefined;
    this.host.markServicesFailed(
      loaded,
      record.attempts,
      `plugin host process exited (${codeLabel})`,
    );
    if (!restartable) {
      this.records.delete(pluginId);
      return;
    }
    record.revision = (record.revision ?? 0) + 1;
    record.attempts += 1;
    this.records.set(pluginId, record);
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
    const revision = record.revision;
    const timer = setTimeout(() => {
      record.timer = undefined;
      void this.restartAfterCrash(loaded, record.attempts, parentUnresponsive, revision);
    }, delayMs);
    timer.unref?.();
    record.timer = timer;
  }

  private async restartAfterCrash(
    loaded: T,
    attempt: number,
    parentUnresponsive: boolean,
    revision: number,
  ): Promise<void> {
    const pluginId = loaded.manifest.id;
    if (this.host.isDisposed()) return;
    const record = this.records.get(pluginId);
    if (!record || record.revision !== revision) return;
    // The user may have re-enabled or disabled the plugin while we waited.
    if (this.host.isLoaded(pluginId)) return;
    if (!existsSync(loaded.path)) {
      this.records.delete(pluginId);
      this.host.markServicesFailed(loaded, attempt, "plugin directory missing");
      this.host.audit({
        pluginId,
        api: "plugin.service.restart",
        ok: false,
        attempt,
        errorCode: "NOT_FOUND",
        message: "plugin directory missing",
        ...(parentUnresponsive ? { reason: "parent-unresponsive" } : {}),
        ts: Date.now(),
      });
      if (parentUnresponsive) this.host.showCrashToast(loaded);
      return;
    }
    const epoch = this.host.loadEpoch(pluginId);
    try {
      await this.host.reload(loaded, attempt, epoch);
      if (this.host.isDisposed() || !this.host.isLoaded(pluginId)) return;
      if (this.records.get(pluginId)?.revision !== revision) return;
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
      if (this.records.get(pluginId)?.revision !== revision) return;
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
