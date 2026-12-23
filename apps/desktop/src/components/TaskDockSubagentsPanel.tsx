import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SubagentLiveSummary } from "@pi-desktop/shared";
import { isSubagentRunning, liveSubagentOutcome } from "../lib/subagent-live";
import { Button } from "./ui";
import { SubagentAvatar } from "./SubagentAvatar";

/** Flat full-bleed subagent rows; clicking opens/focuses the right-side WorkPanel. */
export function SubagentsPanel({
  listId,
  hidden,
  subagents,
  activeWorkPanelTabId,
  stoppingIds,
  onOpen,
  onStop,
  formatElapsed,
  tabbed = true,
  label,
}: {
  listId: string;
  hidden?: boolean;
  subagents: readonly SubagentLiveSummary[];
  activeWorkPanelTabId: string | null;
  stoppingIds: ReadonlySet<string>;
  onOpen: (item: SubagentLiveSummary) => void;
  onStop: (delegationId: string) => void;
  formatElapsed: (ms: number) => string;
  tabbed?: boolean;
  label?: string;
}) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  const hasRunning = subagents.some(isSubagentRunning);

  useEffect(() => {
    if (!hasRunning) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [hasRunning]);

  return (
    <div
      id={listId}
      className="dock-panel"
      role={tabbed ? "tabpanel" : "region"}
      aria-labelledby={tabbed ? `${listId}-tab` : undefined}
      aria-label={tabbed ? undefined : label}
      hidden={hidden}
    >
      <div className="task-list" role="list">
        {subagents.map((item) => {
          const status = liveSubagentOutcome(item);
          const running = status === "running";
          const stopping = stoppingIds.has(item.delegationId);
          const isSelected = activeWorkPanelTabId === `subagent:${item.delegationId}`;
          const elapsed = Math.max(0, (item.completedAt ?? now) - item.startedAt);
          const meta = [
            item.modelId || null,
            running && item.activeTool ? item.activeTool : t(`chat.subagentStatus.${status}`),
            status !== "unconfirmed" && formatElapsed(elapsed),
          ]
            .filter(Boolean)
            .join(" \u00b7 ");

          return (
            <div
              key={item.delegationId}
              className={`task-row dock-subagent-row${isSelected ? " is-selected" : ""}`}
              data-state={status}
              role="listitem"
            >
              <div className="task-band">
                <div
                  className="dock-subagent-main task-main"
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpen(item)}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onOpen(item);
                    }
                  }}
                >
                  <SubagentAvatar status={status} size="sm" />
                  <span className="dock-subagent-name" dir="auto">
                    {item.agentName}
                  </span>
                  <span className="task-meta">{meta}</span>
                </div>
                {running ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="task-action is-stop"
                    onClick={() => onStop(item.delegationId)}
                    disabled={stopping}
                  >
                    {stopping ? t("backgroundTasks.stopping") : t("backgroundTasks.stop")}
                  </Button>
                ) : null}
              </div>
              {item.issue ? <div className="dock-subagent-issue">
                {t(`chat.subagentIssue.${item.issue}`)}
                {item.deliveryErrorCode ? <> <code>{item.deliveryErrorCode}</code></> : null}
              </div> : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
