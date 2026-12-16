import {
  isActiveInProject,
  type PluginSummary,
  type SessionCollaborationListItem,
  type SessionSummary,
} from "@pi-desktop/shared";
import { isRemoteSession } from "./remote-session-safety.ts";
import { normalizeProjectPath, sessionArchived, sessionPinned } from "./sidebar-session-groups.ts";
import type { SessionMeta } from "./sidebar-preferences";

// The sidebar can only discover relationships included in the bounded host list.
const MAX_SESSIONS = 100;

export type SidebarCollaborationIndex = ReadonlyMap<string, SessionCollaborationListItem>;
export type CollaborationAttention = "failed" | "permission";

/** Pins (even with the global Pins section hidden) and archived rows stay independent shortcuts. */
export function eligibleCollaborationSessionIds(
  plugins: readonly PluginSummary[],
  lists: readonly (readonly SessionSummary[])[],
  meta: Readonly<Record<string, SessionMeta>>,
): Set<string> {
  const eligible = new Set<string>();
  const optedIn = plugins.filter((plugin) => plugin.enabled && plugin.sessionCollaborationSidebar === true);
  if (!optedIn.length) return eligible;
  for (const list of lists) {
    for (const session of list) {
      if (eligible.has(session.id) || isRemoteSession(session) ||
          session.source === "pi-native" || session.id.startsWith("native-pi:") ||
          sessionPinned(session, meta[session.id]) || sessionArchived(session, meta[session.id])) continue;
      const path = normalizeProjectPath(session.projectPath);
      if (optedIn.some((plugin) => isActiveInProject(plugin, path))) eligible.add(session.id);
    }
  }
  return eligible;
}

/**
 * Refresh key for the sidebar collaboration read. It changes only when an
 * eligible session appears, disappears, or updates, so unrelated session
 * list refreshes keep the previous collaboration snapshot.
 */
export function collaborationRefreshKey(
  sessions: readonly SessionSummary[],
  eligible: ReadonlySet<string>,
): string {
  const parts: string[] = [];
  for (const session of sessions) {
    if (eligible.has(session.id)) {
      parts.push(`${session.id}\u0000${session.updatedAt}\u0000${session.messageCount}`);
    }
  }
  return parts.join("\u0001");
}

export function indexSidebarCollaborations(
  items: readonly SessionCollaborationListItem[],
  eligible: ReadonlySet<string>,
): SidebarCollaborationIndex {
  return new Map(items.slice(0, MAX_SESSIONS).filter((item) => eligible.has(item.sessionId)).map((item) => [item.sessionId, item]));
}

export type SidebarSessionFamily = { session: SessionSummary; children: SessionSummary[] };

/** Only reciprocal references inside this list's complete candidate set are edges. */
export function projectSessionCollaborationSidebarRows(
  sessions: readonly SessionSummary[], index: SidebarCollaborationIndex,
) {
  const visible = new Map(sessions.map((session) => [session.id, session]));
  const children = new Map<string, SessionSummary[]>();
  const nested = new Set<string>();
  for (const session of sessions) {
    const creator = index.get(session.id)?.createdBySession;
    if (!creator || creator.available === false) continue;
    const parent = visible.get(creator.sessionId);
    if (!parent || normalizeProjectPath(parent.projectPath) !== normalizeProjectPath(session.projectPath)) continue;
    const hostParent = index.get(parent.id);
    if (!hostParent || hostParent.createdBySession) continue;
    const confirmed = hostParent.createdSessions?.some((ref) =>
      ref.sessionId === session.id && ref.available !== false);
    if (!confirmed) continue;
    const siblings = children.get(parent.id) ?? [];
    siblings.push(session);
    children.set(parent.id, siblings);
    nested.add(session.id);
  }
  return sessions.filter((session) => !nested.has(session.id)).map((session) => ({
    session, children: children.get(session.id) ?? [],
  }));
}

export function collaborationAttention(
  status: SessionCollaborationListItem["status"] | undefined, pendingPermission: boolean, running: boolean,
): CollaborationAttention | undefined {
  if (pendingPermission || status === "waiting_permission") return "permission";
  if (status === "failed" && !running) return "failed";
  return undefined;
}
