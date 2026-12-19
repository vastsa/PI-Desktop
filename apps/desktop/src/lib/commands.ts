import i18n from "i18next";
import { api } from "./api";
import { useAppStore } from "../stores/app-store";
import { toggleSessionFastMode } from "./fast-mode-command";
import { expertsApi } from "../features/experts/experts-api";
import { trustedExtensionCommandName } from "@pi-desktop/shared";

/**
 * First-party command execution shared by the command palette and the
 * composer "/" dispatch (D123). Builtin ids run app actions locally; other
 * ids round-trip to the plugin runtime via commandPalette/execute.
 */
export async function runPaletteCommand(commandId: string): Promise<void> {
  const store = useAppStore.getState();
  switch (commandId) {
    case "builtin.session.new":
      await store.newSession();
      break;
    case "builtin.agent.compact":
      await store.compactContext();
      break;
    case "builtin.session.fast":
      await toggleSessionFastMode();
      break;
    case "builtin.task.plan": {
      const activeSession = store.activeSessionId
        ? store.sessions.find((session) => session.id === store.activeSessionId)
        : undefined;
      if (activeSession) {
        if (typeof window !== "undefined" && window.piDesktop) {
          await expertsApi.enterPlan(activeSession.id);
        }
        await store.configureActiveSession({
          mode: "plan",
          providerId: activeSession.providerId,
          modelId: activeSession.modelId,
          thinkingLevel: activeSession.thinkingLevel,
        });
      } else {
        // Unsent Draft: set draft task intent so first send enters Plan atomically.
        useAppStore.setState((s) => ({
          draftConfiguration: { ...(s.draftConfiguration ?? {}), mode: "plan" },
        }));
      }
      break;
    }
    case "builtin.task.goal": {
      const activeSession = store.activeSessionId
        ? store.sessions.find((session) => session.id === store.activeSessionId)
        : undefined;
      if (activeSession) {
        // Mutual exclusion check against active Plan / active or paused Goal (D5).
        if (activeSession.task?.kind === "plan" || activeSession.mode === "plan") {
          throw Object.assign(new Error(i18n.t("errors.TASK_SLOT_OCCUPIED")), {
            errorCode: "TASK_SLOT_OCCUPIED",
          });
        }
        await store.configureActiveSession({
          mode: "goal",
          providerId: activeSession.providerId,
          modelId: activeSession.modelId,
          thinkingLevel: activeSession.thinkingLevel,
        });
      } else {
        useAppStore.setState((s) => ({
          draftConfiguration: { ...(s.draftConfiguration ?? {}), mode: "goal" },
        }));
      }
      break;
    }
    default: {
      // Trusted extension commands run inside the active session's sidecar
      // (spec 16 §8); without a session there is nothing to run them in.
      const extensionCommand = trustedExtensionCommandName(commandId);
      if (extensionCommand !== undefined) {
        await runExtensionCommand(extensionCommand, "");
        return;
      }
      await api.executeCommand(commandId);
    }
  }
}

export async function runExtensionCommand(name: string, args: string): Promise<void> {
  const store = useAppStore.getState();
  if (!store.activeSessionId) {
    throw new Error(i18n.t("plugins.agentExtension.commandNeedsSession"));
  }
  await api.runExtensionCommand({ sessionId: store.activeSessionId, name, args });
}
