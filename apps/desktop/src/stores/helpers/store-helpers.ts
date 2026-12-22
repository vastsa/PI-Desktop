import type {
  AgentPromptAttachment,
  AppError,
  Mode,
  PlanProposal,
  PlanningState,
  ProjectWorkspace,
  ProposalKind,
  SessionSummary,
  UiMessage,
} from "@pi-desktop/shared";
import { isRenderableAttachment, modeForProposalKind } from "@pi-desktop/shared";
import type { ComposerDraftSnapshot } from "../../lib/composer-smart-stop";
import { normalizeProjectPath } from "../../lib/sidebar-session-groups";
import { isRemoteSession, safeSessionSummary, sessionAllows } from "../../lib/remote-session-safety";
import { applyOptimisticSessionConfiguration } from "../../lib/session-thinking";
import {
  sessionIsArchived,
  sessionIsPinned,
  type ProjectMeta,
  type SessionMeta,
} from "../../lib/sidebar-preferences";
import { preferredFileWorkPanelTab } from "../../lib/work-panel-tabs";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";

export function promptAttachmentsFromDraft(
  references: ComposerDraftSnapshot["fileReferences"],
): AgentPromptAttachment[] {
  return references.flatMap((reference) => {
    // A session link is prompt text: main resolves it into a conversation
    // reference, and it never travels as a structured attachment.
    // Agent and Skill mentions are resolved from prompt text at send time;
    // leading task chips (`/plan`, `/goal`) drive host task transitions.
    if (
      reference.kind === "session" ||
      reference.kind === "directory" ||
      reference.kind === "agent" ||
      reference.kind === "skill" ||
      reference.kind === "task"
    ) {
      return [];
    }
    const kind =
      reference.kind ??
      (/\.(avif|bmp|gif|heic|jpe?g|png|tiff?|webp)$/i.test(reference.path)
        ? "image"
        : "file");
    // Inline chips use tokens for both files and images. Ordinary file chips
    // already serialize to @path text (the model can Read them); only image
    // chips need the structured transport for vision/fallback handling.
    if (reference.token && kind !== "image" && !reference.localReference && !reference.lineRange) return [];
    return [
      {
        path: reference.path,
        name: reference.name,
        kind,
        ...(reference.size !== undefined ? { size: reference.size } : {}),
        ...(reference.localReference ? { localReference: reference.localReference } : {}),
        ...(reference.lineRange ? { lineRange: reference.lineRange } : {}),
        ...(reference.mimeType ? { mimeType: reference.mimeType } : {}),
      },
    ];
  });
}

export function promptAttachmentsFromMessage(
  attachments: UiMessage["attachments"],
): AgentPromptAttachment[] {
  // A session reference is not a renderer-resolvable attachment: its link text
  // is still in the message, so main re-resolves it on the next send.
  return (attachments ?? [])
    .filter(isRenderableAttachment)
    .map((attachment) => ({
      path: attachment.ref,
      name: attachment.name,
      kind: attachment.kind,
      ...(attachment.lineRange ? { lineRange: attachment.lineRange } : {}),
      ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
      ...(attachment.size !== undefined ? { size: attachment.size } : {}),
      ...(attachment.localReference ? { localReference: attachment.localReference } : {}),
    }));
}

export function withoutRecordKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  const next = { ...record };
  delete next[key];
  return next;
}

export function viewingSessionIdForPrompt(
  state: Pick<AppState, "page" | "activeSessionId">,
  sessionId: string,
): string | null {
  return state.page === "chat" && state.activeSessionId === sessionId
    ? sessionId
    : null;
}

export function messageErrorFromUnknown(error: unknown): AppError {
  const value = error as {
    code?: string;
    message?: string;
    retriable?: boolean;
  };
  return {
    code: value?.code || "INTERNAL",
    message:
      error instanceof Error
        ? error.message
        : typeof value?.message === "string"
          ? value.message
          : String(error),
    retriable: value?.retriable === true,
  };
}

export function assistantErrorMessage(error: AppError): UiMessage {
  return {
    id: crypto.randomUUID(),
    role: "assistant",
    content: "",
    createdAt: new Date().toISOString(),
    status: "error",
    isError: true,
    error,
  };
}

/** Project planning state and proposal kind determine the durable mode shown in the sidebar. */
export function sessionModeForPlanningState(
  state: PlanningState,
  kind: ProposalKind | undefined,
): Mode {
  if (state === "inactive") return "agent";
  return modeForProposalKind(kind ?? "plan");
}

