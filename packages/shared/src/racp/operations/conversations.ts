import Type from "typebox";

import type { SessionCollaborationSummary } from "../../session-collaboration.js";
import type { AgentStopSubagentsResponse, SubagentLiveSummary } from "../../types/agent.js";
import type { BackgroundTaskOutput, BackgroundTasksListResult } from "../../types/background-tasks.js";
import type { ComposerCommand } from "../../types/composer.js";
import type { FsChatRefResolveResult, FsIndexResult, TokenUsageHistoryResult } from "../../types/filesystem.js";
import type { SessionUsageCost, UiMessage } from "../../types/messages.js";
import type { ImportCandidate, ImportRunResult, ImportSource } from "../../types/session-import.js";
import type { GoalResult, GoalSetStatusResult, SessionGoalStatus } from "../../types/session-goal.js";
import type { SessionSearchContext, SessionSearchContextRequest } from "../../types/sessions.js";
import type { ReviewChangesPage, ReviewContextLines, ReviewContextResult, ReviewFileRollbackResult, ReviewRollbackResult, ReviewTurnsPage } from "../../types/workpanel.js";
import type { WorktreeBehindCounts, WorktreeMergeOutcome, WorktreeMergePreview, WorktreePendingWork, WorktreeProbeResult, WorktreeSetupLog, WorktreeSyncOutcome } from "../../types/worktree.js";
import { EmptyParams, Id, OkResult, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

const Text = Type.String({ minLength: 1, maxLength: 200_000 });
const SessionId = Type.Object({ sessionId: Id }, strict);
const Offset = Type.Optional(Type.Integer({ minimum: 0 }));
const Snapshot = Type.Object({ sessionId: Id, snapshotId: Id }, strict);
const TaskId = Type.Object({ id: Id }, strict);
const nullable = <T extends Type.TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));
const Budget = nullable(Type.Integer({ minimum: 1 }));
const revision = { sessionId: Id, expectedRevision: Type.Integer({ minimum: 0 }) };

const read = { role: "viewer", idempotency: "none" } as const;
const write = { role: "controller", idempotency: "natural" } as const;
const owner = { role: "owner", idempotency: "natural" } as const;

