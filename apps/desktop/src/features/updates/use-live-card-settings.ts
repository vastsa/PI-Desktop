import type { AppSettings } from "@pi-desktop/shared";
import { useCallback } from "react";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";

/**
 * Write a real settings field from an update card.
 *
 * The switches on a card are the shipped settings, not a copy: a click applies
 * the value to the running app immediately, so the preview behind the switch
 * shows the new state. The write is optimistic — the store carries the value at
 * once, and a failed save rolls the previous document back and reports the
 * error — and it never refreshes providers, because nothing a card writes
 * changes a model or a host.
 */
export function useLiveCardSettings() {
  const showToast = useAppStore((state) => state.showToast);

  return useCallback(
    async (patch: Partial<AppSettings>) => {
      const previous = useAppStore.getState().settings;
      if (!previous) return;
      const next = { ...previous, ...patch };
      useAppStore.setState({ settings: next });
      try {
        await api.setSettings(next);
      } catch (error) {
        useAppStore.setState({ settings: previous });
        showToast(error instanceof Error ? error.message : String(error), {
          variant: "error",
        });
      }
    },
    [showToast],
  );
}
