import type { Mode } from "@pi-desktop/shared";

type Selection = {
  mode: Mode;
  deferred: boolean;
  settled: Promise<boolean>;
  resolve: (accepted: boolean | Promise<boolean>) => void;
};

/** A Composer send cannot pass an unacknowledged mode selection. */
export function createModeSelectionLock(onChange?: (sessionId: string, mode?: Mode) => void) {
  const selections = new Map<string, Selection>();
  let revision = 0;
  const acknowledgements = new Map<string, number>();
  const finish = (sessionId: string, selection: Selection, accepted: boolean) => {
    if (selections.get(sessionId) !== selection) return;
    selections.delete(sessionId);
    onChange?.(sessionId);
    selection.resolve(accepted);
  };
  return {
    revision: () => revision,
    acknowledge(sessionId: string) { acknowledgements.set(sessionId, ++revision); },
    acknowledgedAfter: (sessionId: string, readRevision: number) =>
      (acknowledgements.get(sessionId) ?? 0) > readRevision,
    mode: (sessionId: string) => selections.get(sessionId)?.mode,
    begin(sessionId: string, mode: Mode) {
      const previous = selections.get(sessionId);
      const { promise, resolve } = Promise.withResolvers<boolean>();
      const selection = { mode, deferred: false, settled: promise, resolve };
      selections.set(sessionId, selection);
      // A send waiting for an older selection must wait for its replacement.
      previous?.resolve(promise);
      onChange?.(sessionId, mode);
      return {
        defer() { selection.deferred = true; },
        finish(accepted: boolean) { finish(sessionId, selection, accepted); },
      };
    },
    deferred(sessionId: string, requestedMode: Mode) {
      const selection = selections.get(sessionId);
      if (!selection?.deferred || selection.mode !== requestedMode) return undefined;
      return (confirmedMode?: Mode) => finish(sessionId, selection, requestedMode === confirmedMode);
    },
    cancel(sessionId: string) {
      acknowledgements.delete(sessionId);
      const selection = selections.get(sessionId);
      if (selection) finish(sessionId, selection, false);
    },
    pending(sessionId: string): Promise<boolean> | undefined {
      const first = selections.get(sessionId);
      if (!first) return undefined;
      return (async () => {
        let current = first;
        for (;;) {
          const accepted = await current.settled;
          const newer = selections.get(sessionId);
          if (!newer) return accepted;
          current = newer;
        }
      })();
    },
  };
}
