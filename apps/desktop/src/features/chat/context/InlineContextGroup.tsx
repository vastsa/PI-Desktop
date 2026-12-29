import { memo, useMemo, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import type { ContextCardGroup } from "@pi-desktop/shared";
import { IconActivity, IconArrowUpRight, IconBranch, IconCheck, IconDiff, IconKey, IconListChecks, IconPlug, IconX } from "../../../components/icons";
import { Badge, Button, TooltipButton } from "../../../components/ui";
import { useAppStore } from "../../../stores/app-store";
import { ContextGroupFrame } from "./ContextGroup";

type Item = ContextCardGroup["items"][number];
type RowStyle = NonNullable<ContextCardGroup["rowStyle"]>;
type GroupProps = { group: ContextCardGroup; busy: boolean; visible: boolean; onAction: (id?: string) => void };

const styleIcons = {
  compact: IconPlug, collaboration: IconBranch, fileChange: IconDiff,
  activity: IconActivity, checklist: IconListChecks, keyValue: IconKey,
} satisfies Record<RowStyle, typeof IconPlug>;

export function isOfficialCollaborationGroup(group: ContextCardGroup) {
  return group.pluginId === "pi.session-orchestrator" && group.id === "collaborators";
}

export const InlineContextGroup = memo(function InlineContextGroup(props: GroupProps) {
  if (!isOfficialCollaborationGroup(props.group)) return <InlineGroup {...props} />;
  // Avoid subscribing to global runningSessions / pendingPermissions while the card is hidden.
  return props.visible ? <OfficialCollaborationGroup {...props} /> : <InlineGroup {...props} official />;
});

/** Only the official roster's item IDs are interpreted as host session IDs. */
const OfficialCollaborationGroup = memo(function OfficialCollaborationGroup(props: GroupProps) {
  const running = useAppStore(state => state.runningSessions);
  const pending = useAppStore(state => state.pendingPermissions);
  const statusOf = useMemo(
    () => (item: Item) => pending[item.id]?.length ? "waiting_permission" : running[item.id] === true ? "running"
      : running[item.id] === false && item.status === "running" ? undefined : item.status,
    [running, pending],
  );
  return <InlineGroup {...props} official statusOf={statusOf} />;
});

const InlineGroup = memo(function InlineGroup({ group, busy, onAction, official, statusOf }: GroupProps & {
  official?: boolean;
  statusOf?: (item: Item) => Item["status"];
}) {
  const { t } = useTranslation();
  const listStyle: CSSProperties & { "--context-visible-rows"?: number } = useMemo(
    () => ({ "--context-visible-rows": group.maxVisibleRows }),
    [group.maxVisibleRows],
  );
  const rowStyle = group.rowStyle ?? (official ? "collaboration" : "compact");
  const GroupIcon = styleIcons[rowStyle];
  const rows = useMemo(() => {
    const resolveStatus = statusOf ?? ((item: Item) => item.status);
    return group.items
      .map(item => ({ item, status: resolveStatus(item) }))
      .sort((a, b) => Number(b.status === "running") - Number(a.status === "running"));
  }, [group.items, statusOf]);

  return <ContextGroupFrame title={group.title} icon={<GroupIcon size={14} />}
    aside={official || group.onAction ? <div className="session-context-inline-aside">
      {official && <span className="session-context-count"><span aria-hidden>{rows.length}</span>
        <span className="sr-only">{t("project.sessionsCount", { count: rows.length })}</span></span>}
      {group.onAction && <TooltipButton type="button" className="session-context-open"
        tooltip={t("chat.contextCard.openGroup", { group: group.title })} disabled={busy} onClick={() => onAction()}>
        <IconArrowUpRight size={13} aria-hidden />
      </TooltipButton>}
    </div> : undefined}>
    {(id, expanded) => <ul id={id} className="session-context-roster session-context-inline-list" data-row-style={rowStyle}
      style={listStyle} hidden={!expanded}>
      {expanded && rows.map(({ item, status }) => <InlineRow key={item.id} item={item} status={status}
        rowStyle={rowStyle} busy={busy} onAction={onAction} />)}
    </ul>}
  </ContextGroupFrame>;
});

const InlineRow = memo(function InlineRow({ item, status, rowStyle, busy, onAction }: {
  item: Item; status: Item["status"]; rowStyle: RowStyle; busy: boolean; onAction: GroupProps["onAction"];
}) {
  const { t } = useTranslation();
  const collaboration = rowStyle === "collaboration";
  const statusLabel = status === "waiting_permission" ? t("sessionCollaboration.statusPermission")
    : status === "idle" ? t("sessionCollaboration.statusIdle")
      : status ? t(`chat.subagentStatus.${status}`) : undefined;
  const tone = status === "failed" ? "error" : status === "waiting_permission" ? "warning"
    : status === "running" ? "success" : "neutral";
  const content = <>
    {collaboration && <span className="session-context-collaboration-icon" aria-hidden><IconBranch size={14} /></span>}
    {rowStyle === "fileChange" && <IconDiff className="session-context-inline-file" size={14} aria-hidden />}
    {rowStyle === "activity" && <span className="session-context-inline-activity" aria-hidden />}
    {rowStyle === "checklist" && <span className="session-context-inline-check" aria-hidden>
      {status === "completed" ? <IconCheck size={11} /> : status === "failed" ? <IconX size={11} /> : null}
    </span>}
    <span className="session-context-inline-text">
      <span dir="auto">{item.title}</span>
      {item.detail && <small dir="auto" title={item.detail}>{item.detail}</small>}
    </span>
    {rowStyle === "fileChange" && (item.additions !== undefined || item.deletions !== undefined) && <span className="diff-counts" dir="ltr">
      {item.additions !== undefined && item.deletions !== undefined &&
        <span className="sr-only">{t("chat.reviewChangeCounts", { additions: item.additions, deletions: item.deletions })}</span>}
      {item.additions !== undefined && <span className="diff-count-add" aria-hidden={item.deletions !== undefined}>+{item.additions}</span>}
      {item.deletions !== undefined && <span className="diff-count-del" aria-hidden={item.additions !== undefined}>−{item.deletions}</span>}
    </span>}
    {(rowStyle === "keyValue" || rowStyle === "activity") && item.value !== undefined && <bdi className="session-context-inline-value" title={item.value}>{item.value}</bdi>}
    {statusLabel && (collaboration ? <Badge className="session-context-inline-status" tone={tone}><span title={statusLabel}>{statusLabel}</span></Badge>
      : <span className="session-context-inline-status" title={statusLabel}>{statusLabel}</span>)}
    {item.onSelect && <IconArrowUpRight className="session-context-inline-open" size={12} aria-hidden />}
  </>;
  return <li data-status={status}>
    {item.onSelect
      ? <Button variant="ghost" type="button" className="session-context-inline-row" title={item.title}
        disabled={busy} onClick={() => onAction(item.id)}>{content}</Button>
      : <div className="session-context-inline-row" title={item.title}>{content}</div>}
  </li>;
});
