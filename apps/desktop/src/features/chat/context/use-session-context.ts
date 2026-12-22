import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IPC, type ContextCardGroup, type PluginSummary, type SessionSummary, type UiMessage } from "@pi-desktop/shared";
import { createReviewHistoryRevision } from "../../../lib/review-history";
import {
  readSessionContextFiles,
  readSessionGitContext,
  type SessionContextFiles,
  type SessionGitContext,
} from "../../../lib/session-git-context";
import { isRemoteSession, sessionAllows } from "../../../lib/remote-session-safety";
import { readContextCards } from "../../../plugins/context-cards/api";
import { useAppStore } from "../../../stores/app-store";
import { useLiveSubagentsPassive } from "../subagents/live-subagents-store";
import { useWorktreeUi } from "../../worktree/worktree-ui-store";
import { readCachedContext, writeCachedContext } from "./context-cache";
import { cardGroupKey } from "./context-visibility";
import { contextDelegates } from "./session-delegates";

/** A running tool has not changed files or the checkout yet; its end does. */
const settledTool = (row: UiMessage) => row.role === "tool" && row.toolStatus !== "running";
const FOCUS_REFRESH_COOLDOWN_MS = 8_000;

export function supportsSessionContext(session?: SessionSummary): session is SessionSummary {
  return !!session && !isRemoteSession(session) && session.source !== "pi-native" && !session.id.startsWith("native-pi:")
    && !session.remoteWorkspace && !session.projectPath?.startsWith("remote-project:")
    && sessionAllows(session, "canUseLocalTools") && sessionAllows(session, "canReadWorkspace");
}

function isContextCardPlugin(plugin: PluginSummary): boolean {
  const manifest = plugin as PluginSummary & {
    permissions?: readonly string[];
    grantedPermissions?: readonly string[];
    contributes?: { contextCards?: readonly unknown[] };
  };
  return Boolean(
    manifest.contributes?.contextCards?.length ||
    manifest.permissions?.includes("ui.contextCards") ||
    manifest.grantedPermissions?.includes("ui.contextCards"),
  );
}

/**
 * Narrow fingerprint for plugins that can contribute context cards. Unrelated
 * MCP / skill / subagent / other-plugin changes leave this key untouched so
 * they neither trigger redundant plugin IPC nor disrupt an open card.
 * When `plugins` is empty (e.g. minimal test fixtures), falls back to the array
 * identity so explicit refresh signals still work.
 */
