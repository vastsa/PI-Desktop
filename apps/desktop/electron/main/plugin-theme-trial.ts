import { IPC } from "@pi-desktop/shared";
import { openTrialWindow } from "./plugin-theme-trial-window.ts";

const seconds = 15;
type TrialResult = { confirmed: boolean };

type TrialServices = {
  sendToRenderer: (channel: string, payload: unknown) => void;
  currentTheme: () => string;
  commit: (theme: string) => Promise<void>;
  getLocale?: () => string;
};

/** One instance per host. The caller validates theme ownership before start. */
export function createThemeTrial({ sendToRenderer, currentTheme, commit, getLocale }: TrialServices) {
  let disposed = false;
  let cancel: (() => void) | undefined;

  function preview(theme: string) {
    sendToRenderer(IPC.event.settingsChanged, { theme });
  }

  function start(theme: string): Promise<TrialResult> {
    if (disposed || cancel) return Promise.resolve({ confirmed: false });
    return new Promise((resolve, reject) => {
      let prompt: ReturnType<typeof openTrialWindow> | undefined;
      let previous: string | undefined;
      let deadline = 0;
      let finished = false;
      // Bound startup as well, but don't preview until the guard is visible.
      let timer = setTimeout(() => fail(new Error("Theme trial window load timed out")), seconds * 1000);

      async function settle(keep: boolean, failure?: { error: unknown }) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        let confirmed = false;
        try {
          try {
            prompt?.destroy();
            if (failure) throw failure.error;
            if (keep && previous !== undefined && !disposed && Date.now() < deadline) {
              // Once accepted, the host write is non-cancellable. Stay busy
              // until it settles, even if the service is disposed meanwhile.
              await commit(theme);
              confirmed = true;
            }
          } finally {
            if (!confirmed && previous !== undefined) {
              // A settings change elsewhere may have superseded the original.
              let restore = previous;
              try {
                restore = currentTheme();
              } finally {
                preview(restore);
              }
            }
          }
          resolve({ confirmed });
        } catch (error) {
          reject(error);
        } finally {
          cancel = undefined;
        }
      }

      function fail(error: unknown) {
        void settle(false, { error });
      }
      cancel = () => void settle(false);
      try {
        const guard = openTrialWindow(seconds, getLocale?.(), (keep) => void settle(keep), fail);
        prompt = guard;
        void guard.ready.then(() => {
          if (finished) return;
          guard.show();
          if (finished) return;
          clearTimeout(timer);
          deadline = Date.now() + seconds * 1000;
          timer = setTimeout(() => void settle(false), seconds * 1000);
          previous = currentTheme();
          preview(theme);
        }).catch(fail);
      } catch (error) {
        fail(error);
      }
    });
  }

  function dispose() {
    disposed = true;
    cancel?.();
  }

  return { start, dispose };
}