/** What a conversation leads to: its records, work running for it, its goal and its isolated checkout. */
export const conversationOperations = {
  "session/searchContext": defineOperation({
    ...read, params: Type.Object({
      sessionId: Id, messageId: Id, query: Type.String({ maxLength: 1000 }),
      direction: Type.Optional(Type.Unsafe<NonNullable<SessionSearchContextRequest["direction"]>>({ type: "string", enum: ["around", "before", "after"] })),
    }, strict), result: typed<SessionSearchContext>(),
  }),
  "session/usageCost": defineOperation({ ...read, params: SessionId, result: typed<SessionUsageCost>() }),
  "session/collaboration": defineOperation({ ...read, params: SessionId, result: typed<SessionCollaborationSummary>() }),
  /** Into a project of `project/catalog`, or with `null` out of one. Refused while a turn runs. */
  "session/moveProject": defineOperation({ ...write, params: Type.Object({ sessionId: Id, projectId: Type.Union([Id, Type.Null()]) }, strict), result: OkResult }),
  "session/deleteMessage": defineOperation({ ...write, params: Type.Object({ sessionId: Id, messageId: Id }, strict), result: typed<{ ok: true; deleted: boolean; deletedCount: number }>() }),
  /** Rewrites the whole transcript, unlike the edits a reader makes one by one. */
  "session/replaceMessages": defineOperation({ ...owner, params: Type.Object({ sessionId: Id, messages: Type.Array(Type.Unsafe<UiMessage>({ type: "object" }), { maxItems: 10_000 }) }, strict), result: typed<unknown>() }),
  /** Conversations of other tools on the Host; an import takes only what the last scan found. */
  "session/importScan": defineOperation({ role: "owner", idempotency: "none", params: EmptyParams, result: typed<{ sessions: ImportCandidate[]; truncated?: Partial<Record<ImportSource, number>> }>() }),
  "session/importRun": defineOperation({
    role: "owner", idempotency: "key", params: Type.Object({ items: Type.Array(Type.Unsafe<ImportCandidate>({ type: "object" }), { maxItems: 5000 }) }, strict), result: typed<ImportRunResult>(),
  }),

  "turn/reorder": defineOperation({ role: "controller", idempotency: "key", params: Type.Object({ turnId: Id, direction: Type.Union([Type.Literal("up"), Type.Literal("down")]) }, strict), result: typed<{ moved: boolean }>() }),
  "subagentRun/list": defineOperation({ ...read, params: SessionId, result: typed<{ subagents: SubagentLiveSummary[]; pendingDeliveryCount: number }>() }),
  "subagentRun/stop": defineOperation({ ...write, params: Type.Object({ sessionId: Id, delegationIds: Type.Optional(Type.Array(Id, { minItems: 1, maxItems: 100 })) }, strict), result: typed<AgentStopSubagentsResponse>() }),
  "backgroundTask/list": defineOperation({ ...read, params: EmptyParams, result: typed<BackgroundTasksListResult>() }),
  "backgroundTask/output": defineOperation({ ...read, params: Type.Object({ id: Id, stdoutOffset: Offset, stderrOffset: Offset }, strict), result: typed<BackgroundTaskOutput>() }),
  "backgroundTask/stop": defineOperation({ ...write, params: TaskId, result: typed<{ ok: boolean; found: boolean }>() }),
  "backgroundTask/stopSession": defineOperation({ ...write, params: SessionId, result: typed<{ ok: boolean; stopped: number }>() }),
  "backgroundTask/cancelContinuation": defineOperation({ ...write, params: TaskId, result: OkResult }),

  "goal/get": defineOperation({ ...read, params: SessionId, result: typed<GoalResult>() }),
  "goal/start": defineOperation({
    role: "controller", idempotency: "key",
    params: Type.Object({ sessionId: Id, objective: Text, acceptance: nullable(Text), budget: Type.Optional(Type.Object({ maxTurns: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]), maxTokens: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]) }, strict)) }, strict),
    result: typed<GoalResult>(),
  }),
  /** `expectedRevision` is the goal as the client saw it; a newer one answers `CONFLICT`. */
  "goal/update": defineOperation({ ...write, params: Type.Object({ ...revision, objective: Type.Optional(Text), acceptance: nullable(Text), maxTurns: Budget, maxTokens: Budget }, strict), result: typed<GoalResult>() }),
  "goal/setStatus": defineOperation({ ...write, params: Type.Object({ ...revision, status: Type.Unsafe<SessionGoalStatus>({ type: "string", maxLength: 32 }) }, strict), result: typed<GoalSetStatusResult>() }),
  "goal/clear": defineOperation({ ...write, params: SessionId, result: OkResult }),

  /** An isolated session's checkout, never by path. */
  "worktree/preview": defineOperation({ ...read, params: SessionId, result: typed<WorktreeMergePreview>() }),
  /** Lands exactly what `previewToken` showed. */
  "worktree/merge": defineOperation({ ...write, params: Type.Object({ sessionId: Id, previewToken: Id }, strict), result: typed<WorktreeMergeOutcome>() }),
  "worktree/sync": defineOperation({ ...write, params: SessionId, result: typed<WorktreeSyncOutcome>() }),
  "worktree/behind": defineOperation({ ...read, params: SessionId, result: typed<{ commits: number }>() }),
  "worktree/behindAll": defineOperation({ ...read, params: EmptyParams, result: typed<WorktreeBehindCounts>() }),
  "worktree/pendingWork": defineOperation({ ...read, params: SessionId, result: typed<WorktreePendingWork>() }),
  "worktree/setupLog": defineOperation({ ...read, params: SessionId, result: typed<WorktreeSetupLog>() }),
  "worktree/probe": defineOperation({ ...read, params: Type.Object({ projectId: Id }, strict), result: typed<WorktreeProbeResult>() }),
  /** A command the Host runs in every new checkout. */
  "worktree/setupCommandGet": defineOperation({ role: "owner", idempotency: "none", params: Type.Object({ projectId: Id }, strict), result: typed<{ command: string | null }>() }),
  "worktree/setupCommandSet": defineOperation({ ...owner, params: Type.Object({ projectId: Id, command: Type.Union([Type.String({ maxLength: 8192 }), Type.Null()]) }, strict), result: OkResult }),

  /** Finds the file a message names. An exact absolute path may lie outside the project, so this is the owner's. */
  "workspace/resolveRef": defineOperation({
    role: "owner", idempotency: "none", params: Type.Object({ sessionId: Id, ref: Type.String({ minLength: 1, maxLength: 4096 }), allowDirectory: Type.Optional(Type.Boolean()) }, strict), result: typed<FsChatRefResolveResult>(),
  }),
  "workspace/index": defineOperation({ ...read, params: SessionId, result: typed<FsIndexResult>() }),
  "workspace/search": defineOperation({ ...read, params: Type.Object({ sessionId: Id, query: Type.String({ maxLength: 1000 }) }, strict), result: typed<FsIndexResult>() }),
  "workspace/reviewTurns": defineOperation({ ...read, params: Type.Object({ sessionId: Id, before: Type.Optional(Type.Number()), limit: Offset }, strict), result: typed<ReviewTurnsPage>() }),
  "workspace/reviewChanges": defineOperation({ ...read, params: Type.Object({ sessionId: Id, turnId: Type.Optional(Id), snapshotId: Type.Optional(Id), offset: Offset, limit: Offset }, strict), result: typed<ReviewChangesPage>() }),
  "workspace/reviewContext": defineOperation({ ...read, params: Type.Object({ sessionId: Id, snapshotId: Id, context: Type.Unsafe<ReviewContextLines>({}) }, strict), result: typed<ReviewContextResult>() }),
  "workspace/reviewRollback": defineOperation({ ...write, params: Snapshot, result: typed<ReviewRollbackResult>() }),
  "workspace/reviewRollbackFile": defineOperation({ ...write, params: Snapshot, result: typed<ReviewFileRollbackResult>() }),

  /** Without a session, those a new conversation would offer. */
  "composer/commands": defineOperation({ ...read, params: Type.Object({ sessionId: Type.Optional(Id), mode: Type.Optional(Id), skillsOnly: Type.Optional(Type.Boolean()) }, strict), result: typed<{ commands: ComposerCommand[] }>() }),
  "stat/getTokenUsageHistory": defineOperation({
    ...read, params: Type.Object({ startDate: Type.Optional(Type.Number()), endDate: Type.Optional(Type.Number()), bucket: Type.Optional(Type.Union([Type.Literal("day"), Type.Literal("week"), Type.Literal("month")])) }, strict),
    result: typed<TokenUsageHistoryResult>(),
  }),
};
