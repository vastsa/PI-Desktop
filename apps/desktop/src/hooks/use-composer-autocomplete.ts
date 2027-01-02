import { useShallow } from "zustand/react/shallow";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  applyCompletion,
  compareMatches,
  detectTrigger,
  fileReferenceLabel,
  formatCommandInsert,
  formatFileInsert,
  fuzzyMatchCommand,
  fuzzyMatchPath,
  removeCompletionToken,
  selectBestMatches,
  type ComposerCommand,
  type ComposerTrigger,
  type FsIndexEntry,
  type FuzzyMatch,
} from "@pi-desktop/shared";
import { isRemoteSession } from "../lib/remote-session-safety";
import { api } from "../lib/api";
import {
  commandsForSession,
  fetchComposerCommands,
  prewarmComposerCommands,
  readComposerCommandsCache,
} from "../lib/composer-command-source";
import {
  readComposerFileIndexCache,
  writeComposerFileIndexCache,
} from "../lib/composer-file-index-cache";
import { useAppStore } from "../stores/app-store";

/**
 * Composer autocomplete state machine (D123–D125): trigger detection over
 * draft+cursor, lazily fetched command/file sources, local fuzzy filtering
 * (with a main-process search past a truncated file index, D669), and
 * insert-on-accept. IME freezing and key routing live in the Composer;
 * this hook only refuses to update while `composing` is true.
 */

const MAX_FILE_ITEMS = 50;
type FileMatchKey = { score: number; text: string };
export type FileLoad = {
  revision: object;
  hasMore: boolean;
  /** Keep trailing actions in a separate scroll region for the entire batched query. */
  batched: boolean;
  /** New matches are inserted before the current-directory action and plugin rows. */
  insertAt: number;
  loadMore: () => number;
};
const SOURCE_TTL_MS = 10_000;
/** Typing pause before a query searches past a truncated file index. */
const FILE_SEARCH_DEBOUNCE_MS = 150;

export type AutocompleteAgent = { name: string; description: string };

export type AutocompleteItem =
  | { kind: "command"; command: ComposerCommand; match: FuzzyMatch }
  | { kind: "agent"; agent: AutocompleteAgent; match: FuzzyMatch }
  | { kind: "path"; entry: FsIndexEntry; match: FuzzyMatch; directoryAction?: "select" | "select-or-browse" };

/** The delegation catalog `Task` offers, for the `@` menu's Agents group (ADR 0346). */

const COMMAND_GROUP_ORDER = {
  task: 0,
  builtin: 1,
  template: 2,
  plugin: 3,
  extension: 4,
  mcp: 5,
  skill: 6,
} as const;

function isInlineTaskSlashCommand(command: ComposerCommand): boolean {
  return command.id === "builtin.task.plan" || command.id === "builtin.task.goal";
}

function commandSortGroup(command: ComposerCommand): number {
  return isInlineTaskSlashCommand(command)
    ? COMMAND_GROUP_ORDER.task
    : COMMAND_GROUP_ORDER[command.kind];
}

export function filterCommands(
  commands: ComposerCommand[],
  query: string,
  skillsOnly = false,
): AutocompleteItem[] {
  const matched: Array<{
    command: ComposerCommand;
    match: FuzzyMatch;
    sortText: string;
    named: boolean;
    order: number;
  }> = [];
  for (let i = 0; i < commands.length; i += 1) {
    const command = commands[i];
    if (skillsOnly && command.kind !== "skill" && !isInlineTaskSlashCommand(command)) continue;
    const byName = fuzzyMatchCommand(query, command.name);
    if (byName) {
      matched.push({ command, match: byName, sortText: command.name, named: true, order: i });
      continue;
    }
    // Title/description hits keep the row findable, without name highlights.
    const byTitle =
      fuzzyMatchCommand(query, command.title) ??
      (command.description
        ? fuzzyMatchCommand(query, command.description)
        : null);
    if (byTitle) {
      matched.push({
        command,
        match: { score: Math.max(0, byTitle.score - 20), ranges: [] },
        sortText: command.name,
        named: false,
        order: i,
      });
    }
  }
  const hasQuery = query.trim().length > 0;
  matched.sort((a, b) => {
    // Enter takes the first row: a typed name outranks a loose description hit.
    if (a.named !== b.named) return a.named ? -1 : 1;
    const groupDelta = commandSortGroup(a.command) - commandSortGroup(b.command);
    if (groupDelta !== 0) return groupDelta;
    // Preserve curated registry order for Tasks & Builtin commands on bare `/`.
    if (!hasQuery && a.command.kind === "builtin" && b.command.kind === "builtin") {
      return a.order - b.order;
    }
    return compareMatches(
      { score: a.match.score, text: a.sortText },
      { score: b.match.score, text: b.sortText },
    );
  });
  return matched.map(({ command, match }) => ({ kind: "command", command, match }));
}

