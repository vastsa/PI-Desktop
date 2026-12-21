import type { SessionSummary } from "@pi-desktop/shared";
import { readComposerDraft } from "../../lib/composer-draft-cache";
import { isRemoteSession } from "../../lib/remote-session-safety";
import { sessionIsReusableEmpty } from "../../lib/session-create";
import { sessionIsArchived } from "../../lib/sidebar-preferences";
import { sessionMatchesProject } from "../../lib/sidebar-session-groups";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "./session-runtime";

type DraftState = Pick<AppState, "sessions" | "sessionMeta" | "runningSessions" | "deletingSessionIds" |
  "activeSessionId" | "messages" | "retainedTranscripts">;
type DraftRuntime = Pick<SessionRuntime, "liveMessageCountForSession" | "submittedComposerDrafts" | "latestSessionInScope">;

export function canReuseNewTask(
  session: SessionSummary | undefined,
  state: DraftState,
  runtime: DraftRuntime,
  projectPath: string | null,
): session is SessionSummary {
  return Boolean(session &&
    !state.deletingSessionIds.has(session.id) &&
    sessionMatchesProject(session, projectPath) &&
    !sessionIsArchived(session.id, state.sessionMeta) &&
    sessionIsReusableEmpty(session, {
      running: state.runningSessions[session.id] === true,
      liveMessageCount: runtime.liveMessageCountForSession(session.id, state),
      submitted: runtime.submittedComposerDrafts.has(session.id),
    }));
}

/** Find an eligible draft in the destination even after a background chat became newer. */
export function findProjectDraft(
  state: DraftState,
  runtime: DraftRuntime,
  projectPath: string | null,
): SessionSummary | undefined {
  const drafts = state.sessions.filter((session) => {
    if (session.source === "pi-native" || isRemoteSession(session)) return false;
    const draft = readComposerDraft(session.id);
    return Boolean(draft && (draft.text || draft.fileReferences.length)) &&
      canReuseNewTask(session, state, runtime, projectPath);
  });
  return runtime.latestSessionInScope(drafts, projectPath, state.sessionMeta);
}
