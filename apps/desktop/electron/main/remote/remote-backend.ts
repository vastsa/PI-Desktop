/**
 * The remote backend: translates one paired host's renderer IPC calls into RACP
 * requests and reshapes the results into the exact response shapes the renderer
 * already expects from the local handlers. One instance serves every session of
 * a host; the owning host session id is derived from each call's arguments, so
 * the same instance is registered under each of the host's session ids.
 *
 * Ownership stays inside the frozen architecture: this runs in Electron Main and
 * speaks RACP-WS to the remote `pi-host`; the renderer is unaware of the
 * transport (spec §3.4). Unsupported remote channels fail closed in the router.
 */
import { ErrorCodes, IPC } from "@pi-desktop/shared";
import type {
  AgentCompactResponse,
  AgentPromptRequest,
  AgentPromptResponse,
  AgentQueuePushRequest,
  AgentStatus,
  AgentStopResponse,
  AskToolResolution,
  PlanResolutionResult,
  PlanResolveRequest,
  QueuedTurnSummary,
  RacpApprovalResult,
  RacpRequestContext,
  RacpSession,
  RacpSessionSnapshot,
  RacpTurn,
  SessionDetail,
  SessionSummary,
  ToolPermissionResolution,
} from "@pi-desktop/shared";
import type { RemoteBackend } from "./backend-router.js";
import {
  makeRemoteSessionId,
  parseRemoteApprovalRequestId,
  parseRemoteSessionId,
  sessionIdForCall,
} from "./backend-router.js";
import { racpSessionToSummary, snapshotToSessionDetail } from "./remote-transcript.js";
import { createRemoteHistory, type RemoteHistoryReadOptions } from "./remote-history.js";

/** The subset of `RacpClient` this backend needs; kept minimal for testing. */
export type RemoteRacpClient = {
  request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
};

export type RemoteBackendOptions = {
  /** The host's routing key; the outward id of a forked session reuses it. */
  hostKey: string;
  client: RemoteRacpClient;
  hostLabel?: string;
  onSnapshot?: (snapshot: RacpSessionSnapshot) => void;
  /**
   * Called after the Host confirms a `session/delete`. RACP publishes no delete
   * event, so this is the only signal that the row left the host and must be
   * dropped from this desktop's cached lists.
   */
  onSessionDeleted?: (hostSessionId: string) => void;
  /** Injectable id source for RACP request contexts; defaults to a UUID. */
  newRequestId?: () => string;
};

type AttachResultLike = { session: RacpSession; snapshot?: RacpSessionSnapshot };

function capabilityUnavailable(message: string): Error {
  return Object.assign(new Error(message), {
    errorCode: ErrorCodes.CAPABILITY_UNAVAILABLE,
  });
}

/** The channels a remote host serves; every other channel stays local. */
const HANDLED_CHANNELS: ReadonlySet<string> = new Set([
  IPC.invoke.agentPrompt,
  IPC.invoke.agentQueuePush,
  IPC.invoke.agentQueueList,
  IPC.invoke.agentQueueRemove,
  IPC.invoke.agentStop,
  IPC.invoke.agentAbort,
  IPC.invoke.agentCompact,
  IPC.invoke.agentGetStatus,
  IPC.invoke.agentSteer,
  IPC.invoke.sessionGet,
  IPC.invoke.sessionConfigure,
  IPC.invoke.sessionFork,
  IPC.invoke.sessionRename,
  IPC.invoke.sessionDeriveTitle,
  IPC.invoke.sessionDelete,
  IPC.invoke.toolResolvePermission,
  IPC.invoke.askToolResolve,
  IPC.invoke.plansResolve,
  IPC.invoke.plansPending,
  IPC.invoke.fsList,
  IPC.invoke.fsRead,
  IPC.invoke.workspaceDiff,
]);

