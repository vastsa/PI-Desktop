import { basename } from "node:path";
import { createHash } from "node:crypto";

import type {
  PendingToolRequest,
  QueueStore,
  QueuedTurnRecord,
  SessionPort,
  SessionSummary,
} from "@pi-desktop/agent-host";
import { RacpError } from "@pi-desktop/agent-host";
import { ErrorCodes, normalizeBuiltinMode } from "@pi-desktop/shared";
import type {
  RacpItemSummary,
  RacpPermissionMode,
  UiMessage,
  VoiceOrigin,
} from "@pi-desktop/shared";

import { isPermissionCeiling } from "./turn-permission-ceiling.js";

/** Rust host-core over stdio JSON-RPC, as the ports below need it. */
export type HostRpc = {
  call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
};

export type HostSessionRecord = {
  id: string;
  title?: string;
  projectId?: string;
  projectPath?: string;
  mode?: string;
  permissionMode?: string;
  planningState?: string;
  createdAt?: string;
  updatedAt?: string;
  messages?: UiMessage[];
};

/** Opaque Main/Host authorization fingerprint; never send the source identity to the renderer or model. */
export function sessionWorkspaceIdentity(input: {
  projectId?: unknown;
  projectPath?: unknown;
}): string | null {
  const projectId =
    typeof input.projectId === "string" ? input.projectId.trim() : "";
  const projectPath =
    typeof input.projectPath === "string" ? input.projectPath.trim() : "";
  if (!projectId && !projectPath) return null;
  return createHash("sha256")
    .update(JSON.stringify([projectId, projectPath]))
    .digest("hex");
}

export function requireHostRpc(getHost: () => HostRpc | null): HostRpc {
  const host = getHost();
  if (!host)
    throw new RacpError("AGENT_UNAVAILABLE", "host is not running", {
      retriable: true,
    });
  return host;
}

export function toSessionSummary(record: HostSessionRecord): SessionSummary {
  const mode = normalizeBuiltinMode(record.mode);
  const permissionMode: RacpPermissionMode =
    record.permissionMode === "accept-edits" || record.permissionMode === "auto"
      ? record.permissionMode
      : "ask";
  const planningState =
    record.planningState === "planning" ||
    record.planningState === "awaiting_approval"
      ? record.planningState
      : "inactive";
  return {
    id: record.id,
    title: record.title ?? "",
    ...(record.projectId ? { projectId: record.projectId } : {}),
    workspaceIdentity: sessionWorkspaceIdentity(record),
    ...(record.projectPath
      ? { workspaceLabel: basename(record.projectPath) }
      : {}),
    mode,
    permissionMode,
    planningState,
    createdAt: record.createdAt ?? new Date(0).toISOString(),
    updatedAt:
      record.updatedAt ?? record.createdAt ?? new Date(0).toISOString(),
  };
}

export function toRacpItem(message: UiMessage): RacpItemSummary {
  const turnId = (message as { turnId?: string }).turnId ?? "";
  return {
    id: message.id,
    turnId,
    itemType: "message",
    status: message.status === "streaming" ? "streaming" : "completed",
    createdAt: message.createdAt,
    ...(message.parentToolCallId
      ? { parentToolCallId: message.parentToolCallId }
      : {}),
    ...(message.nestedParentToolCallId
      ? { nestedParentToolCallId: message.nestedParentToolCallId }
      : {}),
    ...(message.agentName ? { agentName: message.agentName } : {}),
    content: message,
  };
}

/**
 * host-core keys a session by its project path; RACP exposes the project id
 * (spec §5.1), so summaries are decorated from the projects table. A path
 * with no row (a session whose project was removed) simply has no id.
 */
export async function withSessionProjectIds(
  host: HostRpc,
  records: HostSessionRecord[],
): Promise<SessionSummary[]> {
  const needsLookup = records.some(
    (record) => record.projectPath && !record.projectId,
  );
  const byPath = new Map<string, string>();
  if (needsLookup) {
    // Best effort: decoration must never break the session read itself.
    // Hosts that predate the projects table (or harnesses / reduced-RPC
    // connections) reject `projects.list`; an undecorated summary only loses
    // its group affiliation, while a thrown error wedges prompt admission.
    try {
      const { projects } = await host.call<{ projects?: ProjectRow[] }>(
        "projects.list",
        {},
      );
      for (const project of projects ?? [])
        byPath.set(project.path, String(project.id));
    } catch {}
  }
  return records.map((record) => {
    const summary = toSessionSummary(record);
    // An authoritative projectId on the record itself wins; the byPath
    // fallback only fills in records whose id is missing (otherwise a
    // mixed batch would overwrite explicit ids that happen to share a
    // path with a projects.list row).
    if (record.projectId) return summary;
    const projectId = record.projectPath
      ? byPath.get(record.projectPath)
      : undefined;
    return projectId ? { ...summary, projectId } : summary;
  });
}

