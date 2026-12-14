export const PROBE_INTERVAL_MS = 2_000;
const STALL_MS = 10_000;
const REMIND_MS = 60_000;

type StallReason = "event-loop" | "animation-frame" | "tray";
type MonitorDependencies = {
  canRecover: () => boolean;
  isForeground: () => boolean;
  probe: (id: number) => void;
  confirm: (reason: StallReason, elapsedMs: number, signal: AbortSignal) => Promise<boolean>;
  recover: () => void;
  onError: (stage: "probe" | "confirm" | "recover") => void;
};

/** One loaded main document. Main owns the clock even if the page stops running. */
export function createRendererStallMonitor(deps: MonitorDependencies) {
  let stopped = false;
  let serial = 0;
  let pending: { id: number; since: number; alive: boolean } | null = null;
  let dialog: { reason: StallReason; controller: AbortController } | null = null;
  let previousTick = 0;
  let remindAt = 0;

  const reset = () => {
    pending = null;
    // A frame callback cannot prove the compositor actually presented pixels.
    // Only an automatic prompt becomes obsolete when probes resume.
    if (dialog && dialog.reason !== "tray") dialog.controller.abort();
  };

  async function ask(reason: StallReason, elapsedMs: number) {
    if (stopped || dialog || !deps.canRecover()) return;
    const controller = new AbortController();
    dialog = { reason, controller };
    try {
      const confirmed = await deps.confirm(reason, elapsedMs, controller.signal);
      if (controller.signal.aborted || stopped || !deps.canRecover()) return;
      if (!confirmed) {
        remindAt = previousTick + REMIND_MS;
        return;
      }
      stopped = true;
      deps.recover();
    } catch {
      if (!controller.signal.aborted) {
        deps.onError(stopped ? "recover" : "confirm");
        stopped = false;
        remindAt = previousTick + REMIND_MS;
      }
    } finally {
      dialog = null;
    }
  }

  return {
    tick(now: number) {
      if (stopped) return;
      const gap = now - previousTick;
      previousTick = now;
      // Sleep, clock changes and a delayed Main timer are not renderer stalls.
      if (gap < 0 || gap > 2 * PROBE_INTERVAL_MS) reset();
      if (dialog) return; // Native sheets may themselves take focus.
      if (!deps.canRecover() || !deps.isForeground()) {
        reset();
        return;
      }
      if (!pending) {
        pending = { id: ++serial, since: now, alive: false };
        try {
          deps.probe(serial);
        } catch {
          pending = null;
          deps.onError("probe");
        }
        return;
      }
      const age = now - pending.since;
      if (age >= STALL_MS && now >= remindAt) {
        void ask(pending.alive ? "animation-frame" : "event-loop", age);
      }
    },
    reply(value: unknown) {
      if (stopped || !pending || !value || typeof value !== "object" ||
          !("id" in value) || value.id !== pending.id || !("phase" in value)) return;
      if (value.phase === "alive") pending.alive = true;
      if (value.phase === "frame" || value.phase === "hidden") reset();
    },
    blur() {
      if (!dialog) reset();
    },
    request() {
      void ask("tray", pending ? previousTick - pending.since : 0);
    },
    dispose() {
      stopped = true;
      pending = null;
      dialog?.controller.abort();
    },
  };
}
