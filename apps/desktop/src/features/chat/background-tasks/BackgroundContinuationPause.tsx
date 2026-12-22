import { IPC } from "@pi-desktop/shared";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../../components/ui";
import { api, invoke } from "../../../lib/api";
import { useAppStore } from "../../../stores/app-store";

export function BackgroundContinuationPause({ sessionId, blocked }: { sessionId: string; blocked: boolean }) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const [paused, setPaused] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    let revision = 0;
    let disposed = false;
    const load = () => {
      const request = ++revision;
      void invoke<{ paused: boolean }>(IPC.invoke.backgroundContinuationStatus, { sessionId }).then((status) => {
        if (!disposed && request === revision) setPaused(status.paused);
      }).catch((error: unknown) => {
        if (!disposed && request === revision) console.warn("[background] continuation status failed", error);
      });
    };
    refresh.current = load;
    const unsubscribe = window.piDesktop?.on(IPC.event.backgroundContinuationStatusChanged, load);
    load();
    return () => {
      disposed = true;
      refresh.current = () => {};
      unsubscribe?.();
    };
  }, [sessionId]);

  const act = async (stop: boolean) => {
    if (inFlight.current || (!stop && blocked)) return;
    const reload = refresh.current;
    inFlight.current = true;
    setBusy(true);
    try {
      if (stop) await api.abort(sessionId, { scope: "all" });
      else await invoke(IPC.invoke.backgroundContinuationResume, { sessionId });
    } catch (error) {
      console.warn("[background] continuation action failed", error);
      if (refresh.current === reload) showToast(t("errors.action.retry"), { variant: "error" });
    } finally {
      inFlight.current = false;
      if (refresh.current === reload) {
        reload();
        setBusy(false);
      }
    }
  };

  if (!paused) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 px-2 py-1" data-testid="background-continuation-pause">
      <span role="status">{t("taskDock.continuationPaused")}</span>
      <Button type="button" size="sm" disabled={busy || blocked} onClick={() => void act(false)}>
        {t("taskDock.continueBackground")}
      </Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void act(true)}>
        {t("chat.stopAll")}
      </Button>
    </div>
  );
}
