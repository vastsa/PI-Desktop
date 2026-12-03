import { useTranslation } from "react-i18next";
import type { ContextCardGroup } from "@pi-desktop/shared";
import { IconArrowUpRight, IconBranch } from "../../../components/icons";
import { Badge, Button } from "../../../components/ui";
import { useAppStore } from "../../../stores/app-store";
import { ContextGroupFrame } from "./ContextGroup";

export function isCollaborationGroup(group: ContextCardGroup) {
  // The official orchestrator already ships this group; keep its manifest
  // compatible and leave unrelated plugins' preview and All actions intact.
  return group.pluginId === "pi.session-orchestrator" && group.id === "collaborators";
}

export function CollaborationGroup({ group, busy, onSelect }: {
  group: ContextCardGroup;
  busy: boolean;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const running = useAppStore(state => state.runningSessions);
  const pending = useAppStore(state => state.pendingPermissions);
  const rows = group.items.map(item => {
    const status = pending[item.id]?.length ? "waiting_permission" : running[item.id] === true ? "running"
      : running[item.id] === false && item.status === "running" ? undefined : item.status;
    return { item, status };
  }).sort((a, b) => Number(b.status === "running") - Number(a.status === "running"));

  return <ContextGroupFrame title={group.title} icon={<IconBranch size={14} />} className="session-context-collaboration"
    aside={<span className="session-context-count"><span aria-hidden>{rows.length}</span>
      <span className="sr-only">{t("project.sessionsCount", { count: rows.length })}</span></span>}>
    {(id, expanded) => <ul id={id} className="session-context-roster" hidden={!expanded}>
      {expanded && rows.map(({ item, status }) => {
        const statusLabel = status === "waiting_permission" ? t("sessionCollaboration.statusPermission")
          : status === "idle" ? t("sessionCollaboration.statusIdle")
            : status ? t(`chat.subagentStatus.${status}`) : undefined;
        const tone = status === "failed" ? "error" : status === "waiting_permission" ? "warning"
          : status === "running" ? "success" : "neutral";
        const content = <>
          <span className="session-context-collaboration-icon" aria-hidden><IconBranch size={14} /></span>
          <span className="session-context-collaboration-text">
            <span dir="auto">{item.title}</span>
            {item.detail && <small dir="auto">{item.detail}</small>}
          </span>
          {statusLabel && <Badge className="session-context-collaboration-status" tone={tone}>{statusLabel}</Badge>}
          {item.onSelect && <IconArrowUpRight className="session-context-collaboration-open" size={12} aria-hidden />}
        </>;
        return <li key={item.id} data-status={status}>
          {item.onSelect
            ? <Button variant="ghost" type="button" className="session-context-collaboration-row" title={item.title}
              disabled={busy} onClick={() => onSelect(item.id)}>{content}</Button>
            : <div className="session-context-collaboration-row" title={item.title}>{content}</div>}
        </li>;
      })}
    </ul>}
  </ContextGroupFrame>;
}