/**
 * Agents matching the `@` query, by name or description. A root entry of the
 * same name hides its agent: send-time resolution gives that token to the
 * file, so the menu must not offer a delegation it would not perform.
 */
function filterAgents(
  agents: readonly AutocompleteAgent[],
  query: string,
  entries: readonly FsIndexEntry[],
): AutocompleteItem[] {
  const shadowed = new Set(entries.map((entry) => entry.path));
  const matched: Array<{ agent: AutocompleteAgent; match: FuzzyMatch }> = [];
  for (const agent of agents) {
    if (shadowed.has(agent.name)) continue;
    const byName = fuzzyMatchCommand(query, agent.name);
    const byDescription = byName ? null : fuzzyMatchCommand(query, agent.description);
    const match = byName ?? (byDescription ? { score: Math.max(0, byDescription.score - 20), ranges: [] } : null);
    if (match) matched.push({ agent, match });
  }
  matched.sort((a, b) =>
    compareMatches(
      { score: a.match.score, text: a.agent.name },
      { score: b.match.score, text: b.agent.name },
    ),
  );
  return matched.map(({ agent, match }) => ({ kind: "agent", agent, match }));
}

function filterFiles(entries: FsIndexEntry[], query: string, local: boolean, after?: FileMatchKey) {
  let current: FsIndexEntry | undefined;
  const matched: Array<{ entry: FsIndexEntry; match: FuzzyMatch }> = [];
  // Rows found by the main-process search may repeat index entries.
  const seen = new Set<string>();
  for (const entry of entries) {
    if (local && entry.kind === "dir" && query === `${entry.path}/`) {
      current = entry;
      continue;
    }
    const match = fuzzyMatchPath(query, entry.path, entry.kind);
    const identity = entry.absolutePath ?? entry.path;
    if (!match || seen.has(identity)) continue;
    seen.add(identity);
    if (!after || compareMatches({ score: match.score, text: entry.path }, after) > 0) {
      matched.push({ entry, match });
    }
  }
  // Bound each batch. A look-ahead finds the next cursor without sorting
  // the entire result set. Reserve one slot for the directory on the first batch.
  const limit = current && !after ? MAX_FILE_ITEMS - 1 : MAX_FILE_ITEMS;
  const keyOf = ({ entry, match }: (typeof matched)[number]): FileMatchKey => ({ score: match.score, text: entry.path });
  const ordered = selectBestMatches(matched, limit + 1, keyOf);
  const nextCursor = ordered.length > limit ? keyOf(ordered[limit - 1]!) : undefined;
  const rows = ordered.slice(0, limit).map<AutocompleteItem>(({ entry, match }) => ({
    kind: "path", entry, match,
    directoryAction: local && entry.kind === "dir" ? "select-or-browse" : undefined,
  }));
  const directory: AutocompleteItem | undefined = current
    ? { kind: "path", entry: current, match: { score: 0, ranges: [] }, directoryAction: "select" }
    : undefined;
  return { rows, nextCursor, directory };
}

/**
 * Result of resolving one typed "/name" at send time.
 *
 * `unavailable` is the branch that keeps a failed source read from looking like
 * "no such command": the composer can only guess whether `/compact` is a
 * builtin it must not send to the model, so it refuses the submission instead
 * of degrading a control command into prompt text (issue #795).
 */
