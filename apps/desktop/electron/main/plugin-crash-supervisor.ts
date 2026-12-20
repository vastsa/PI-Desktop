/**
 * Crash-restart bookkeeping for plugin host processes (ADR 0040).
 *
 * The runtime decides *whether* a crashed plugin may come back; this module
 * owns *how*: the bounded exponential backoff, the attempt counter that a
 * healthy run clears again, the pending timers an explicit stop cancels, and
 * the audit trail of every scheduled, refused, and finished reload.
 */

/** Restart backoff: 1s, 2s, 4s … so a crash loop cannot busy-spin the app. */
export const SERVICE_RESTART_BASE_MS = 1_000;
export const SERVICE_RESTART_MAX_DELAY_MS = 30_000;
/** After this many failed restarts the plugin is left down for the user to fix. */
export const MAX_SERVICE_RESTARTS = 5;
/** A host process that stays up this long is healthy; the backoff resets. */
export const SERVICE_HEALTHY_MS = 60_000;
/**
 * Exit status a plugin host uses when it gave up on an unresponsive parent
 * (EX_TEMPFAIL). The parent seeing it is, by definition, alive again: the host
 * timed out on a stalled main process, not on a bug of its own, so the plugin
 * is reloaded even without a resident service. Must match
 * PARENT_UNRESPONSIVE_EXIT_CODE in plugin-host-process.mjs.
 */
export const PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE = 75;

type RestartRecord = {
  attempts: number;
  /** Pending restart, so an explicit unload can cancel it. */
  timer?: ReturnType<typeof setTimeout>;
  /** Clears `attempts` once the process has stayed up long enough. */
  healthy?: ReturnType<typeof setTimeout>;
};

type AuditSink = (entry: Record<string, unknown>) => void;

/** What one scheduled reload does once its backoff delay has passed. */
export type PluginReloadPlan = {
  /** False when the plugin came back or went away while the delay ran. */
  stillNeeded: () => boolean;
  reload: () => Promise<void>;
  /** Reports a reload that threw; the error is also audited here. */
  failed: (attempt: number, error: Error) => void;
};

export type PluginRestartSchedule =
  | { limitReached: false }
  | { limitReached: true; attempts: number };

export class PluginCrashSupervisor {
  private readonly records = new Map<string, RestartRecord>();
  /** Plugins being reloaded by the supervisor; their backoff must survive. */
  private readonly reloading = new Set<string>();
  /** Set once the app begins quitting: no timer may start a host after it. */
  private closed = false;

  private readonly audit: () => AuditSink | undefined;

  constructor(audit: () => AuditSink | undefined) {
    this.audit = audit;
  }

  /** Restarts counted since the plugin was last healthy. */
  attempts(pluginId: string): number {
    return this.records.get(pluginId)?.attempts ?? 0;
  }

  /** True while the supervisor itself is unloading or loading the plugin. */
  isReloading(pluginId: string): boolean {
    return this.reloading.has(pluginId);
  }

  /** A crash ends the healthy window; returns the restarts counted so far. */
  noteCrash(pluginId: string): number {
    const record = this.records.get(pluginId);
    if (record?.healthy) clearTimeout(record.healthy);
    if (record) record.healthy = undefined;
    return record?.attempts ?? 0;
  }

  /**
   * Count one more restart and schedule it with exponential backoff. Past
   * `MAX_SERVICE_RESTARTS` nothing is scheduled and the plugin stays down.
   */
  schedule(pluginId: string, plan: PluginReloadPlan): PluginRestartSchedule {
    const record = this.records.get(pluginId) ?? { attempts: 0 };
    if (this.closed) return { limitReached: true, attempts: record.attempts };
    record.attempts += 1;
    this.records.set(pluginId, record);
    if (record.attempts > MAX_SERVICE_RESTARTS) {
      this.audit()?.({
        pluginId,
        api: "plugin.service.restart",
        ok: false,
        errorCode: "LIMIT_EXCEEDED",
        attempts: record.attempts - 1,
        ts: Date.now(),
      });
      return { limitReached: true, attempts: record.attempts - 1 };
    }
    const delayMs = Math.min(
      SERVICE_RESTART_BASE_MS * 2 ** (record.attempts - 1),
      SERVICE_RESTART_MAX_DELAY_MS,
    );
    this.audit()?.({
      pluginId,
      api: "plugin.service.restart.scheduled",
      ok: true,
      attempt: record.attempts,
      delayMs,
      ts: Date.now(),
    });
    record.timer = setTimeout(() => {
      record.timer = undefined;
      void this.reload(pluginId, record.attempts, plan);
    }, delayMs);
    return { limitReached: false };
  }

  /** Surviving the grace window means the backoff can start from zero again. */
  scheduleHealthyReset(pluginId: string): void {
    if (this.closed) return;
    const record = this.records.get(pluginId);
    if (!record) return;
    if (record.healthy) clearTimeout(record.healthy);
    record.healthy = setTimeout(() => {
      this.records.delete(pluginId);
    }, SERVICE_HEALTHY_MS);
    // Supervision must never be the reason the process stays alive.
    record.healthy.unref?.();
  }

  /** An explicit stop outranks supervision: drop timers and the counter. */
  cancel(pluginId: string): void {
    const record = this.records.get(pluginId);
    if (!record) return;
    if (record.timer) clearTimeout(record.timer);
    if (record.healthy) clearTimeout(record.healthy);
    this.records.delete(pluginId);
  }

  /** App quit: drop every pending restart, loaded plugin or waiting backoff. */
  cancelAll(): void {
    this.closed = true;
    for (const record of this.records.values()) {
      if (record.timer) clearTimeout(record.timer);
      if (record.healthy) clearTimeout(record.healthy);
    }
    this.records.clear();
  }

  private async reload(pluginId: string, attempt: number, plan: PluginReloadPlan): Promise<void> {
    // The user may have re-enabled or removed the plugin while we waited.
    if (this.closed || !plan.stillNeeded()) return;
    this.reloading.add(pluginId);
    try {
      await plan.reload();
      if (this.closed) return;
      // Plugins without resident services never reach the runtime's own
      // healthy-reset call, so the counter must start its clock here too.
      this.scheduleHealthyReset(pluginId);
      this.audit()?.({
        pluginId,
        api: "plugin.service.restart",
        ok: true,
        attempt,
        ts: Date.now(),
      });
    } catch (error) {
      if (this.closed) return;
      plan.failed(attempt, error as Error);
      this.audit()?.({
        pluginId,
        api: "plugin.service.restart",
        ok: false,
        attempt,
        errorCode: (error as Error & { code?: string }).code ?? "PLUGIN_LOAD_FAILED",
        message: (error as Error).message,
        ts: Date.now(),
      });
    } finally {
      this.reloading.delete(pluginId);
    }
  }
}
