import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { SessionSummary } from "@pi-desktop/shared";
import { IconDiff, IconListChecks, IconPlug } from "../../../components/icons";
import { TodoTimeline } from "../../../components/TodoTimeline";
import { TooltipButton } from "../../../components/ui";
import { selectTranscriptView } from "../../../hooks/use-transcript-view";
import { reviewFilePathLabel } from "../../../lib/review-history";
import { requestReviewFocus } from "../../../lib/review-focus-request";
import { toolWorkPanelTab } from "../../../lib/work-panel-tabs";
import { runContextCardAction, type ContextCardGroup } from "../../../plugins/context-cards/api";
import { useAppStore } from "../../../stores/app-store";
import { ContextCardSurface } from "./ContextCardSurface";
import { ContextReadError } from "./ContextDialog";
import { ContextGroup, ContextGroupFrame, type Group } from "./ContextGroup";
import { ContextGroupDialog } from "./ContextGroupDialog";
import { DelegateGroup } from "./DelegateGroup";
import { InlineContextGroup, isOfficialCollaborationGroup } from "./InlineContextGroup";
import { useContextPane } from "./context-pane";
import { stableContextRows } from "./context-rows";
import { canAutoRevealContext, cardGroupKey, forgetManualClose, hasManualClose, hasNewContext, rememberManualClose, type RevealSnapshot } from "./context-visibility";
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

function OwnedToggle({ session, pane }: { session: SessionSummary; pane: HTMLElement }) {
  const { t } = useTranslation();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<"closed" | "auto" | "manual">("closed");
  const [unread, setUnread] = useState(false);
  // A previous session switch already applied a user close; honor it on mount.
  const autoHandled = useRef(hasManualClose(session.id));
  const previous = useRef<RevealSnapshot | undefined>(undefined);
  const hintsSeen = useRef<readonly { pluginId: string; id: string }[] | undefined>(undefined);
  // Delegates read the pane's reading range. Keep that range's reference while
  // only rows the card never reads change, as a streaming reply does.
  const messages = useAppStore(useMemo(() => stableContextRows(
    (state: ReturnType<typeof useAppStore.getState>) => selectTranscriptView(state, session.id)), [session.id]));
  const running = useAppStore(state => !!state.runningSessions[session.id]);
  const todos = useAppStore(state => state.sessionTodos[session.id]?.todos);
  const context = useSessionContext(session, messages, running);
  const { files, contributed, delegates, ready, failed, hints, reviewRevision } = context;
  // Todos count as viewable content when the card is opened, but are deliberately
  // excluded from RevealSnapshot / hasNewContext so TodoWrite never auto-pops the card.
  const hasContent = !!(todos?.length || files?.files.length || delegates.length || contributed?.some(group => group.items.length));
  const close = useCallback((restore: boolean) => {
    autoHandled.current = true;
    rememberManualClose(session.id);
    setMode("closed");
    if (restore) trigger.current?.focus({ preventScroll: true });
  }, [session.id]);
  useLayoutEffect(() => {
    if (!ready || reviewRevision === undefined) return;
    const freshHints = hintsSeen.current !== hints ? hints ?? [] : [];
    hintsSeen.current = hints;
    const next: RevealSnapshot = {
      fileKeys: files?.files.flatMap(file => file.snapshotIds) ?? previous.current?.fileKeys ?? [],
      fileRevision: files ? reviewRevision : previous.current?.fileRevision ?? reviewRevision,
      pluginKeys: contributed ? new Map(contributed.map(group => [cardGroupKey(group.pluginId, group.id), group.items.map(item => item.id)])) : previous.current?.pluginKeys ?? new Map(),
      hintedGroups: freshHints,
    };
    const added = previous.current && hasNewContext(previous.current, next);
    previous.current = next;
    if (!hasContent) { setMode("closed"); setUnread(false); return; }
    if (!added || mode !== "closed") return;
    if (!autoHandled.current && canAutoRevealContext(document)) setMode("auto");
    else setUnread(true);
    autoHandled.current = true;
  }, [ready, files, contributed, hasContent, hints, reviewRevision, mode]);
  // An error is not content and cannot pop a card. Keep explicit retry available.
  if (!hasContent && !failed) return null;
  const visible = mode !== "closed" && (hasContent || (!!failed && mode === "manual"));
  return <>
    <TooltipButton ref={trigger} type="button" className="ct-icon-btn session-context-toggle" tooltip={t("chat.contextCard.title")}
      data-new-content={unread || undefined} aria-expanded={visible} aria-controls={visible ? id : undefined} aria-haspopup="dialog"
      onClick={() => { if (visible) close(true); else { forgetManualClose(session.id); setUnread(false); setMode("manual"); } }}><IconListChecks size={15} /></TooltipButton>
    {createPortal(<SessionContextCard session={session} id={id} trigger={trigger} visible={visible}
      context={context} focusOnOpen={mode === "manual"} onClose={close} />, pane)}
  </>;
}

