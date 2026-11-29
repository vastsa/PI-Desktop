import { useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { SessionSummary } from "@pi-desktop/shared";
import { IconBot, IconClock, IconDiff, IconListChecks, IconPlug } from "../../../components/icons";
import { Badge, TooltipButton } from "../../../components/ui";
import { useTranscriptView } from "../../../hooks/use-transcript-view";
import { reviewFilePathLabel } from "../../../lib/review-history";
import { requestReviewFocus } from "../../../lib/review-focus-request";
import type { SessionGitContext } from "../../../lib/session-git-context";
import { fileWorkPanelTab, hasPluginView, FILE_MANAGER_PLUGIN_TAB, toolWorkPanelTab } from "../../../lib/work-panel-tabs";
import { commitFileTab } from "./commit-file-tab";
import { runContextCardAction, type ContextCardGroup } from "../../../plugins/context-cards/api";
import { useAppStore } from "../../../stores/app-store";
import { ContextCardSurface } from "./ContextCardSurface";
import { ContextReadError } from "./ContextDialog";
import { ContextGroup, type Group } from "./ContextGroup";
import { ContextGroupDialog } from "./ContextGroupDialog";
import { GitContextDialog } from "./GitContextDialog";
import { useContextPane } from "./context-pane";
import { supportsSessionContext, useSessionContext } from "./use-session-context";
import "../../../styles/session-context.css";

const eligibleSession = (state: ReturnType<typeof useAppStore.getState>) =>
  (!state.selectingSessionId || state.selectingSessionId === state.activeSessionId)
    ? state.sessions.find(item => item.id === state.activeSessionId) : undefined;

export function SessionContextToggle() {
  const pane = useContextPane(state => state.pane);
  const session = useAppStore(eligibleSession);
  const workspace = useAppStore(state => state.workspace?.path);
  const { i18n } = useTranslation();
  return supportsSessionContext(session) && pane?.sessionId === session.id
    ? <OwnedToggle key={JSON.stringify([session.id, session.projectPath, workspace, i18n.language])} session={session} pane={pane.element} /> : null;
}

type Detail = { kind: "git"; git: SessionGitContext; hash: string | null } | { kind: "list"; id: string };
function OwnedToggle({ session, pane }: { session: SessionSummary; pane: HTMLElement }) {
  const { t } = useTranslation();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const defaultOpen = useAppStore(state => state.settings?.sessionContextDefaultOpen !== false);
  const [entryDefaultOpen] = useState(defaultOpen);
  const [manual, setManual] = useState<boolean | null>(null);
  const visible = manual ?? entryDefaultOpen;
  const close = useCallback((restore: boolean) => {
    setManual(false);
    if (restore) trigger.current?.focus({ preventScroll: true });
  }, []);
  const [visited, setVisited] = useState(false);
  if (visible && !visited) setVisited(true);
  return <>
    <TooltipButton ref={trigger} type="button" className="ct-icon-btn session-context-toggle" tooltip={t("chat.contextCard.title")}
      aria-expanded={visible} aria-controls={visible ? id : undefined} aria-haspopup="dialog"
      onClick={() => visible ? close(true) : setManual(true)}><IconListChecks size={15} /></TooltipButton>
    {(visible || visited) && createPortal(<SessionContextCard session={session} id={id} trigger={trigger} visible={visible}
      focusOnOpen={manual === true} onClose={close} />, pane)}
  </>;
}

function SessionContextCard({ session, id, trigger, visible, focusOnOpen, onClose }: {
  session: SessionSummary; id: string; trigger: RefObject<HTMLButtonElement | null>;
  visible: boolean; focusOnOpen: boolean; onClose: (restore: boolean) => void;
}) {
  const { t } = useTranslation();
  const [detail, setDetail] = useState<Detail | null>(null);
  useEffect(() => { if (!visible) setDetail(null); }, [visible]);
  const { messages } = useTranscriptView(session.id);
  const running = useAppStore(state => !!state.runningSessions[session.id]);
  const { git, files, contributed, grantsCurrent, delegates, ready, failed, retry } = useSessionContext(session, messages, running, visible);
  const mounted = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const latestDetail = useRef(detail);
  const locateSequence = useRef(0);
  useLayoutEffect(() => { latestDetail.current = visible ? detail : null; }, [visible, detail]);
  const active = () => {
    const owner = eligibleSession(useAppStore.getState());
    return mounted.current && supportsSessionContext(owner) && owner.id === session.id && useContextPane.getState().pane?.sessionId === session.id;
  };
  const showPanel = (action: () => void) => {
    if (!active()) return;
    setDetail(null);
    action();
  };
  const open = (next: Detail) => { if (active()) setDetail(next); };
  const openHistory = (hash: string | null) => { if (git) open({ kind: "git", git, hash }); };
  const openReview = (snapshotIds?: string[]) => {
    if (!active()) return;
    setDetail(null);
    if (snapshotIds) requestReviewFocus(snapshotIds, { sessionId: session.id, expand: true });
    useAppStore.getState().openWorkPanelTabForSession(session.id, toolWorkPanelTab("review"));
  };

  // Only the currently displayed host generation can run its item/group action.
  const actions = useRef(new WeakMap<ContextCardGroup, "pending" | "failed">());
  const displayed = useRef(contributed);
  useLayoutEffect(() => { displayed.current = visible && grantsCurrent ? contributed : undefined; }, [visible, grantsCurrent, contributed]);
  const [, repaintActions] = useReducer((value: number) => value + 1, 0);
  const run = async (group: ContextCardGroup, item?: string) => {
    const current = () => active() && displayed.current?.includes(group);
    if (!current() || actions.current.has(group)) return;
    actions.current.set(group, "pending");
    repaintActions();
    try {
      await runContextCardAction(session.id, group, item);
      actions.current.delete(group);
    } catch {
      if (!current()) { actions.current.delete(group); return; }
      actions.current.set(group, "failed");
      useAppStore.getState().showToast(t("chat.contextCard.actionFailed"), { variant: "error" });
    } finally { if (current()) repaintActions(); }
  };
  if (!ready) return null;

  const groups: Group[] = [];
  if (git?.head && git.commits.length) groups.push({
    id: "history", title: t("chat.contextCard.history"), icon: <IconClock size={14} />, hasMore: git.truncated,
    onMore: () => openHistory(null), rows: git.commits.map(commit => ({ id: commit.hash, title: commit.subject,
      shortHash: commit.hash.slice(0, 8), onSelect: () => openHistory(commit.hash) })),
  });
  if (files?.files.length) groups.push({
    id: "changes", title: t("chat.contextCard.changes"), icon: <IconDiff size={14} />,
    total: files.total, onMore: () => openReview(),
    rows: files.files.map(file => ({ id: file.id, title: reviewFilePathLabel(file.path), description: file.root,
      hint: [file.root, file.path].filter(Boolean).join(" · "),
      meta: <span className="diff-counts" aria-label={t("chat.reviewChangeCounts", file)}><span className="diff-count-add">+{file.additions}</span> <span className="diff-count-del">−{file.deletions}</span></span>,
      onSelect: () => openReview(file.snapshotIds) })),
  });
  if (delegates.length) {
    const statusCounts = new Map<(typeof delegates)[number]["status"], number>();
    for (const delegate of delegates) statusCounts.set(delegate.status, (statusCounts.get(delegate.status) ?? 0) + 1);
    groups.push({
      id: "delegates", title: t("settings.subagents"), icon: <IconBot size={14} />, total: delegates.length,
      summary: <div className="session-context-statuses" aria-label={t("settings.subagents")}>
        <span className="session-context-status-total">{t("chat.subagentCount", { count: delegates.length })}</span>
        {[...statusCounts].map(([status, count]) => <Badge key={status} className={`session-context-status-${status}`}
          tone={status === "completed" ? "success" : status === "failed" || status === "denied" ? "error" : status === "timed_out" ? "warning" : "neutral"}>
          {t(`chat.subagentStatus.${status}`)} · {count}</Badge>)}
      </div>,
      onMore: () => open({ kind: "list", id: "delegates" }),
      rows: delegates.map(item => ({ id: item.id, title: item.agent || item.id, hint: item.id,
        description: [item.task, item.model].filter(Boolean).join("\n"), meta: t(`chat.subagentStatus.${item.status}`),
        onSelect: () => showPanel(() => useAppStore.getState().openSubagentTab(item.id, item.agent || undefined)) })),
    });
  }
  for (const group of contributed ?? []) {
    if (!group.items.length || actions.current.get(group) === "failed") continue;
    const key = JSON.stringify([group.pluginId, group.id]);
    groups.push({ id: key, title: group.title, icon: <IconPlug size={14} />, source: group.pluginId,
      previewCount: group.previewCount, busy: !grantsCurrent || actions.current.get(group) === "pending",
      onMore: () => open({ kind: "list", id: key }),
      action: group.onAction ? { label: t("chat.contextCard.openGroup", { group: group.title }), run: () => void run(group) } : undefined,
      rows: group.items.map(item => ({ id: item.id, title: item.title, detail: item.detail,
        meta: item.status && (item.status === "idle" ? t("sessionCollaboration.statusIdle") : t(`chat.subagentStatus.${item.status}`)),
        onSelect: item.onSelect ? () => void run(group, item.id) : undefined })),
    });
  }

  const branch = git?.branch || (git?.head ? t("chat.contextCard.detached") : undefined);
  return <><ContextCardSurface id={id} trigger={trigger} branch={branch} onBranch={() => openHistory(null)} onClose={onClose}
    hidden={!visible} focusOnOpen={focusOnOpen}>
    {groups.map(group => <ContextGroup key={group.id} group={group} />)}
    {failed && <ContextReadError onRetry={retry} />}
    {!groups.length && !branch && !failed && <p role="status" className="session-context-note">{t("chat.contextCard.empty")}</p>}
  </ContextCardSurface>
    {detail?.kind === "git" && <GitContextDialog sessionId={session.id} git={detail.git} initialHash={detail.hash}
      onLocate={async path => {
        const request = ++locateSequence.current;
        const current = () => active() && latestDetail.current === detail && locateSequence.current === request;
        try {
          const tab = await commitFileTab(session, path, useAppStore.getState().pluginViews);
          if (!current()) return;
          const state = useAppStore.getState();
          showPanel(() => state.openWorkPanelTabForSession(session.id,
            tab.kind === "plugin" && !hasPluginView(state.pluginViews, FILE_MANAGER_PLUGIN_TAB) ? fileWorkPanelTab(path) : tab));
        } catch { if (current()) useAppStore.getState().showToast(t("panel.review.openError"), { variant: "error" }); }
      }} onClose={() => setDetail(null)} />}
    {detail?.kind === "list" && <ContextGroupDialog group={groups.find(group => group.id === detail.id)}
      sessionTitle={session.title} onClose={() => setDetail(null)} />}
  </>;
}
