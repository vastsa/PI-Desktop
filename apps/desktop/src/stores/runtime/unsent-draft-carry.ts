import type { SessionSummary } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { isRemoteSession } from "../../lib/remote-session-safety";
import { sessionIsUnsentDraft } from "../../lib/session-create";
import { sessionIsArchived } from "../../lib/sidebar-preferences";
import { normalizeProjectPath } from "../../lib/sidebar-session-groups";
import type { StoreAccess } from "../slices/types";
import type { SessionRuntime } from "./session-runtime";

/**
 * The active "new conversation" while it is still an unsent draft.
 *
 * Only that slot follows a project switch: a conversation with content belongs
 * to the project it was written in, and a running, submitted, isolated,
 * archived, remote, or native row is not an unsent draft at all.
 */
export function activeUnsentDraftSession({
  get,
  runtime,
}: {
  get: StoreAccess["get"];
  runtime: Pick<SessionRuntime, "liveMessageCountForSession" | "submittedComposerDrafts">;
}): SessionSummary | undefined {
  const state = get();
  const session = state.sessions.find((item) => item.id === state.activeSessionId);
  if (!session || isRemoteSession(session)) return undefined;
  if (sessionIsArchived(session.id, state.sessionMeta)) return undefined;
  const draft = sessionIsUnsentDraft(session, {
    running: state.runningSessions[session.id] === true,
    liveMessageCount: runtime.liveMessageCountForSession(session.id, state),
    submitted: runtime.submittedComposerDrafts.has(session.id),
  });
  return draft ? session : undefined;
}

/**
 * Reassign the active unsent draft to `projectPath` (`null` = Temporary) so a
 * project switch keeps the one New Task session and its composer draft — the
 * draft cache is keyed by session id, so moving the session leaves the typed
 * text exactly where the user left it.
 *
 * Returns whether an unsent draft now belongs to the requested scope. `false`
 * (there is none, or the host refused the move) tells the caller to keep its
 * ordinary project-switch behavior.
 */
export async function carryUnsentDraftSession(
  {
    get,
    runtime,
    set,
  }: StoreAccess & {
    runtime: Pick<SessionRuntime, "liveMessageCountForSession" | "submittedComposerDrafts">;
  },
  projectPath: string | null,
): Promise<boolean> {
  const draft = activeUnsentDraftSession({ get, runtime });
  if (!draft) return false;
  const destination = normalizeProjectPath(projectPath);
  if ((normalizeProjectPath(draft.projectPath) ?? null) === (destination ?? null)) return true;
  try {
    const result = await api.moveSessionProject(draft.id, destination);
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === draft.id
          ? { ...session, ...result.session, projectPath: result.session.projectPath ?? undefined }
          : session,
      ),
    }));
    return true;
  } catch (error) {
    // The switch itself must still finish; the caller drops the now foreign
    // active session and the draft stays cached under its own session id.
    get().showToast(error instanceof Error ? error.message : String(error), {
      variant: "error",
    });
    return false;
  }
}