export function openPlanArtifact(
  proposal: PlanProposal,
  openWorkPanelTabForSession: AppState["openWorkPanelTabForSession"],
  pluginViews: AppState["pluginViews"],
) {
  const relativePath = proposal.artifact?.relativePath;
  if (!relativePath) return;
  openWorkPanelTabForSession(
    proposal.sessionId,
    preferredFileWorkPanelTab(relativePath, pluginViews, {
      id: `plan:${proposal.id}`,
      automatic: true,
    }),
  );
}

function sameSummaryValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => sameSummaryValue(value, right[index]));
  }
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key =>
    Object.hasOwn(right, key) && sameSummaryValue(Reflect.get(left, key), Reflect.get(right, key)));
}

export function decorateSessions(
  sessions: SessionSummary[],
  meta: Record<string, SessionMeta>,
  previous?: SessionSummary[],
): SessionSummary[] {
  const byId = new Map(previous?.map(session => [session.id, session]));
  const next = sessions.map(session => {
    const existing = byId.get(session.id);
    const decorated = {
      ...session,
      pinned: sessionIsPinned(session.id, meta),
      archived: sessionIsArchived(session.id, meta),
    };
    return existing && sameSummaryValue(existing, decorated) ? existing : decorated;
  });
  return previous && previous.length === next.length && next.every((session, index) => session === previous[index])
    ? previous : next;
}

export function reconcileSessionList(
  sessions: SessionSummary[],
  state: Pick<AppState, "sessions" | "sessionMeta" | "activeSessionId" | "runningSessions">,
  runtime: Pick<SessionRuntime, "pendingSessionConfigurations">,
): SessionSummary[] {
  const next = sessions.map(summary => {
    const session = safeSessionSummary(summary);
    if (!sessionAllows(session, "canConfigureModel") || !state.runningSessions[session.id]) return session;
    const pending = runtime.pendingSessionConfigurations.get(session.id);
    if (!pending) return session;
    return applyOptimisticSessionConfiguration(session, {
      mode: pending.mode,
      providerId: pending.providerId ?? session.providerId,
      modelId: pending.modelId ?? session.modelId,
      thinkingLevel: pending.thinkingLevel ?? session.thinkingLevel,
      permissionMode: pending.permissionMode ?? session.permissionMode,
      fastMode: pending.fastMode ?? session.fastMode,
      fastModeTier: pending.fastModeTier ?? session.fastModeTier,
    });
  });
  const active = state.sessions.find(session => session.id === state.activeSessionId);
  if (active && isRemoteSession(active) && !next.some(session => session.id === active.id)) {
    next.push(safeSessionSummary(active));
  }
  return decorateSessions(next, state.sessionMeta, state.sessions);
}

export function promoteProjectPath(paths: string[], rawPath: string): string[] {
  const key = normalizeProjectPath(rawPath);
  if (!key) return paths;
  const withoutPath = paths.filter(
    (path) => normalizeProjectPath(path) !== key,
  );
  return [...withoutPath, rawPath];
}

export function removeProjectPath(paths: string[], rawPath: string): string[] {
  const key = normalizeProjectPath(rawPath);
  return key
    ? paths.filter((path) => normalizeProjectPath(path) !== key)
    : paths;
}

export function upsertWorkspace(
  projects: ProjectWorkspace[],
  workspace: ProjectWorkspace,
): ProjectWorkspace[] {
  const key = normalizeProjectPath(workspace.path);
  if (!key) return projects;
  const index = projects.findIndex((item) => normalizeProjectPath(item.path) === key);
  if (index < 0) return [...projects, workspace];
  const next = projects.slice();
  next[index] = { ...next[index], ...workspace };
  return next;
}

export function withProjectDisplayName(
  workspace: ProjectWorkspace,
  projectMeta: Record<string, ProjectMeta>,
): ProjectWorkspace {
  const key = normalizeProjectPath(workspace.path);
  const name = key ? projectMeta[key]?.name : undefined;
  return name ? { ...workspace, name } : workspace;
}

export function preferencesFromState(state: Pick<
  AppState,
  | "sessionMeta"
  | "projectMeta"
  | "projectSort"
  | "sessionView"
  | "openProjectPaths"
>) {
  return {
    sessionMeta: state.sessionMeta,
    projectMeta: state.projectMeta,
    projectSort: state.projectSort,
    sessionView: state.sessionView,
    openProjectPaths: state.openProjectPaths,
  };
}

/** Append a freshly installed checkpoint, or replace a retried one by id. */
export function withCompactionMark(
  marks: AppState["sessionCompactions"][string] | undefined,
  mark: AppState["sessionCompactions"][string][number],
): AppState["sessionCompactions"][string] {
  const existing = marks?.find((m) => m.id === mark.id);
  const merged = { ...mark, summary: mark.summary ?? existing?.summary };
  return [...(marks ?? []).filter((m) => m.id !== mark.id), merged];
}
