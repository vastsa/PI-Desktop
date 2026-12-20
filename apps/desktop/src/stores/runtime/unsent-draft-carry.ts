import type { SessionSummary } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { isRemoteSession } from "../../lib/remote-session-safety";
import { sessionIsUnsentDraft } from "../../lib/session-create";
import { sessionIsArchived } from "../../lib/sidebar-preferences";
import { normalizeProjectPath } from "../../lib/sidebar-session-groups";
import type { StoreAccess } from "../slices/types";
import type { SessionRuntime } from "./session-runtime";

const projectMoveQueues = new WeakMap<object, Promise<void>>();

function queueDraftProjectMove<T>(
  runtime: object,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = projectMoveQueues.get(runtime) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  projectMoveQueues.set(runtime, tail);
  void tail.then(() => {
    if (projectMoveQueues.get(runtime) === tail) {
      projectMoveQueues.delete(runtime);
    }
  });
  return result;
}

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
  runtime: Pick<
    SessionRuntime,
    "liveMessageCountForSession" | "submittedComposerDrafts"
  >;
}): SessionSummary | undefined {
  const state = get();
  const session = state.sessions.find(
    (item) => item.id === state.activeSessionId,
  );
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
 * project switch keeps the one New Task session and its composer draft.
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
    runtime: Pick<
      SessionRuntime,
      | "liveMessageCountForSession"
      | "submittedComposerDrafts"
      | "navigationIntentIsCurrent"
    >;
  },
  projectPath: string | null,
  navigationIntent: number,
): Promise<boolean> {
  if (!runtime.navigationIntentIsCurrent(navigationIntent)) return false;
  const draft = activeUnsentDraftSession({ get, runtime });
  if (!draft) return false;
  const destination = normalizeProjectPath(projectPath);
  const previousDestination = normalizeProjectPath(draft.projectPath) ?? null;
  if (previousDestination === (destination ?? null)) {
    return true;
  }
  const reportError = (error: unknown) => {
    get().showToast(error instanceof Error ? error.message : String(error), {
      variant: "error",
    });
  };
  return queueDraftProjectMove(runtime, async () => {
    if (!runtime.navigationIntentIsCurrent(navigationIntent)) return false;
    try {
      const result = await api.moveSessionProject(draft.id, destination);
      if (!runtime.navigationIntentIsCurrent(navigationIntent)) {
        try {
          await api.moveSessionProject(draft.id, previousDestination);
        } catch (error) {
          reportError(error);
        }
        return false;
      }
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === draft.id
            ? {
                ...session,
                ...result.session,
                projectPath: result.session.projectPath ?? undefined,
              }
            : session,
        ),
      }));
      return true;
    } catch (error) {
      if (runtime.navigationIntentIsCurrent(navigationIntent)) reportError(error);
      return false;
    }
  });
}
