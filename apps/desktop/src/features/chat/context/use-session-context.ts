import { useCallback, useEffect, useMemo, useState } from "react";
import type { SessionSummary, UiMessage } from "@pi-desktop/shared";
import { createReviewHistoryRevision } from "../../../lib/review-history";
import { readSessionGitContext, readSessionContextFiles } from "../../../lib/session-git-context";
import { isRemoteSession, sessionAllows } from "../../../lib/remote-session-safety";
import { readContextCards } from "../../../plugins/context-cards/api";
import { useAppStore } from "../../../stores/app-store";
import { contextDelegates } from "./session-delegates";
import { useWorktreeUi } from "../../worktree/worktree-ui-store";

export function supportsSessionContext(session?: SessionSummary): session is SessionSummary {
  return !!session && !isRemoteSession(session) && session.source !== "pi-native" && !session.id.startsWith("native-pi:")
    && !session.remoteWorkspace && !session.projectPath?.startsWith("remote-project:")
    && sessionAllows(session, "canUseLocalTools") && sessionAllows(session, "canReadWorkspace");
}

/** Never publish another owner or an earlier generation, even for the render
 * before a passive effect cleans up. Each source resolves/fails independently. */
function useContextRead<T>(name: string, read: () => Promise<T>) {
  const [result, setResult] = useState<{ read: typeof read; value: T } | null>(null);
  useEffect(() => {
    let active = true;
    void read().then(value => {
      if (active) setResult({ read, value });
    }).catch(() => {
      // Log the source, not a private path, commit body or plugin payload.
      if (active) console.warn(`Session context: ${name} unavailable`);
    });
    return () => { active = false; };
  }, [name, read]);
  return result?.read === read ? result.value : null;
}

export function useSessionContext(session: SessionSummary, messages: readonly UiMessage[], running: boolean, locale: string) {
  const id = session.id;
  const live = useAppStore(state => state.messages);
  const [focusVersion, setFocusVersion] = useState(0);
  const plugins = useAppStore(state => state.plugins);
  const worktreeRevision = useWorktreeUi(state => state.behindRevision);
  useEffect(() => {
    const refresh = () => setFocusVersion(version => version + 1);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  const revisionOf = useMemo(createReviewHistoryRevision, []);
  const reviewRevision = useMemo(() => revisionOf(live.filter(row => row.toolName === "Write" || row.toolName === "Edit")), [live, revisionOf]);
  // For Git, refresh after shell tools (not on every streaming token), worktree
  // changes, turn boundaries and when returning from an external Git client.
  const shellRevision = useMemo(() => live.filter(row => row.role === "tool" && row.toolName === "Bash")
    .map(row => `${row.id}:${row.toolStatus}`).join("|"), [live]);
  const readGit = useCallback(() => readSessionGitContext(id), [id, focusVersion, running, shellRevision, worktreeRevision,
    session.projectPath, session.worktree?.status, session.worktree?.branch]);
  const readFiles = useCallback(() => readSessionContextFiles(id), [id, reviewRevision, running]);
  const readPlugins = useCallback(() => readContextCards(id), [id, plugins, running, focusVersion, locale]);
  const git = useContextRead("git", readGit);
  const files = useContextRead("review", readFiles);
  const contributed = useContextRead("plugins", readPlugins);
  const delegates = useMemo(() => contextDelegates(messages, running), [messages, running]);
  return { git, files, contributed, delegates };
}
