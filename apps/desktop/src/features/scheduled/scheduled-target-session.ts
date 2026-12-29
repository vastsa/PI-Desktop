import type { ScheduledTask, SessionSummary } from "@pi-desktop/shared";

/** Normalizes a project/workspace path for cross-platform equality checks. */
export function normalizeWorkspacePath(path?: string | null): string {
  const trimmed = path?.trim() ?? "";
  if (!trimmed) return "";
  // Host-core matches project paths exactly on case-sensitive filesystems, so
  // only Windows drive paths use slash/case canonicalization, with an
  // ASCII-only fold that does not depend on the host locale.
  const windowsPath = /^[A-Za-z]:[\\/]/.test(trimmed);
  const slashes = windowsPath ? trimmed.replaceAll("\\", "/") : trimmed;
  const withoutTrailing = slashes.length > 1 ? slashes.replace(/\/+$/, "") : slashes;
  return windowsPath
    ? withoutTrailing.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
    : withoutTrailing;
}

/** Whether a session belongs to the given workspace (both empty also match). */
export function sessionMatchesWorkspace(
  session: Pick<SessionSummary, "projectPath">,
  workspacePath?: string | null,
): boolean {
  return normalizeWorkspacePath(session.projectPath) === normalizeWorkspacePath(workspacePath);
}

/**
 * Existing user conversations in the selected workspace that a `reuse` task can
 * target, ordered most recently active first. Scheduler-owned transcripts are
 * excluded because they live on the Scheduled page rather than the sidebar.
 */
export function targetSessionCandidates(
  sessions: readonly SessionSummary[],
  workspacePath?: string | null,
  mode: string = "agent",
): SessionSummary[] {
  return sessions
    .filter((session) => !session.scheduledRun && (!session.mode || session.mode === mode) && sessionMatchesWorkspace(session, workspacePath))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export type TargetSessionDisplay =
  | { kind: "auto" }
  | { kind: "loading"; sessionId: string }
  | { kind: "matched"; sessionId: string; title: string }
  | { kind: "wrongWorkspace"; sessionId: string; title: string }
  | { kind: "fallback"; sessionId: string; title: string }
  | { kind: "missing"; sessionId: string };

/** Resolves what the task detail Facts row should show for `targetSessionId`. */
export function resolveTargetSessionDisplay(
  task: Pick<ScheduledTask, "targetSessionId" | "workspacePath" | "mode">,
  sessions: readonly SessionSummary[],
  sessionsLoaded = true,
): TargetSessionDisplay {
  const targetId = task.targetSessionId?.trim();
  if (!targetId) return { kind: "auto" };

  const match = sessions.find((session) => session.id === targetId);
  if (!match) {
    return sessionsLoaded
      ? { kind: "missing", sessionId: targetId }
      : { kind: "loading", sessionId: targetId };
  }

  const title = match.title?.trim() ?? "";
  if (task.workspacePath !== undefined && !sessionMatchesWorkspace(match, task.workspacePath)) {
    return { kind: "wrongWorkspace", sessionId: targetId, title };
  }
  if (match.scheduledRun || (match.mode && task.mode && match.mode !== task.mode)) {
    return { kind: "fallback", sessionId: targetId, title };
  }
  return { kind: "matched", sessionId: targetId, title };
}