export type ComposerCommandResolution =
  | { status: "resolved"; command: ComposerCommand }
  | { status: "unknown" }
  | { status: "unavailable"; error: Error };

/** The binding identifies renderer reads only; Main resolves the actual root. */
function commandContext(state: ReturnType<typeof useAppStore.getState>) {
  const session = state.sessions.find(row => row.id === state.activeSessionId);
  const binding = session ? session.remoteWorkspace : state.workspace?.remote;
  const path = session ? session.projectPath : state.workspace?.path;
  const remote = Boolean(binding || path?.startsWith("remote-project:"));
  const sessionId = isRemoteSession(session) ? undefined : state.activeSessionId || undefined;
  const key = JSON.stringify([state.workspace?.path, state.activeSessionId, path, binding?.hostKey, binding?.path]);
  return { key, sessionId, remote };
}

/**
 * Mode the composer is currently composing for. A mode's private skills are
 * part of the `/` source (issue #2544 §3), so the resolver must ask for the same
 * mode the menu showed; reading it here keeps both paths on one identity.
 */
function activeSessionMode(state: ReturnType<typeof useAppStore.getState>): string {
  const sessionMode = state.sessions.find((session) => session.id === state.activeSessionId)?.mode;
  if (typeof sessionMode === "string" && sessionMode) return sessionMode;
  const draftMode = (state.draftConfiguration as { mode?: unknown } | null)?.mode;
  if (typeof draftMode === "string" && draftMode) return draftMode;
  const defaultMode = (state.settings as { defaultMode?: unknown } | undefined)?.defaultMode;
  return typeof defaultMode === "string" && defaultMode ? defaultMode : "agent";
}

export async function resolveComposerCommand(
  name: string,
): Promise<ComposerCommandResolution> {
  const state = useAppStore.getState();
  const target = commandContext(state);
  const mode = activeSessionMode(state);
  let commands: ComposerCommand[];
  try {
    commands = await fetchComposerCommands(target.key, mode, target);
    const current = useAppStore.getState();
    if (commandContext(current).key !== target.key || activeSessionMode(current) !== mode) {
      throw new Error("Composer target changed");
    }
  } catch (error) {
    return { status: "unavailable", error: error instanceof Error ? error : new Error(String(error)) };
  }
  const command = commandsForSession(commands, target).find((c) => c.name === name);
  return command ? { status: "resolved", command } : { status: "unknown" };
}

