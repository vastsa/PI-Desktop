import { useEffect } from "react";
import type { ModeRun } from "@pi-desktop/shared";
import { modesApi } from "./modes-api";
import { useModesStore } from "./modes-store";
import { refreshModeRun } from "./modes-sync";

/** The current open mode run, refreshed when a session becomes visible. */
export function useSessionModeRun(sessionId: string | null | undefined): ModeRun | null {
  const run = useModesStore((state) => (sessionId ? state.runs[sessionId] ?? null : null));
  useEffect(() => {
    if (!sessionId) return;
    void refreshModeRun(sessionId).catch((error: unknown) => console.warn("[modes] run load failed", error));
  }, [sessionId]);
  return run && run.state !== "finished" && run.state !== "stopped" ? run : null;
}
