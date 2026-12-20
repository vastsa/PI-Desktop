import { useTranslation } from "react-i18next";
import { useAppStore } from "../../../stores/app-store";

/** Saved selection lives in the picker; this reports delivery to the current turn. */
export function ModelSwitchIndicator({ sessionId }: { sessionId?: string }) {
  const { t } = useTranslation();
  const selection = useAppStore(state => sessionId ? state.agentStatuses[sessionId]?.modelSwitch : undefined);
  const running = useAppStore(state => sessionId ? state.runningSessions[sessionId] : false);
  if (!running || !selection || selection.state === "applied") return null;
  return <span role="status" title={selection.error ?? t("chat.modelSwitchQueuedHint")}
    className="composer-model-thinking-level">
    {t(selection.state === "queued" ? "chat.modelSwitchQueued" : selection.state === "failed"
      ? "chat.modelSwitchFailed" : "chat.modelSwitchUnknown")}
  </span>;
}