export function useComposerAutocomplete({
  value,
  cursor,
  composing,
  enabled,
  agentsEnabled = false,
  agentMode = "agent",
}: {
  value: string;
  cursor: number;
  composing: boolean;
  enabled: boolean;
  /** Offer subagents in the `@` menu; only Agent mode may delegate (ADR 0346). */
  agentsEnabled?: boolean;
  agentMode?: string;
}) {
  const sessionId = useAppStore((s) => s.activeSessionId);
  const target = useAppStore(useShallow(commandContext));
  const { key: commandKey, remote: remoteSession } = target;
  const settingsOpen = useAppStore(s => s.settingsOpen);
  const workspaceKey = useAppStore((s) => s.workspace?.path ?? "");
  const hasWorkspace = workspaceKey !== "";
  const ready = useAppStore((s) => s.ready);
  const sourceKey = JSON.stringify([commandKey, agentMode]);
  const [commandRows, setCommandRows] = useState<{ key: string; rows: ComposerCommand[] } | null>(null);
  const commands = commandRows?.key === sourceKey ? commandRows.rows : null;
  const fileScope = JSON.stringify([workspaceKey, sessionId, remoteSession]);
  const [index, setFiles] = useState<{
    scope: string;
    entries: FsIndexEntry[];
    truncated: boolean;
  } | null>(null);
  const files = index?.scope === fileScope ? index : null;
  const [found, setFound] = useState<{
    scope: string;
    entries: FsIndexEntry[];
    truncated: boolean;
  } | null>(null);
  const agentKey = JSON.stringify([workspaceKey, sessionId, agentMode]);
  const [agentRows, setAgentRows] = useState<{key: string; rows: AutocompleteAgent[]} | null>(null);
  const agents = agentRows?.key === agentKey ? agentRows.rows : null;
  const [highlight, setHighlight] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const frozenRef = useRef<ComposerTrigger | null>(null);

  const liveTrigger = useMemo(
    () => (enabled ? detectTrigger(value, cursor) : null),
    [enabled, value, cursor],
  );
  // During IME composition the menu freezes: no opening, closing, or
  // re-filtering until compositionend re-evaluates (D125).
  const trigger = composing ? frozenRef.current : liveTrigger;
  useEffect(() => {
    if (!composing) frozenRef.current = liveTrigger;
  }, [composing, liveTrigger]);

  const triggerKey = trigger ? `${trigger.mode}:${trigger.tokenStart}` : null;
  const dismissed = triggerKey !== null && triggerKey === dismissedKey;

  // Escape-dismissal clears once the trigger token goes away.
  useEffect(() => {
    if (dismissedKey && triggerKey !== dismissedKey) setDismissedKey(null);
  }, [triggerKey, dismissedKey]);

  // Lazy source fetch with a short TTL, keyed by workspace and mode: a mode
  // switch must show that mode's own skills, never the previous list.
  useEffect(() => {
    if (!trigger || dismissed || (remoteSession && settingsOpen)) {
      if (remoteSession) setCommandRows(null);
      return;
    }
    const now = Date.now();
    if (trigger.mode === "slash") {
      const setCommands = (rows: ComposerCommand[]) => setCommandRows({ key: sourceKey, rows });
      const cached = remoteSession ? null : readComposerCommandsCache(commandKey, now, agentMode, target.sessionId);
      if (cached) {
        setCommands(cached);
        return;
      }
      let cancelled = false;
      void fetchComposerCommands(commandKey, agentMode, target)
        .then((commands) => {
          if (!cancelled) setCommands(commands);
        })
        .catch(() => {
          if (!cancelled) setCommands([]);
        });
      return () => {
        cancelled = true;
      };
    }
    if (!hasWorkspace) {
      setFiles({ scope: fileScope, entries: [], truncated: false });
      return;
    }
    const cachedFiles = readComposerFileIndexCache(fileScope, now, SOURCE_TTL_MS);
    if (cachedFiles) {
      setFiles({ scope: fileScope, entries: cachedFiles.entries, truncated: cachedFiles.truncated });
      return;
    }
    let cancelled = false;
    void api
      .fsIndex(sessionId)
      .then((res) => {
        writeComposerFileIndexCache({
          key: fileScope,
          at: Date.now(),
          entries: res.entries,
          truncated: res.truncated,
        });
        if (!cancelled) setFiles({ scope: fileScope, entries: res.entries, truncated: res.truncated });
      })
      .catch(() => {
        if (!cancelled) setFiles({ scope: fileScope, entries: [], truncated: false });
      });
    return () => {
      cancelled = true;
    };
  }, [trigger?.mode, dismissed, workspaceKey, hasWorkspace, sessionId, agentMode, commandKey, sourceKey, target, remoteSession, settingsOpen, fileScope]);

  // The Agents group reads the same catalog `Task` is built from. A failed
  // read leaves the group empty; the file rows still answer.
  const wantAgents = agentsEnabled && trigger?.mode === "file" && !dismissed;
  useEffect(() => {
    if (!wantAgents) return;
    let cancelled = false;
    void api
      .subagentCatalog({ mode: agentMode, sessionId: sessionId ?? undefined })
      .then((catalog) => {
        const next = catalog.subagents.map(({ name, description }) => ({ name, description }));
        if (!cancelled) setAgentRows({ key: agentKey, rows: next });
      })
      .catch(() => {
        if (!cancelled) setAgentRows(null);
      });
    return () => {
      cancelled = true;
    };
  }, [wantAgents, agentKey, agentMode, sessionId]);

  // A truncated index keeps only the shallowest entries, so a deep file of a
  // large tree matches nothing in it. Once typing pauses, the query also
  // searches the main process's full listing (D669); the answer belongs to
  // this `@` token and its rows merge with the index's.
  const fileQuery =
    trigger?.mode === "file" && !dismissed && files?.truncated ? trigger.query : "";
  const searchScope = `${sessionId ?? ""}\n${workspaceKey}\n${triggerKey ?? ""}`;
  useEffect(() => {
    if (!fileQuery) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void api
        .fsSearch(sessionId, fileQuery)
        .then((res) => {
          if (!cancelled) setFound({ scope: searchScope, ...res });
        })
        .catch(() => {
          // The index's rows still answer; the truncation note stays.
          if (!cancelled) setFound({ scope: searchScope, entries: [], truncated: true });
        });
    }, FILE_SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [fileQuery, searchScope, sessionId]);
  // A later `@` at the same offset is a new token and must not inherit rows.
  useEffect(() => {
    if (!triggerKey) setFound(null);
  }, [triggerKey]);
  // A bare `@` lists the index alone; searched rows belong to a typed query.
  const foundHere = fileQuery !== "" && found?.scope === searchScope ? found : null;
  const fileTruncated =
    (files?.truncated ?? false) && (!fileQuery || !foundHere || foundHere.truncated);

  // Warm the `/` source once bootstrap settles, so the first slash of a session
  // does not wait for a cold host round trip (#1543). Waiting for `ready` keeps
  // the pre-warm off the pre-hydration empty workspace key, which would spend a
  // full host assembly and then be discarded.
  useEffect(() => {
    if (!enabled || !ready || settingsOpen) return;
    return prewarmComposerCommands(commandKey, agentMode, target);
  }, [enabled, ready, settingsOpen, commandKey, agentMode, target]);

  // Load more only from a complete local index. A truncated or remote search
  // retains its original bounded results and never claims completeness.
  const loadKey = trigger?.mode === "file" && trigger.query && !dismissed && files && !files.truncated && !remoteSession
    ? JSON.stringify([fileScope, triggerKey, trigger.query]) : null;
  const revision = useMemo(() => ({}), [loadKey, files?.entries]);
  const initialMatches = useMemo(() => {
    if (trigger?.mode !== "file" || dismissed || !files) return null;
    return filterFiles(
      foundHere ? [...foundHere.entries, ...files.entries] : files.entries,
      trigger.query, !remoteSession,
    );
  }, [trigger?.mode, trigger?.query, dismissed, files, foundHere, remoteSession]);
  const [loaded, setLoaded] = useState<{
    revision: object;
    rows: AutocompleteItem[];
    nextCursor: FileMatchKey | undefined;
  } | null>(null);
  const loadedHere = loadKey && loaded?.revision === revision ? loaded : null;
  useEffect(() => { setLoaded(null); }, [revision]);
  const fileRows = loadedHere?.rows ?? initialMatches?.rows;
  const nextCursor = loadedHere ? loadedHere.nextCursor : initialMatches?.nextCursor;
  const loadMore = useCallback(() => {
    if (composing || !loadKey || !files || !trigger || !nextCursor || !fileRows) return 0;
    const next = filterFiles(files.entries, trigger.query, true, nextCursor);
    // Multiple scroll/keyboard events before React renders the next batch
    // must not append it twice or overwrite a newer batch.
    setLoaded(previous => {
      if ((previous?.revision === revision ? previous : null) !== loadedHere) return previous;
      return { revision, rows: [...fileRows, ...next.rows], nextCursor: next.nextCursor };
    });
    return next.rows.length;
  }, [composing, loadKey, files, trigger, nextCursor, fileRows, revision, loadedHere]);

  const items = useMemo<AutocompleteItem[]>(() => {
    if (!trigger || dismissed) return [];
    if (trigger.mode === "slash") {
      return commands
        ? filterCommands(
            commandsForSession(commands, { remote: remoteSession }),
            trigger.query,
            trigger.tokenStart > 0,
          )
        : [];
    }
    if (!files) return [];
    const agentItems =
      agentsEnabled && agents ? filterAgents(agents, trigger.query, files.entries) : [];
    return [
      ...agentItems,
      ...(fileRows ?? []),
      ...(initialMatches?.directory ? [initialMatches.directory] : []),
    ];
  }, [trigger, dismissed, commands, remoteSession, files, fileRows, initialMatches?.directory, agentsEnabled, agents]);
  const fileLoad: FileLoad | undefined = loadKey
    ? { revision, hasMore: Boolean(nextCursor), batched: Boolean(initialMatches?.nextCursor), insertAt: items.length - (initialMatches?.directory ? 1 : 0), loadMore }
    : undefined;

  // New query or mode restarts keyboard navigation at the top hit.
  const itemsKey = trigger ? `${trigger.mode}:${trigger.query}` : "";
  useEffect(() => {
    setHighlight(0);
  }, [itemsKey]);

  const sourceReady =
    !!trigger &&
    (trigger.mode === "slash" ? commands !== null : files !== null);
  const open = !!trigger && !dismissed && sourceReady;

  const close = useCallback(() => {
    if (triggerKey) setDismissedKey(triggerKey);
  }, [triggerKey]);

  const accept = useCallback(
    (
      index: number,
      browse = false,
    ):
      | {
          value: string;
          cursor: number;
          fileReference?: { path: string; name: string };
          directoryPath?: string;
          directoryAbsolute?: boolean;
          mention?: { kind: "agent" | "skill"; id: string; label: string };
          taskChip?: "plan" | "goal";
        }
      | null => {
      if (!trigger) return null;
      const item = items[index];
      if (!item) return null;
      if (item.kind === "agent") {
        return {
          ...applyCompletion(value, trigger, ""),
          mention: { kind: "agent", id: item.agent.name, label: item.agent.name },
        };
      }
      if (item.kind === "command" && isInlineTaskSlashCommand(item.command)) {
        // Strip the full matched `/plan` or `/goal` token (including mid-token
        // tail when completing `/pl|an`) while keeping surrounding text intact.
        // A mid-sentence accept also consumes one trailing space so the
        // original single separator between the surrounding words survives.
        return {
          ...removeCompletionToken(value, trigger, true),
          taskChip: item.command.id === "builtin.task.goal" ? "goal" : "plan",
        };
      }
      if (item.kind === "command" && item.command.kind === "skill" && item.command.skillId) {
        return {
          ...applyCompletion(value, trigger, ""),
          mention: { kind: "skill", id: item.command.skillId, label: item.command.title || item.command.skillId },
        };
      }
      if (item.kind === "path" && item.entry.kind === "file") {
        return {
          ...applyCompletion(value, trigger, ""),
          fileReference: {
            path: item.entry.absolutePath ?? item.entry.path,
            name: fileReferenceLabel(item.entry.path),
          },
        };
      }
      if (item.kind === "path" && item.directoryAction && (!browse || item.directoryAction === "select")) {
        return {
          ...applyCompletion(value, trigger, ""),
          directoryPath: item.entry.absolutePath ?? item.entry.path,
          ...(item.entry.absolutePath ? { directoryAbsolute: true } : {}),
        };
      }
      const insert =
        item.kind === "command"
          ? formatCommandInsert(item.command.name)
          : formatFileInsert(item.entry.path, item.entry.kind);
      return applyCompletion(value, trigger, insert);
    },
    [trigger, items, value],
  );

  return {
    fileScope,
    ...(fileLoad ? { fileLoad } : {}),
    open,
    mode: open && trigger ? trigger.mode : null,
    query: open && trigger ? trigger.query : "",
    items: open ? items : [],
    hasItems: open && items.length > 0,
    highlight,
    setHighlight,
    truncated: open && trigger?.mode === "file" ? fileTruncated : false,
    noWorkspace: open && trigger?.mode === "file" && !hasWorkspace,
    close,
    accept,
  };
}