function SessionContextCard({ session, id, trigger, visible, focusOnOpen, onClose, context }: {
  session: SessionSummary; id: string; trigger: RefObject<HTMLButtonElement | null>;
  visible: boolean; focusOnOpen: boolean; onClose: (restore: boolean) => void;
  context: ReturnType<typeof useSessionContext>;
}) {
  const { t } = useTranslation();
  const [list, setList] = useState<string | null>(null);
  useEffect(() => { if (!visible) setList(null); }, [visible]);
  const todos = useAppStore(state => state.sessionTodos[session.id]?.todos);
  const running = useAppStore(state => !!state.runningSessions[session.id]);
  const { git, files, contributed, grantsCurrent, delegates, ready, failed, retry } = context;
  const mounted = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const active = () => {
    const owner = eligibleSession(useAppStore.getState());
    return mounted.current && supportsSessionContext(owner) && owner.id === session.id && useContextPane.getState().pane?.sessionId === session.id;
  };
  const showPanel = (action: () => void) => {
    if (!active()) return;
    setList(null);
    action();
  };
  const openList = (key: string) => { if (active()) setList(key); };
  const openReview = (snapshotIds?: string[]) => {
    if (!active()) return;
    setList(null);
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

  const changes: Group | undefined = files?.files.length ? {
    id: "changes", title: t("chat.contextCard.changes"), icon: <IconDiff size={14} />,
    total: files.total, onMore: () => openReview(),
    rows: files.files.map(file => ({ id: file.id, title: reviewFilePathLabel(file.path), description: file.root,
      hint: [file.root, file.path].filter(Boolean).join(" · "),
      meta: <span className="diff-counts" aria-label={t("chat.reviewChangeCounts", file)}><span className="diff-count-add">+{file.additions}</span> <span className="diff-count-del">−{file.deletions}</span></span>,
      onSelect: () => openReview(file.snapshotIds) })),
  } : undefined;
  const previews = new Map<string, Group>();
  const contributedGroups = (contributed ?? []).flatMap(group => {
    if (!group.items.length || actions.current.get(group) === "failed") return [];
    const key = JSON.stringify([group.pluginId, group.id]);
    const busy = !grantsCurrent || actions.current.get(group) === "pending";
    if (group.layout === "inlineList" || isOfficialCollaborationGroup(group)) {
      return [<InlineContextGroup key={key} group={group} busy={busy} onAction={item => void run(group, item)} />];
    }
    const preview: Group = { id: key, title: group.title, icon: <IconPlug size={14} />, source: group.pluginId,
      previewCount: group.previewCount, busy,
      // A declared group action is the plugin's own complete destination, so
      // All goes there; groups without one keep the host's data-only list.
      ...(group.onAction
        ? { moreLabel: t("chat.contextCard.allAction"), onMore: () => void run(group) }
        : { onMore: () => openList(key) }),
      rows: group.items.map(item => ({ id: item.id, title: item.title, detail: item.detail,
        meta: item.status && (item.status === "idle" ? t("sessionCollaboration.statusIdle") : t(`chat.subagentStatus.${item.status}`)),
        onSelect: item.onSelect ? () => void run(group, item.id) : undefined })),
    };
    previews.set(key, preview);
    return [<ContextGroup key={key} group={preview} />];
  });

  const branch = git?.branch || (git?.head ? t("chat.contextCard.detached") : undefined);
  const hasTodos = Boolean(todos && todos.length > 0);
  const todoDone = todos ? todos.filter((item) => item.status === "completed").length : 0;
  const todoCancelled = todos ? todos.filter((item) => item.status === "cancelled").length : 0;
  const todoTotal = todos ? Math.max(0, todos.length - todoCancelled) : 0;
  const empty = !hasTodos && !changes && !delegates.length && !contributedGroups.length;
  return <><ContextCardSurface id={id} trigger={trigger} branch={branch} onClose={onClose}
    hidden={!visible} focusOnOpen={focusOnOpen}>
    {hasTodos && todos ? (
      <ContextGroupFrame
        title={t("taskDock.tabTodo")}
        icon={<IconListChecks size={14} />}
        className="session-context-todos"
        aside={<span className="session-context-count">{`${todoDone}/${todoTotal}`}</span>}
      >
        {(groupId, expanded) => (
          <div id={groupId} className="session-context-todo-body" hidden={!expanded}>
            {expanded ? <TodoTimeline todos={todos} animate={running && visible} compact /> : null}
          </div>
        )}
      </ContextGroupFrame>
    ) : null}
    {changes && <ContextGroup group={changes} />}
    {delegates.length > 0 && <DelegateGroup delegates={delegates} visible={visible}
      onOpen={item => showPanel(() => useAppStore.getState().openSubagentTab(item.id, item.agent || undefined))} />}
    {contributedGroups}
    {failed && <ContextReadError onRetry={retry} />}
    {empty && !branch && !failed && <p role="status" className="session-context-note">{t("chat.contextCard.empty")}</p>}
  </ContextCardSurface>
    {list !== null && <ContextGroupDialog group={previews.get(list)}
      sessionTitle={session.title} onClose={() => setList(null)} />}
  </>;
}
