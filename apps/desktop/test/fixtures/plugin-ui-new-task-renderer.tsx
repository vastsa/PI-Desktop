/**
 * Renderer probe for the isolated Electron `ui/newTask` E2E.
 *
 * Mounts the production `useAppShellRuntime` over the production preload
 * bridge (`window.piDesktop`) and the real stores. The host's main window
 * sends the native `menuCommand` event over real IPC; the hook's own
 * `runMenuCommand("newTask")` path is what clears the active session, opens
 * the in-memory New Task draft, and focuses `.composer-input`. IPC channel
 * recording lives in the host main process; this probe only counts the real
 * menu events it receives and reads the production stores.
 */
import React from "react";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next, I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { useAppShellRuntime } from "../../src/features/app/useAppShellRuntime";
import { useAppStore } from "../../src/stores/app-store";
import { useExpertsStore } from "../../src/features/experts/experts-store";

const record = { menuCommands: 0, lastCommand: null as string | null };
(window as unknown as { __uiNewTaskBridge?: typeof record }).__uiNewTaskBridge = record;
window.piDesktop.on(IPC.event.menuCommand, (payload) => {
  record.menuCommands += 1;
  record.lastCommand =
    (payload as { command?: unknown } | null)?.command as string | null ?? null;
});

let runtimeValue: ReturnType<typeof useAppShellRuntime> | null = null;

function Runner() {
  runtimeValue = useAppShellRuntime();
  return (
    <div>
      <button id="outside">outside</button>
      <textarea className="composer-input" />
    </div>
  );
}

await i18n.use(initReactI18next).init({
  lng: "en",
  fallbackLng: "en",
  resources: { en: { translation: flattenCatalog(catalogs.en as unknown as Record<string, unknown>) } },
  interpolation: { escapeValue: false },
});

useAppStore.setState({
  ready: true,
  settings: { defaultMode: "agent" } as never,
  activeSessionId: "seed-session",
  sessions: [
    {
      id: "seed-session",
      title: "Seed",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    } as never,
  ],
  messages: [],
});
useExpertsStore.setState({
  draft: { active: false, scope: { kind: "temporary" }, isolated: false, baseMode: "agent", selectedExpert: null },
});

const rootNode = createRoot(document.getElementById("root")!);
rootNode.render(
  <I18nextProvider i18n={i18n}>
    <Runner />
  </I18nextProvider>,
);

(window as unknown as { __uiNewTaskProbe?: unknown }).__uiNewTaskProbe = {
  state: () => ({
    activeSessionId: useAppStore.getState().activeSessionId ?? null,
    messageCount: useAppStore.getState().messages.length,
    draftActive: useExpertsStore.getState().draft.active,
    focused: document.activeElement?.className ?? "",
    hasRuntime: Boolean(runtimeValue),
    menuCommands: record.menuCommands,
    lastCommand: record.lastCommand,
  }),
  focusOutside: () => (document.getElementById("outside") as HTMLButtonElement).focus(),
  unmount: () => rootNode.unmount(),
};
