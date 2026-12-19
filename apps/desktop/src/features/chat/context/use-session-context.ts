import { useCallback, useEffect, useMemo, useState } from "react";
import { IPC, type SessionSummary, type UiMessage } from "@pi-desktop/shared";
import { createReviewHistoryRevision } from "../../../lib/review-history";
import { readSessionGitContext, readSessionContextFiles } from "../../../lib/session-git-context";
import { isRemoteSession, sessionAllows } from "../../../lib/remote-session-safety";
import { readContextCards } from "../../../plugins/context-cards/api";
import { useAppStore } from "../../../stores/app-store";
import { stableContextRows } from "./context-rows";
import { useLiveSubagentsPassive } from "../subagents/live-subagents-store";
import { contextDelegates } from "./session-delegates";
import { useWorktreeUi } from "../../worktree/worktree-ui-store";

type AppStoreState = ReturnType<typeof useAppStore.getState>;

/** A running tool has not changed files or the checkout yet; its end does. */
const settledTool = (row: UiMessage) => row.role === "tool" && row.toolStatus !== "running";

export function supportsSessionContext(session?: SessionSummary): session is SessionSummary {
  return !!session && !isRemoteSession(session) && session.source !== "pi-native" && !session.id.startsWith("native-pi:")
    && !session.remoteWorkspace && !session.projectPath?.startsWith("remote-project:")
    && sessionAllows(session, "canUseLocalTools") && sessionAllows(session, "canReadWorkspace");
}

/** A revision owns one lazy request, including while it is in flight. Starting
 * a new Review read must not invalidate an unchanged plugin action grant. */
function source<T>(name: string, read: () => Promise<T>) {
  let pending: Promise<{ value: T; failed: false } | { value: undefined; failed: true }> | undefined;
  return () => pending ??= read().then(value => ({ value, failed: false as const }), () => {
    console.warn(`Session context: ${name} unavailable`);
    return { value: undefined, failed: true as const };
  });
}

export function useSessionContext(session: SessionSummary, messages: readonly UiMessage[], running: boolean) {
  const id = session.id;
  // Streaming replies replace the transcript every frame without touching a
  // context row; keep the previous reference so they cost no render or rescan.
  const live = useAppStore(useMemo(() => stableContextRows((state: AppStoreState) => state.messages), []));
  const [focus, setFocus] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const plugins = useAppStore(state => state.plugins);
  const [hints, setHints] = useState<{ pluginId: string; id: string }[]>([]);
  const worktreeRevision = useWorktreeUi(state => state.behindRevision);
  useEffect(() => {
    const refresh = () => setFocus(n => n + 1);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  useEffect(() => window.piDesktop?.on(IPC.event.pluginContextCardsChanged, payload => {
    const changed = payload as { sessionId?: string; cards?: typeof hints } | null;
    if (changed?.sessionId === id && Array.isArray(changed.cards)) setHints(changed.cards);
  }), [id]);
  const revisionOf = useMemo(createReviewHistoryRevision, []);
  const reviewRevision = useMemo(() => revisionOf(live.filter(row => settledTool(row) &&
    (row.toolName === "Write" || row.toolName === "Edit" || row.toolName === "Bash"))), [live, revisionOf]);
  const shellRevision = useMemo(() => live.filter(row => settledTool(row) && row.toolName === "Bash")
    .map(row => `${row.id}:${row.toolStatus}`).join("|"), [live]);
  const git = useMemo(() => source("git", () => readSessionGitContext(id)), [id, attempt, focus, running, shellRevision, worktreeRevision, session.worktree?.status, session.worktree?.branch]);
  const files = useMemo(() => source("review", () => readSessionContextFiles(id)), [id, attempt, reviewRevision, running]);
  const cards = useMemo(() => source("plugins", () => readContextCards(id)), [id, attempt, plugins, running, focus, hints]);
  const read = useCallback(async () => {
    const [g, f, p] = await Promise.all([git(), files(), cards()]);
    return { git: g.value, files: f.value, contributed: p.value, failed: g.failed || f.failed || p.failed, plugins, cards, hints, reviewRevision };
  }, [git, files, cards, plugins, hints, reviewRevision]);
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof read>>>();
  useEffect(() => {
    let current = true;
    void read().then(next => { if (current) setSnapshot(next); });
    return () => { current = false; };
  }, [read]);
  const liveSubagents = useLiveSubagentsPassive(id);
  const liveDelegationIds = useMemo(() => {
    const runningIds = new Set<string>();
    for (const item of liveSubagents) {
      if (item.status === "running") runningIds.add(item.delegationId);
    }
    return runningIds.size > 0 ? runningIds : undefined;
  }, [liveSubagents]);
  const delegates = useMemo(
    () => contextDelegates(messages, running, liveDelegationIds),
    [messages, running, liveDelegationIds],
  );
  return { ...snapshot, delegates, ready: !!snapshot, retry: () => setAttempt(n => n + 1),
    // Revoked registrations disappear during render. For a same-authority
    // refresh keep the text, but never dispatch the now superseded grants.
    contributed: snapshot?.plugins === plugins ? snapshot.contributed : undefined,
    grantsCurrent: snapshot?.cards === cards };
}
