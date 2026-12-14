type Selection = {
  mode: string;
  deferred: boolean;
  settled: Promise<boolean>;
  resolve: (accepted: boolean | Promise<boolean>) => void;
};

/** A Composer send cannot pass an unacknowledged mode selection. */
export function createModeSelectionLock() {
  const selections = new Map<string, Selection>();
  const finish = (sessionId: string, selection: Selection, accepted: boolean) => {
    if (selections.get(sessionId) !== selection) return;
    selections.delete(sessionId);
    selection.resolve(accepted);
  };
  return {
    mode: (sessionId: string) => selections.get(sessionId)?.mode,
    begin(sessionId: string, mode: string) {
      const previous = selections.get(sessionId);
      const { promise, resolve } = Promise.withResolvers<boolean>();
      const selection = { mode, deferred: false, settled: promise, resolve };
      selections.set(sessionId, selection);
      // A send waiting for an older selection must wait for its replacement.
      previous?.resolve(promise);
      return {
        defer() { selection.deferred = true; },
        finish(accepted: boolean) { finish(sessionId, selection, accepted); },
      };
    },
    confirmDeferred(sessionId: string, requestedMode: string, confirmedMode?: string) {
      const selection = selections.get(sessionId);
      if (selection?.deferred && selection.mode === requestedMode) {
        finish(sessionId, selection, requestedMode === confirmedMode);
      }
    },
    cancel(sessionId: string) {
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
