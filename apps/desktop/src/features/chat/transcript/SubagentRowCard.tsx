import { memo } from "react";
import { useTranslation } from "react-i18next";
import type { UiMessage } from "@pi-desktop/shared";
import { SubagentAvatar } from "../../../components/SubagentAvatar";
import { IconChevronRight } from "../../../components/icons";
import { Button } from "../../../components/ui";
import { useChatSessionCapability } from "../../../hooks/use-chat-session-capability";
import { subagentRunsEqual, type SubagentRun } from "../../../lib/assistant-turns";
import type { SubagentOutcome, SubagentTiming } from "../../../lib/subagent-topology";
import { useAppStore } from "../../../stores/app-store";
import { SubagentIssueNotice } from "./SubagentIssueNotice";
import { sameDelegationState, useDelegationNode } from "./delegation-node";
import { delegateAgentName, delegateDescription, delegateModelId, delegateThinkingLevel } from "./model";
import { SubagentStopButton } from "./SubagentStopButton";
import "../../../styles/subagent-row-card.css";

type SubagentRowCardProps = {
  message: UiMessage;
  delegate?: SubagentRun;
  delegationStatuses?: ReadonlyMap<string, SubagentOutcome>;
  delegationTimings?: ReadonlyMap<string, SubagentTiming>;
  onUserInteraction?: () => void;
};

/**
 * One delegation as a single card (the `rows` subagent style): who works on
 * what, with which model, and how it is going. The delegate's own rows live
 * in its Work panel record, which the card opens.
 */
export const SubagentRowCard = memo(function SubagentRowCard({
  message,
  delegate,
  delegationStatuses,
  delegationTimings,
  onUserInteraction,
}: SubagentRowCardProps) {
  const { t } = useTranslation();
  const localToolsAllowed = useChatSessionCapability("canUseLocalTools");
  const { outcome, creating, delegationId, panelId, duration } =
    useDelegationNode(message, delegationStatuses, delegationTimings);
  const panelOpen = useAppStore((state) => state.activeWorkPanelTabId === `subagent:${panelId}`);
  const agentName = delegateAgentName(message, delegate);
  const name = agentName || t("chat.subagentUnnamed");
  const model = [delegateModelId(message), delegateThinkingLevel(message)].filter(Boolean).join(" ");
  const description = delegateDescription(message);
  const settled = outcome ?? "running";
  const status = creating ? "creating" : settled;
  const statusLabel = creating ? t("chat.subagentCreating") : t(`chat.subagentStatus.${settled}`);
  const open = () => {
    onUserInteraction?.();
    if (localToolsAllowed) useAppStore.getState().openSubagentTab(panelId, agentName || undefined);
  };
  return (
    <div className={`subagent-row-card${panelOpen ? " open" : ""}`} data-status={status} data-message-id={message.id}>
      <Button
        type="button"
        variant="ghost"
        className="subagent-row-card-main"
        aria-expanded={panelOpen}
        aria-controls={panelOpen ? `work-panel-surface-subagent:${panelId}` : undefined}
        disabled={!localToolsAllowed}
        title={[name, model, description].filter(Boolean).join(" · ")}
        onClick={open}
      >
        <SubagentAvatar status={status} />
        <span className="subagent-row-card-copy">
          <span className="subagent-row-card-head">
            <span className="subagent-row-card-name" dir="auto">{name}</span>
            {model ? <span className="subagent-row-card-model">{model}</span> : null}
          </span>
          {description ? <span className="subagent-row-card-description" dir="auto">{description}</span> : null}
          {delegationId ? <SubagentIssueNotice delegationId={delegationId} outcome={outcome} /> : null}
        </span>
        <span className="subagent-row-card-status">
          {statusLabel}
          {duration ? ` · ${duration}` : ""}
        </span>
        <IconChevronRight className="subagent-row-card-caret" size={13} aria-hidden />
      </Button>
      {delegationId ? (
        <SubagentStopButton delegationId={delegationId} running={settled === "running" && !creating} name={agentName} />
      ) : null}
      <span className="sr-only" role="status" aria-live="polite">{statusLabel}</span>
    </div>
  );
}, (previous, next) =>
  previous.message === next.message &&
  previous.onUserInteraction === next.onUserInteraction &&
  subagentRunsEqual(previous.delegate, next.delegate) &&
  sameDelegationState(previous, next));