type ProjectRow = { id: number; path: string; name?: string };

/** Limit only the message projection; launch settings and checkpoint data are unchanged. */
const SESSION_METADATA_WINDOW = { messageLimit: 1, contentLimit: 1 } as const;

type HostHistoryPage = { messages: UiMessage[]; hasMoreBefore: boolean };

/** Session metadata and logical history pages from host-core. */
export function createHostSessionPort(getHost: () => HostRpc | null): SessionPort {
  return {
    async get(sessionId) {
      const host = getHost();
      if (!host) return null;
      const { session: record } = await host.call<{ session?: HostSessionRecord | null }>(
        "session.get",
        { id: sessionId, ...SESSION_METADATA_WINDOW },
      );
      if (!record) return null;
      // Attach consumers replace their cached summary with this one, so the
      // project id must survive the same decoration as `session/list`.
      return (await withSessionProjectIds(host, [record]))[0] ?? null;
    },
    async containsMessage(sessionId, messageId) {
      const host = requireHostRpc(getHost);
      const result = await host.call<{ contains: boolean }>("session.containsMessage", {
        id: sessionId,
        messageId,
      });
      return result.contains;
    },
    async history(sessionId, { limit, beforeItemId, navigation }) {
      const host = getHost();
      if (!host) return { items: [], hasMore: false };

      let messageLimit = Number.isFinite(limit) ? Math.max(1, Math.min(1_000, Math.floor(limit))) : 1;
      if (navigation && "outlineOffset" in navigation) {
        const page = await host.call<{ messages: UiMessage[]; hasMore?: boolean }>("session.outline", {
          id: sessionId, offset: navigation.outlineOffset, limit: Math.min(200, messageLimit),
        });
        return { items: page.messages.map(toRacpItem), hasMore: page.hasMore === true, navigation: { outline: true } };
      }
      if (navigation) {
        const { session } = await host.call<{ session: import("@pi-desktop/shared").SessionDetail | null }>("session.get", {
          id: sessionId, messageLimit: Math.min(200, messageLimit), contentLimit: 64 * 1024,
          ...("around" in navigation ? { messageAround: navigation.around } : { messageBefore: navigation.end }),
        });
        if (!session) throw new RacpError("NOT_FOUND", "History target not found");
        return {
          items: session.messages.map(toRacpItem), hasMore: session.hasMoreBefore === true,
          navigation: { start: session.messageStart ?? 0, end: session.messageEnd ?? 0, hasMoreAfter: session.hasMoreAfter === true },
        };
      }
      for (;;) {
        try {
          const page = await host.call<HostHistoryPage>("session.historyPage", {
            id: sessionId,
            messageLimit,
            ...(beforeItemId !== undefined ? { beforeItemId } : {}),
          });
          return { items: page.messages.map(toRacpItem), hasMore: page.hasMoreBefore };
        } catch (error) {
          const failure = error as { errorCode?: unknown; data?: { errorCode?: unknown } } | null;
          if ((failure?.data?.errorCode ?? failure?.errorCode) !== ErrorCodes.LIMIT_EXCEEDED || messageLimit === 1) {
            throw error;
          }
          messageLimit = Math.max(1, Math.floor(messageLimit / 2));
        }
      }
    },
  };
}

export type HostQueueEntry = {
  id: string;
  sessionId: string;
  principal: string;
  idempotencyKey?: string;
  inputHash: string;
  content: string;
  startGoal?: boolean;
  sessionMessageId?: string;
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: unknown;
  permissionMode: string;
  permissionCeiling?: string;
  position: number;
  priority?: number;
  steerAttempted?: boolean;
  steeringMessageId?: string;
  createdAt: string;
};

