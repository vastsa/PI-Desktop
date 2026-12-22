import i18n from "i18next";
import { api } from "./api";
import { useAppStore } from "../stores/app-store";
import { toggleSessionFastMode } from "./fast-mode-command";
import { openSessionGoal } from "../features/goals/goals-store";
import { requestComposerTaskChip } from "../features/chat/composer/task-chip-intent";
import { usesRemoteWorkspace } from "./remote-session-safety";
import {
  isGoalPhaseTerminal,
  isTaskSlotOccupied,
  trustedExtensionCommandName,
} from "@pi-desktop/shared";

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
      await toggleSessionFastMode("fast");
      break;
    case "builtin.session.ultrafast":
      await toggleSessionFastMode("ultrafast");
      break;
    case "builtin.task.plan": {
      const activeSession = store.activeSessionId
        ? store.sessions.find((session) => session.id === store.activeSessionId)
        : undefined;
      if (usesRemoteWorkspace(activeSession, store.activeSessionId, Boolean(store.workspace?.remote))) {
        throw Object.assign(new Error(i18n.t("modes.errors.remoteUnsupported")), {
          errorCode: "MODE_REMOTE_UNSUPPORTED",
        });
      }
      if (activeSession && store.runningSessions[activeSession.id]) {
        throw new Error(i18n.t("experts.taskSlotBusyHint"));
      }
      if (
        activeSession &&
        ((activeSession.task?.kind === "goal" && !isGoalPhaseTerminal(activeSession.task.phase)) ||
          activeSession.mode === "goal" ||
          Boolean(openSessionGoal(activeSession.id)))
      ) {
        throw Object.assign(new Error(i18n.t("errors.TASK_SLOT_OCCUPIED")), {
          errorCode: "TASK_SLOT_OCCUPIED",
        });
      }
      if (store.page !== "chat") store.setPage("chat");
      requestComposerTaskChip("plan");
      break;
    }
    case "builtin.task.goal": {
      const activeSession = store.activeSessionId
        ? store.sessions.find((session) => session.id === store.activeSessionId)
        : undefined;
      if (usesRemoteWorkspace(activeSession, store.activeSessionId, Boolean(store.workspace?.remote))) {
        throw Object.assign(new Error(i18n.t("modes.errors.remoteUnsupported")), {
          errorCode: "MODE_REMOTE_UNSUPPORTED",
        });
      }
      if (activeSession && store.runningSessions[activeSession.id]) {
        throw new Error(i18n.t("experts.taskSlotBusyHint"));
      }
      if (
        activeSession &&
        (isTaskSlotOccupied(activeSession.task) ||
          activeSession.mode === "plan" ||
          activeSession.mode === "goal" ||
          Boolean(openSessionGoal(activeSession.id)))
      ) {
        throw Object.assign(new Error(i18n.t("errors.TASK_SLOT_OCCUPIED")), {
          errorCode: "TASK_SLOT_OCCUPIED",
        });
      }
      if (store.page !== "chat") store.setPage("chat");
      requestComposerTaskChip("goal");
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
