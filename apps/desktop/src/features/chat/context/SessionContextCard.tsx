import { memo, useEffect, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SessionSummary, UiMessage } from "@pi-desktop/shared";
import { IconBot, IconBranch, IconClock, IconDiff, IconPlug } from "../../../components/icons";
import { reviewFilePathLabel } from "../../../lib/review-history";
import { requestReviewFocus } from "../../../lib/review-focus-request";
import { toolWorkPanelTab } from "../../../lib/work-panel-tabs";
import { runContextCardAction, type ContextCardGroup } from "../../../plugins/context-cards/api";
import { useAppStore } from "../../../stores/app-store";
import { ContextCardSurface } from "./ContextCardSurface";
import { ContextGroup, type Group } from "./ContextGroup";
import { GitContextDialog } from "./GitContextDialog";
import { supportsSessionContext, useSessionContext } from "./use-session-context";
import "../../../styles/session-context.css";

type Pane = { sessionId: string; messages: readonly UiMessage[]; running: boolean };

/** SessionPane only mounts this for the visible chat route. A cold switch may
 * still be painting the old transcript; don't query or operate on either id
 * until the visible pane and the store owner agree. */
export function SessionContextCard({ sessionId, ...pane }: Pane) {
  const session = useAppStore(state => state.activeSessionId === sessionId
    && (!state.selectingSessionId || state.selectingSessionId === sessionId)
    ? state.sessions.find(item => item.id === sessionId) : undefined);
  return supportsSessionContext(session) ? <ActiveContext key={sessionId} session={session} {...pane} /> : null;
}

function ActiveContext({ session, messages, running }: Omit<Pane, "sessionId"> & { session: SessionSummary }) {
  const { i18n } = useTranslation();
  const context = useSessionContext(session, messages, running, i18n.language);
  return <ContextNavigation session={session} {...context} />;
}

// A streaming assistant paragraph is not a change to hundreds of plugin rows.
const ContextNavigation = memo(function ContextNavigation({ session, git, files, delegates, contributed }:
  { session: SessionSummary } & ReturnType<typeof useSessionContext>) {
  const { t } = useTranslation();
  const [gitView, setGitView] = useState<{ source: NonNullable<typeof git>; hash: string | null } | null>(null);
  // Read generations own their action state. Dropping a generation also drops
  // its busy/error state without retaining stale plugin payloads.
  const actions = useRef(new WeakMap<ContextCardGroup, "pending" | "failed">());
  const [, repaintActions] = useReducer((value: number) => value + 1, 0);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const stillActive = () => {
    const state = useAppStore.getState();
    return mounted.current && state.activeSessionId === session.id && (!state.selectingSessionId || state.selectingSessionId === session.id)
      && supportsSessionContext(state.sessions.find(item => item.id === session.id));
  };
  const run = async (group: ContextCardGroup, item?: string) => {
    if (actions.current.has(group) || !stillActive()) return;
    actions.current.set(group, "pending");
    repaintActions();
    try {
      await runContextCardAction(session.id, group, item);
      actions.current.delete(group);
    } catch {
      actions.current.set(group, "failed");
      if (stillActive()) useAppStore.getState().showToast(t("chat.contextCard.actionFailed"), { variant: "error" });
    } finally { if (mounted.current) repaintActions(); }
  };
  const groups: Group[] = [];
  if (git && (git.branch || git.head)) groups.push({
    id: "branch", title: t("chat.contextCard.branch"), icon: <IconBranch size={14} />,
    rows: [{ id: "head", title: git.branch || t("chat.contextCard.detached"), meta: git.head && <code>{git.head.slice(0, 7)}</code>,
      onSelect: () => setGitView({ source: git, hash: null }) }],
  });
  if (git?.commits.length) groups.push({
    id: "history", title: t("chat.contextCard.history"), icon: <IconClock size={14} />, truncated: git.truncated,
    rows: git.commits.map(commit => ({ id: commit.hash, title: commit.subject || commit.hash,
      meta: <code>{commit.hash.slice(0, 7)}</code>, onSelect: () => setGitView({ source: git, hash: commit.hash }) })),
  });
  const openReview = (snapshotIds: string[], expand: boolean) => {
    requestReviewFocus(snapshotIds, { sessionId: session.id, expand });
    useAppStore.getState().openWorkPanelTabForSession(session.id, toolWorkPanelTab("review"));
  };
  if (files?.files.length) groups.push({
    id: "changes", title: t("chat.contextCard.changes"), icon: <IconDiff size={14} />,
    total: files.total, onAction: files.total > files.files.length ? () => openReview(files.files[0].snapshotIds, false) : undefined,
    rows: files.files.map(file => ({ id: file.id, title: reviewFilePathLabel(file.path), hint: [file.root, file.path].filter(Boolean).join(" · "),
      meta: <span className="diff-counts" aria-label={t("chat.reviewChangeCounts", file)}><span className="diff-count-add">+{file.additions}</span> <span className="diff-count-del">−{file.deletions}</span></span>,
      onSelect: () => openReview(file.snapshotIds, true) })),
  });
  if (delegates.length) groups.push({
    id: "delegates", title: t("settings.subagents"), icon: <IconBot size={14} />,
    rows: delegates.map(item => ({ id: item.id, title: item.agent || item.id, hint: item.id,
      meta: t(`chat.subagentStatus.${item.status}`), onSelect: () => useAppStore.getState().openSubagentTab(item.id, item.agent || undefined) })),
  });
  for (const group of contributed ?? []) {
    if (!group.items.length || actions.current.get(group) === "failed") continue;
    groups.push({ id: JSON.stringify([group.pluginId, group.id, group.generation]), title: group.title, icon: <IconPlug size={14} />,
      previewCount: group.previewCount, busy: actions.current.get(group) === "pending", onAction: group.onAction ? () => void run(group) : undefined,
      rows: group.items.map(item => ({ id: item.id, title: item.title, detail: item.detail,
        meta: item.status && (item.status === "idle" ? t("sessionCollaboration.statusIdle") : t(`chat.subagentStatus.${item.status}`)),
        onSelect: item.onSelect ? () => void run(group, item.id) : undefined })),
    });
  }
  if (!groups.length) return null;
  return <>
    <ContextCardSurface>{leave => groups.map(group => <ContextGroup key={group.id} group={group} onNavigate={action => {
      if (stillActive()) { leave(); action(); }
    }} />)}</ContextCardSurface>
    {gitView && gitView.source === git && <GitContextDialog git={git} initialHash={gitView.hash} onClose={() => setGitView(null)} />}
  </>;
});
