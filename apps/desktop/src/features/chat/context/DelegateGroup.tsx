import { memo, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatCompactTokenCount } from "@pi-desktop/shared";
import { IconBot } from "../../../components/icons";
import { SubagentAvatar } from "../../../components/SubagentAvatar";
import { Button } from "../../../components/ui";
import { formatToolDuration } from "../../../lib/tool-display";
import { ContextGroupFrame } from "./ContextGroup";
import { delegateElapsedMs, delegateSpeed, type ContextDelegate } from "./session-delegates";

/** One clock per group, ticking only while the card shows a running delegate. */
function useClock(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

const DelegateRow = memo(function DelegateRow({ delegate, now, onOpen }: {
  delegate: ContextDelegate;
  now: number;
  onOpen: (delegate: ContextDelegate) => void;
}) {
  const { t } = useTranslation();
  const status = delegate.creating ? "creating" : delegate.status;
  const statusLabel = delegate.creating ? t("chat.subagentCreating") : t(`chat.subagentStatus.${delegate.status}`);
  const name = delegate.agent || t("chat.subagentUnnamed");
  const elapsed = delegateElapsedMs(delegate, now);
  const speed = delegateSpeed(delegate, elapsed);
  const metrics = [
    delegate.totalTokens === null ? "" : t("chat.contextCard.tokens", { tokens: formatCompactTokenCount(delegate.totalTokens) }),
    speed === null ? "" : t("chat.usageThroughput", { count: Math.round(speed) }),
  ].filter(Boolean).join(" · ");
  // Running and completed read from the avatar alone; every other outcome is named.
  const named = status !== "running" && status !== "completed";
  const thinking = delegate.thinkingLevel && `${t("chat.reasoningLevel")}: ${delegate.thinkingLevel}`;
  const modelDetails = [delegate.model, thinking].filter(Boolean).join(" · ");
  const tooltip = [name, delegate.task, modelDetails].filter(Boolean).join("\n");
  return <li>
    <Button variant="ghost" type="button" className="session-context-delegate" data-status={status}
      title={tooltip} onClick={() => onOpen(delegate)}>
      <SubagentAvatar status={status} size="sm" />
      <span className="session-context-delegate-main">
        <span className="session-context-delegate-line">
          <span className="session-context-delegate-name" dir="auto">{name}</span>
          <span className={named ? "session-context-delegate-status" : "sr-only"}>{statusLabel}</span>
          <span className="session-context-delegate-time">{elapsed === null ? "" : formatToolDuration(elapsed / 1000)}</span>
        </span>
        <span className="session-context-delegate-line session-context-delegate-meta">
          <span className="session-context-delegate-model" title={modelDetails || undefined}>{delegate.model || "—"}</span>
          {delegate.thinkingLevel && <span className="session-context-delegate-thinking" title={thinking}>
            <span className="sr-only">{t("chat.reasoningLevel")}: </span>{delegate.thinkingLevel}
          </span>}
          {metrics ? <span className="session-context-delegate-metrics">{metrics}</span> : null}
        </span>
      </span>
    </Button>
  </li>;
});

/**
 * Subagents are a live list rather than a preview: no All destination, every
 * delegate in one scroller that grows to five and a half rows.
 */
export const DelegateGroup = memo(function DelegateGroup({ delegates, visible, onOpen }: {
  delegates: readonly ContextDelegate[];
  visible: boolean;
  onOpen: (delegate: ContextDelegate) => void;
}) {
  const { t } = useTranslation();
  const hasRunning = visible && delegates.some(delegate => delegate.runningSince !== null || delegate.creating);
  const now = useClock(hasRunning);
  return <ContextGroupFrame title={t("settings.subagents")} icon={<IconBot size={14} />} className="session-context-delegates"
    aside={<span className="session-context-count"><span aria-hidden>{delegates.length}</span>
      <span className="sr-only">{t("chat.subagentCount", { count: delegates.length })}</span></span>}>
    {(id, expanded) => <ul id={id} className="session-context-roster session-context-delegate-list" hidden={!expanded}>
      {expanded && delegates.map(delegate => {
        const live = delegate.runningSince !== null || delegate.creating;
        return <DelegateRow key={delegate.id} delegate={delegate} now={live ? now : 0} onOpen={onOpen} />;
      })}
    </ul>}
  </ContextGroupFrame>;
});