export function createRemoteBackend(options: RemoteBackendOptions): RemoteBackend {
  const { hostKey, client } = options;
  const newRequestId = options.newRequestId ?? (() => globalThis.crypto.randomUUID());
  const history = createRemoteHistory(options);
  const context = (idempotencyKey?: string): RacpRequestContext => ({
    requestId: newRequestId(),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });

  /** The remote-visible id for a call, or throw if it names no remote session. */
  const remoteIdFor = (args: readonly unknown[]): string => {
    const id = sessionIdForCall(args);
    if (!id) {
      throw Object.assign(new Error("call does not address a remote session"), {
        errorCode: ErrorCodes.INTERNAL,
      });
    }
    return id;
  };

  /** The host's own session id (the router only forwards remote-prefixed ids). */
  const hostIdFor = (args: readonly unknown[]): string => {
    const parsed = parseRemoteSessionId(remoteIdFor(args));
    if (!parsed) {
      throw Object.assign(new Error("malformed remote session id"), {
        errorCode: ErrorCodes.INTERNAL,
      });
    }
    return parsed.hostSessionId;
  };

  /** Resolve the turn to act on: an explicit id, else the session's active turn. */
  const resolveTurnId = async (
    hostSessionId: string,
    turnId?: string,
  ): Promise<string | undefined> => {
    if (turnId) return turnId;
    const { session } = await client.request<{ session: RacpSession }>("session/get", {
      sessionId: hostSessionId,
    });
    return session.activeTurnId;
  };

  const startTurn = async (
    req: AgentPromptRequest | AgentQueuePushRequest,
    admission: "reject_if_busy" | "queue",
  ): Promise<{ accepted: boolean; turn: RacpTurn }> => {
    if ("attachments" in req && req.attachments?.length) {
      throw capabilityUnavailable("this remote host does not accept attachments");
    }
    const hostSessionId = parseRemoteSessionId(req.sessionId)?.hostSessionId;
    if (!hostSessionId) {
      throw Object.assign(new Error("malformed remote session id"), {
        errorCode: ErrorCodes.INTERNAL,
      });
    }
    const idempotencyKey = "idempotencyKey" in req ? req.idempotencyKey : undefined;
    return client.request("turn/start", {
      sessionId: hostSessionId,
      admission,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      input: {
        text: req.content,
        ...(req.sessionMessageId ? { sessionMessageId: req.sessionMessageId } : {}),
        ...("messageId" in req && req.messageId ? { messageId: req.messageId } : {}),
      },
      context: context(idempotencyKey),
    });
  };

  const invoke = async (channel: string, args: readonly unknown[]): Promise<unknown> => {
    switch (channel) {
      case IPC.invoke.agentPrompt: {
        const { accepted, turn } = await startTurn(args[0] as AgentPromptRequest, "reject_if_busy");
        return { accepted, turnId: turn.id } satisfies AgentPromptResponse;
      }
      case IPC.invoke.agentQueuePush: {
        const req = args[0] as AgentQueuePushRequest;
        const { turn } = await startTurn(req, "queue");
        // The prompt text is known here (the snapshot's queued turns do not carry
        // it), so the pushed entry renders with its content immediately.
        return {
          id: turn.id,
          sessionId: req.sessionId,
          content: req.content,
          ...(req.sessionMessageId ? { sessionMessageId: req.sessionMessageId } : {}),
          position: turn.queuePosition ?? 0,
          createdAt: new Date().toISOString(),
        } satisfies QueuedTurnSummary;
      }
      case IPC.invoke.agentQueueRemove: {
        const request = args[0] as { turnId?: unknown };
        const turnId = typeof request.turnId === "string" ? request.turnId.trim() : "";
        if (!turnId || turnId.length > 256) {
          throw Object.assign(new Error("queued turn id is invalid"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
        }
        await client.request("turn/cancel", { turnId, context: context() });
        return { ok: true };
      }
      case IPC.invoke.agentQueueList: {
        const remoteSessionId = remoteIdFor(args);
        const request = args[0] as { attach?: boolean };
        const attachParams = {
          sessionId: parseRemoteSessionId(remoteSessionId)!.hostSessionId,
          includeSnapshot: true,
        };
        let attach: AttachResultLike;
        try {
          attach = await client.request<AttachResultLike>("session/attach", {
            ...attachParams,
            // Viewing never resumes a held queue; the owner attach below does.
            role: request.attach ? "owner" : "viewer",
          });
        } catch (error) {
          const code = error && typeof error === "object"
            ? (error as { code?: unknown; errorCode?: unknown }).code ??
              (error as { errorCode?: unknown }).errorCode
            : undefined;
          if (code !== "FORBIDDEN") throw error;
          // A controller/approver device cannot assume the owner role, and an
          // older Host also rejects a controller asking for viewer. Its own
          // highest role is the attach the Host would have picked anyway.
          attach = await client.request<AttachResultLike>("session/attach", attachParams);
        }
        const entries: QueuedTurnSummary[] = (attach.snapshot?.queuedTurns ?? []).map(
          (turn, index) => ({
            id: turn.id,
            sessionId: remoteSessionId,
            // RACP turns do not carry the queued prompt text; the entry still
            // renders with its position and id, and live pushes fill content.
            content: "",
            position: turn.queuePosition ?? index + 1,
            createdAt: turn.startedAt ?? new Date().toISOString(),
          }),
        );
        return { entries };
      }
      case IPC.invoke.agentStop: {
        const req = args[0] as { sessionId: string; turnId?: string };
        const turnId = await resolveTurnId(hostIdFor(args), req.turnId);
        if (!turnId) return { requested: false } satisfies AgentStopResponse;
        await client.request("turn/stop", { turnId });
        return { requested: true } satisfies AgentStopResponse;
      }
      case IPC.invoke.agentAbort: {
        const req = args[0] as { sessionId: string; turnId?: string };
        const turnId = await resolveTurnId(hostIdFor(args), req.turnId);
        if (!turnId) return { aborted: false };
        await client.request("turn/interrupt", { turnId });
        return { aborted: true };
      }
      case IPC.invoke.agentCompact: {
        await client.request("session/compact", { sessionId: hostIdFor(args) });
        return { accepted: true } satisfies AgentCompactResponse;
      }
      case IPC.invoke.agentGetStatus: {
        const remoteSessionId = remoteIdFor(args);
        const { session } = await client.request<{ session: RacpSession }>("session/get", {
          sessionId: parseRemoteSessionId(remoteSessionId)!.hostSessionId,
        });
        const status: AgentStatus = {
          sessionId: remoteSessionId,
          isRunning: session.status === "running",
          ...(session.activeTurnId ? { currentTurnId: session.activeTurnId } : {}),
          pendingToolConfirmations: session.status === "waiting_permission" ? 1 : 0,
          planningState: session.planningState,
        };
        return { status };
      }
      case IPC.invoke.agentSteer:
        // Steering an in-flight turn is a local sidecar affordance with no RACP
        // operation; the renderer already guards it behind a capability check.
        throw capabilityUnavailable("steering is not available on a remote host");
      case IPC.invoke.sessionGet: {
        const remoteSessionId = remoteIdFor(args);
        const input = typeof args[0] === "object" ? args[0] as RemoteHistoryReadOptions : {};
        return { session: await history.read(remoteSessionId, hostIdFor(args), input) };
      }
      case IPC.invoke.fsList:
      case IPC.invoke.fsRead:
      case IPC.invoke.workspaceDiff: {
        const input = args[0] as { path?: unknown };
        const path = input.path ?? "";
        if (typeof path !== "string" || path.length > 4096 || path.includes("\0")) {
          throw Object.assign(new Error("invalid remote path"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
        }
        const method = channel === IPC.invoke.fsList ? "workspace/list"
          : channel === IPC.invoke.fsRead ? "workspace/read" : "workspace/diff";
        return client.request(method, { sessionId: hostIdFor(args), ...(method !== "workspace/diff" ? { path } : {}) });
      }
      case IPC.invoke.sessionConfigure: {
        const remoteSessionId = remoteIdFor(args);
        const config = (args[1] ?? {}) as Partial<
          Pick<SessionSummary, "mode" | "providerId" | "modelId" | "thinkingLevel" | "permissionMode" | "fastMode">
        >;
        if (
          config.providerId !== undefined ||
          config.modelId !== undefined ||
          config.thinkingLevel !== undefined ||
          config.fastMode !== undefined
        ) {
          throw capabilityUnavailable("remote sessions use the Host model configuration");
        }
        const { session } = await client.request<{ session: RacpSession }>("session/configure", {
          sessionId: parseRemoteSessionId(remoteSessionId)!.hostSessionId,
          ...(config.mode ? { mode: config.mode } : {}),
          ...(config.providerId ? { providerId: config.providerId } : {}),
          ...(config.modelId ? { modelId: config.modelId } : {}),
          ...(config.thinkingLevel ? { thinkingLevel: config.thinkingLevel } : {}),
          ...(config.permissionMode ? { permissionMode: config.permissionMode } : {}),
        });
        return { session: racpSessionToSummary(remoteSessionId, session, 0, options.hostLabel) };
      }
      case IPC.invoke.sessionFork: {
        const req = args[0] as { sessionId: string; title?: string; throughMessageId?: string };
        const { session } = await client.request<{ session: RacpSession }>("session/fork", {
          sessionId: parseRemoteSessionId(req.sessionId)!.hostSessionId,
          ...(req.title ? { title: req.title } : {}),
          ...(req.throughMessageId ? { throughMessageId: req.throughMessageId } : {}),
        });
        // The fork is a new host session; the connection layer registers its
        // backend on the `session.created` event. Attach to build its transcript.
        const forkedRemoteId = makeRemoteSessionId(hostKey, session.id);
        const attach = await client.request<AttachResultLike>("session/attach", {
          sessionId: session.id,
          includeSnapshot: true,
        });
        const detail: SessionDetail = attach.snapshot
          ? snapshotToSessionDetail(forkedRemoteId, attach.snapshot, options.hostLabel)
          : { ...racpSessionToSummary(forkedRemoteId, session, 0, options.hostLabel), messages: [] };
        return { session: detail };
      }
      case IPC.invoke.sessionRename: {
        const title = args[1] as string;
        await client.request("session/rename", { sessionId: hostIdFor(args), title });
        return { ok: true };
      }
      case IPC.invoke.sessionDeriveTitle: {
        const title = args[1] as string;
        const result = await client.request<{ updated?: boolean }>("session/deriveTitle", {
          sessionId: hostIdFor(args),
          title,
        });
        return { updated: result.updated === true };
      }
      case IPC.invoke.sessionDelete: {
        const hostSessionId = hostIdFor(args);
        await client.request("session/delete", { sessionId: hostSessionId });
        options.onSessionDeleted?.(hostSessionId);
        return { ok: true };
      }
      case IPC.invoke.toolResolvePermission: {
        const resolution = args[0] as ToolPermissionResolution;
        const parsed = parseRemoteApprovalRequestId(resolution.requestId);
        if (!parsed) {
          throw Object.assign(new Error("malformed remote approval request id"), {
            errorCode: ErrorCodes.INTERNAL,
          });
        }
        // The local tool decision literals equal the RACP tool decisions exactly.
        await client.request<RacpApprovalResult>("approval/respond", {
          approvalId: parsed.hostApprovalId,
          decision: resolution.decision,
          context: context(),
        });
        return { ok: true };
      }
      case IPC.invoke.askToolResolve: {
        const resolution = args[0] as AskToolResolution;
        // `answers` is `Array<string[] | null>` in both the local and RACP shapes.
        await client.request("input/respond", {
          inputId: parseRemoteApprovalRequestId(resolution.requestId)?.hostApprovalId ?? resolution.requestId,
          answers: resolution.answers,
          context: context(),
        });
        return { ok: true };
      }
      case IPC.invoke.plansResolve: {
        const resolution = args[0] as PlanResolveRequest;
        const result = await client.request<RacpApprovalResult>("approval/respond", {
          approvalId: resolution.proposalId,
          // Contract decisions ("approve"/"reject") equal the plan actions.
          decision: resolution.action,
          ...(resolution.action === "approve"
            ? { permissionMode: resolution.targetPermissionMode }
            : {}),
          context: context(),
        });
        // The authoritative proposal and planning state arrive on the following
        // `session.changed` event, which the event bridge forwards; this return
        // value only dismisses the card optimistically without throwing.
        const now = new Date().toISOString();
        return {
          ok: result.status === "resolved",
          proposal: {
            id: resolution.proposalId,
            sessionId: resolution.sessionId,
            turnId: resolution.turnId,
            toolCallId: resolution.toolCallId,
            kind: "plan",
            title: "",
            markdown: "",
            // `plan` is the host's persisted-Markdown alias of `markdown`; empty
            // is fine — the authoritative snapshot arrives on the follow-up
            // `session.changed` event and replaces this placeholder.
            plan: "",
            question: "",
            version: resolution.version ?? 1,
            status: resolution.action === "approve" ? "approved" : "rejected",
            createdAt: now,
            updatedAt: now,
          },
          state: "inactive",
          action: resolution.action,
          ...(resolution.action === "approve"
            ? { targetPermissionMode: resolution.targetPermissionMode }
            : {}),
        } satisfies PlanResolutionResult;
      }
      case IPC.invoke.plansPending:
        // Pending plan cards are restored from the attach snapshot's approvals by
        // the event bridge, so this on-demand fetch stays empty for remote hosts.
        return { plans: [] };
      default:
        throw Object.assign(new Error(`remote backend has no handler for ${channel}`), {
          errorCode: ErrorCodes.INTERNAL,
        });
    }
  };

  return {
    handles: (channel: string) => HANDLED_CHANNELS.has(channel),
    invoke,
  };
}
