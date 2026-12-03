import { useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { SessionSummary } from "@pi-desktop/shared";
import { IconDiff, IconListChecks, IconPlug } from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import { useTranscriptView } from "../../../hooks/use-transcript-view";
import { reviewFilePathLabel } from "../../../lib/review-history";
import { requestReviewFocus } from "../../../lib/review-focus-request";
import { toolWorkPanelTab } from "../../../lib/work-panel-tabs";
import { runContextCardAction, type ContextCardGroup } from "../../../plugins/context-cards/api";
import { useAppStore } from "../../../stores/app-store";
import { CollaborationGroup, isCollaborationGroup } from "./CollaborationGroup";
import { ContextCardSurface } from "./ContextCardSurface";
import { ContextReadError } from "./ContextDialog";
import { ContextGroup, type Group } from "./ContextGroup";
import { ContextGroupDialog } from "./ContextGroupDialog";
import { DelegateGroup } from "./DelegateGroup";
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
  const [list, setList] = useState<string | null>(null);
  useEffect(() => { if (!visible) setList(null); }, [visible]);
  const { messages } = useTranscriptView(session.id);
  const running = useAppStore(state => !!state.runningSessions[session.id]);
  const { git, files, contributed, grantsCurrent, delegates, ready, failed, retry } = useSessionContext(session, messages, running, visible);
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
  const contributedGroups: Group[] = [];
  const collaborations: ContextCardGroup[] = [];
  for (const group of contributed ?? []) {
    if (!group.items.length || actions.current.get(group) === "failed") continue;
    if (isCollaborationGroup(group)) {
      collaborations.push(group);
      continue;
    }
    const key = JSON.stringify([group.pluginId, group.id]);
    contributedGroups.push({ id: key, title: group.title, icon: <IconPlug size={14} />, source: group.pluginId,
      previewCount: group.previewCount, busy: !grantsCurrent || actions.current.get(group) === "pending",
      // A declared group action is the plugin's own complete destination, so
      // All goes there; groups without one keep the host's data-only list.
      ...(group.onAction
        ? { moreLabel: t("chat.contextCard.allAction"), onMore: () => void run(group) }
        : { onMore: () => openList(key) }),
      rows: group.items.map(item => ({ id: item.id, title: item.title, detail: item.detail,
        meta: item.status && (item.status === "idle" ? t("sessionCollaboration.statusIdle") : t(`chat.subagentStatus.${item.status}`)),
        onSelect: item.onSelect ? () => void run(group, item.id) : undefined })),
    });
  }

  const branch = git?.branch || (git?.head ? t("chat.contextCard.detached") : undefined);
  const empty = !changes && !delegates.length && !contributedGroups.length && !collaborations.length;
  return <><ContextCardSurface id={id} trigger={trigger} branch={branch} onClose={onClose}
    hidden={!visible} focusOnOpen={focusOnOpen}>
    {changes && <ContextGroup group={changes} />}
    {delegates.length > 0 && <DelegateGroup delegates={delegates} visible={visible}
      onOpen={item => showPanel(() => useAppStore.getState().openSubagentTab(item.id, item.agent || undefined))} />}
    {collaborations.map(group => <CollaborationGroup key={group.id} group={group}
      busy={!grantsCurrent || actions.current.get(group) === "pending"} onSelect={item => void run(group, item)} />)}
    {contributedGroups.map(group => <ContextGroup key={group.id} group={group} />)}
    {failed && <ContextReadError onRetry={retry} />}
    {empty && !branch && !failed && <p role="status" className="session-context-note">{t("chat.contextCard.empty")}</p>}
  </ContextCardSurface>
    {list !== null && <ContextGroupDialog group={contributedGroups.find(group => group.id === list)}
      sessionTitle={session.title} onClose={() => setList(null)} />}
  </>;
}