function contextCardPluginsKey(plugins: readonly PluginSummary[]): string | readonly PluginSummary[] {
  if (plugins.length === 0) return plugins;
  return JSON.stringify(
    plugins
      .filter(isContextCardPlugin)
      .map(plugin => {
        const record = plugin as PluginSummary & { enabled?: boolean; status?: string; scope?: string; version?: string };
        return [record.id, record.version ?? "", record.enabled ?? true, record.status ?? "", record.scope ?? ""];
      })
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
}

function activeContextCardPluginIds(plugins: readonly PluginSummary[]): Set<string> | null {
  if (plugins.length === 0) return null;
  const active = new Set<string>();
  for (const plugin of plugins) {
    const record = plugin as PluginSummary & { enabled?: boolean; status?: string };
    if (record.enabled === false || record.status === "load_error") {
      continue;
    }
    active.add(plugin.id);
  }
  return active;
}

type Hint = { pluginId: string; id: string };

export function useSessionContext(
  session: SessionSummary,
  messages: readonly UiMessage[],
  running: boolean,
  visible: boolean,
  cacheKey: string,
) {
  const id = session.id;
  const plugins = useAppStore(state => state.plugins);
  const worktreeRevision = useWorktreeUi(state => state.behindRevision);
  const [focus, setFocus] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [hintSeq, setHintSeq] = useState(0);

  // Track turn completion (running: true -> false) so git/cards do not fire on turn start.
  const prevRunningRef = useRef(running);
  const [turnSettledCount, setTurnSettledCount] = useState(0);
  useEffect(() => {
    if (prevRunningRef.current && !running) {
      setTurnSettledCount(n => n + 1);
    }
    prevRunningRef.current = running;
  }, [running]);

  // Throttle window focus refreshes and skip them while collapsed.
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const lastFocusRefreshRef = useRef(0);
  useEffect(() => {
    const refresh = () => {
      if (!visibleRef.current) return;
      const now = Date.now();
      if (lastFocusRefreshRef.current > 0 && now - lastFocusRefreshRef.current < FOCUS_REFRESH_COOLDOWN_MS) return;
      lastFocusRefreshRef.current = now;
      setFocus(n => n + 1);
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  // Accumulate pending refresh hints until a successful plugin card read consumes them.
  const pendingHintsRef = useRef<Map<string, Hint>>(new Map());
  useEffect(() => window.piDesktop?.on(IPC.event.pluginContextCardsChanged, payload => {
    const changed = payload as { sessionId?: string; cards?: Hint[] } | null;
    if (changed?.sessionId !== id || !Array.isArray(changed.cards) || changed.cards.length === 0) return;
    for (const card of changed.cards) {
      if (card && typeof card.pluginId === "string" && typeof card.id === "string") {
        pendingHintsRef.current.set(cardGroupKey(card.pluginId, card.id), { pluginId: card.pluginId, id: card.id });
      }
    }
    setHintSeq(n => n + 1);
  }), [id]);

  // Review only records Write/Edit tool snapshots; exclude Bash so commands
  // never trigger redundant review.sessionFiles RPCs.
  const revisionOf = useMemo(createReviewHistoryRevision, []);
  const reviewRevision = useMemo(
    () => revisionOf(messages.filter(row => settledTool(row) && (row.toolName === "Write" || row.toolName === "Edit"))),
    [messages, revisionOf],
  );
  const shellRevision = useMemo(
    () => messages.filter(row => settledTool(row) && row.toolName === "Bash").map(row => `${row.id}:${row.toolStatus}`).join("|"),
    [messages],
  );
  const pluginsKey = useMemo(() => contextCardPluginsKey(plugins), [plugins]);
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

  // Hydrate display-only state from bounded per-session SWR cache (grantsCurrent stays false).
  const initialCache = useMemo(() => readCachedContext(id, cacheKey), [id, cacheKey]);
  const [filesLiveSettled, setFilesLiveSettled] = useState(false);

  const [gitState, setGitState] = useState<{ value: SessionGitContext | null | undefined; failed: boolean; settled: boolean }>(() => ({
    value: initialCache?.git,
    failed: false,
    settled: initialCache?.git !== undefined,
  }));
  const [filesState, setFilesState] = useState<{
    value: SessionContextFiles | null | undefined;
    failed: boolean;
    settled: boolean;
    revision: string | undefined;
  }>(() => ({
    value: initialCache?.files,
    failed: false,
    settled: initialCache?.files !== undefined,
    revision: initialCache?.files !== undefined ? reviewRevision : undefined,
  }));
  const [cardsState, setCardsState] = useState<{
    value: readonly ContextCardGroup[] | undefined;
    failed: boolean;
    settled: boolean;
    grantsCurrent: boolean;
    hints: readonly Hint[];
  }>(() => ({
    value: initialCache?.contributed,
    failed: false,
    settled: initialCache?.contributed !== undefined,
    grantsCurrent: false,
    hints: [],
  }));

  // 1. Git checkout context: only read when the card is visible (branch alone
  //    never shows the entry or triggers auto-reveal). Only record lastGitKeyRef
  //    after the read succeeds so closing mid-flight never poisons future opens.
  const gitKey = `${attempt}:${focus}:${turnSettledCount}:${shellRevision}:${worktreeRevision}:${session.worktree?.status ?? ""}:${session.worktree?.branch ?? ""}`;
  const lastGitKeyRef = useRef<string | null>(null);
  const gitSerialRef = useRef(0);
  useEffect(() => {
    if (!visible) return;
    if (lastGitKeyRef.current === gitKey && !gitState.failed) return;
    const serial = ++gitSerialRef.current;
    let current = true;
    void readSessionGitContext(id).then(
      value => {
        if (!current || gitSerialRef.current !== serial) return;
        lastGitKeyRef.current = gitKey;
        writeCachedContext(id, { key: cacheKey, git: value, gitFetchedAt: Date.now() });
        setGitState({ value, failed: false, settled: true });
      },
      () => {
        if (!current || gitSerialRef.current !== serial) return;
        console.warn("Session context: git unavailable");
        setGitState({ value: undefined, failed: true, settled: true });
      },
    );
    return () => { current = false; };
  }, [id, cacheKey, visible, gitKey]);

  // 2. Review session files: runs independently without blocking on git or plugins.
  const filesSerialRef = useRef(0);
  useEffect(() => {
    const serial = ++filesSerialRef.current;
    const requestedRevision = reviewRevision;
    let current = true;
    void readSessionContextFiles(id).then(
      value => {
        if (!current || filesSerialRef.current !== serial) return;
        writeCachedContext(id, { key: cacheKey, files: value, filesFetchedAt: Date.now() });
        setFilesState({ value, failed: false, settled: true, revision: requestedRevision });
        setFilesLiveSettled(true);
      },
      () => {
        if (!current || filesSerialRef.current !== serial) return;
        console.warn("Session context: review unavailable");
        setFilesState({ value: undefined, failed: true, settled: true, revision: requestedRevision });
      },
    );
    return () => { current = false; };
  }, [id, cacheKey, attempt, reviewRevision, running]);

  // 3. Contributed plugin context cards: independent read, keeps prior text
  //    with disabled actions while refreshing in flight, and clears on failure.
  const cardsSerialRef = useRef(0);
  useEffect(() => {
    const serial = ++cardsSerialRef.current;
    const consumedHints = pendingHintsRef.current.size > 0 ? [...pendingHintsRef.current.values()] : [];
    setCardsState(prev => (prev.grantsCurrent ? { ...prev, grantsCurrent: false } : prev));
    let current = true;
    void readContextCards(id).then(
      value => {
        if (!current || cardsSerialRef.current !== serial) return;
        // Consume only the hints captured before this read started.
        for (const h of consumedHints) {
          pendingHintsRef.current.delete(cardGroupKey(h.pluginId, h.id));
        }
        writeCachedContext(id, { key: cacheKey, contributed: value, cardsFetchedAt: Date.now() });
        setCardsState({
          value,
          failed: false,
          settled: true,
          grantsCurrent: true,
          hints: consumedHints,
        });
      },
      () => {
        if (!current || cardsSerialRef.current !== serial) return;
        console.warn("Session context: plugins unavailable");
        setCardsState(prev => ({
          value: undefined,
          failed: true,
          settled: true,
          grantsCurrent: false,
          hints: prev.hints,
        }));
      },
    );
    return () => { current = false; };
  }, [id, cacheKey, attempt, pluginsKey, turnSettledCount, focus, hintSeq, shellRevision, worktreeRevision]);

  // Filter out groups whose plugin was explicitly disabled/removed while preserving
  // active groups during a same-authority refresh.
  const contributed = useMemo(() => {
    if (!cardsState.value) return undefined;
    const activeIds = activeContextCardPluginIds(plugins);
    if (!activeIds) return cardsState.value;
    const filtered = cardsState.value.filter(group => activeIds.has(group.pluginId));
    return filtered.length === cardsState.value.length ? cardsState.value : filtered;
  }, [cardsState.value, plugins]);

  const retry = useCallback(() => {
    lastGitKeyRef.current = null;
    setAttempt(n => n + 1);
  }, []);

  const ready = delegates.length > 0 || filesState.settled || cardsState.settled;
  const failed = gitState.failed || filesState.failed || cardsState.failed;
  const effectiveReviewRevision = filesState.revision ?? reviewRevision;
  const hydratedFromCache = Boolean(initialCache) && !filesLiveSettled;

  return useMemo(() => ({
    git: gitState.value,
    files: filesState.value,
    contributed,
    delegates,
    ready,
    failed,
    hints: cardsState.hints,
    reviewRevision: effectiveReviewRevision,
    grantsCurrent: cardsState.grantsCurrent,
    hydratedFromCache,
    retry,
  }), [
    gitState.value,
    filesState.value,
    contributed,
    delegates,
    ready,
    failed,
    cardsState.hints,
    effectiveReviewRevision,
    cardsState.grantsCurrent,
    hydratedFromCache,
    retry,
  ]);
}