export function fromHostQueueEntry(entry: HostQueueEntry): QueuedTurnRecord {
  const permissionMode: RacpPermissionMode =
    entry.permissionMode === "accept-edits" || entry.permissionMode === "auto"
      ? entry.permissionMode
      : "ask";
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    principalSubject: entry.principal,
    content: entry.content,
    startGoal: entry.startGoal === true,
    ...(entry.sessionMessageId
      ? { sessionMessageId: entry.sessionMessageId }
      : {}),
    ...(entry.userMessageId ? { userMessageId: entry.userMessageId } : {}),
    ...(entry.voiceOrigin ? { voiceOrigin: entry.voiceOrigin } : {}),
    ...(Array.isArray(entry.attachments)
      ? { attachments: entry.attachments as QueuedTurnRecord["attachments"] }
      : {}),
    effectivePermissionMode: permissionMode,
    ...(entry.permissionCeiling !== undefined
      ? { permissionCeiling: isPermissionCeiling(entry.permissionCeiling) ? entry.permissionCeiling : "ask" }
      : {}),
    ...(entry.idempotencyKey ? { idempotencyKey: entry.idempotencyKey } : {}),
    inputHash: entry.inputHash,
    ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
    ...(typeof entry.steerAttempted === "boolean" ? { steerAttempted: entry.steerAttempted } : {}),
    ...(entry.steeringMessageId ? { steeringMessageId: entry.steeringMessageId } : {}),
    createdAt: Date.parse(entry.createdAt) || 0,
  };
}

/** The Host-owned turn queue persisted by host-core (schema v15, ADR 0213). */
export function createHostQueueStore(
  getHost: () => HostRpc | null,
): QueueStore {
  return {
    claimRemovesDelivery: true,
    async listAll(sessionId) {
      const host = requireHostRpc(getHost);
      const result = await host.call<{ entries: HostQueueEntry[] }>(
        "session.queueList", sessionId ? { sessionId } : {},
      );
      return (result.entries ?? []).map(fromHostQueueEntry);
    },
    async push(record) {
      const { entry } = await requireHostRpc(getHost).call<{ entry: HostQueueEntry }>("session.queuePush", {
        id: record.id,
        sessionId: record.sessionId,
        principal: record.principalSubject,
        ...(record.idempotencyKey
          ? { idempotencyKey: record.idempotencyKey }
          : {}),
        inputHash: record.inputHash,
        content: record.content,
        ...(record.startGoal ? { startGoal: true } : {}),
        ...(record.sessionMessageId
          ? { sessionMessageId: record.sessionMessageId }
          : {}),
        ...(record.userMessageId
          ? { userMessageId: record.userMessageId }
          : {}),
        ...(record.voiceOrigin ? { voiceOrigin: record.voiceOrigin } : {}),
        ...(record.attachments ? { attachments: record.attachments } : {}),
        permissionMode: record.effectivePermissionMode,
        ...(record.permissionCeiling ? { permissionCeiling: record.permissionCeiling } : {}),
      });
      if (record.sessionMessageId) return fromHostQueueEntry(entry);
    },
    async remove(id) {
      const result = await requireHostRpc(getHost).call<{ removed?: boolean }>(
        "session.queueRemove",
        { id },
      );
      return result.removed === true;
    },
    async prioritize(id) {
      const { entry } = await requireHostRpc(getHost).call<{ entry?: HostQueueEntry }>(
        "session.queuePrioritize",
        { id },
      );
      return entry?.steeringMessageId ? { steeringMessageId: entry.steeringMessageId } : undefined;
    },
    async reorder(id, direction) {
      const result = await requireHostRpc(getHost).call<{ moved?: boolean }>(
        "session.queueReorder",
        {
          id,
          direction,
        },
      );
      return result.moved === true;
    },
    async markSteering(id, attempted) {
      await requireHostRpc(getHost).call("session.queueSteerAttempt", { id, attempted });
    },
  };
}

/** Open tool requests as Host state (`permissions.pending`). */
export async function listPendingToolRequests(
  getHost: () => HostRpc | null,
  sessionId?: string,
): Promise<PendingToolRequest[]> {
  const host = getHost();
  if (!host) return [];
  const result = await host.call<{ requests?: PendingToolRequest[] }>(
    "permissions.pending",
    {
      ...(sessionId ? { sessionId } : {}),
    },
  );
  return result.requests ?? [];
}
