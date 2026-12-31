import Type from "typebox";

import type { SessionCollaborationList } from "../../session-collaboration.js";
import type { ExpertCatalogEntry, ExpertConfirmationRequest, ExpertResolutionStatus, SessionTaskSlot } from "../../session-experts.js";
import type { ModeControlAction, ModeResolveAction, ModeRun } from "../../types/mode-runs.js";
import type { RemoteHostBrowseProjectsResult, RemoteHostCreateSessionRequest, RemoteHostCreateSessionResult, RemoteHostProjectsResult, RemoteHostRegisterProjectResult, RemoteHostSessionsResult, RemoteHostSyncProvidersResult } from "../../types/remote-host.js";
import type { SpeechStatus } from "../../types/speech.js";
import type { ProjectGroupRecord } from "../../types/workspace.js";
import { EmptyParams, Id, OkResult, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

const Text = Type.String({ minLength: 1, maxLength: 200_000 });
const SessionId = Type.Object({ sessionId: Id }, strict);
const ModeId = Type.Object({ id: Id }, strict);
const Host = { hostKey: Type.String({ minLength: 1, maxLength: 200 }) };
const Path = Type.String({ minLength: 1, maxLength: 4096 });
const Limit = Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]);
const run = { sessionId: Id, runId: Id, expectedRevision: Type.Integer({ minimum: 1 }) };
const Run = typed<{ run?: ModeRun | null; continue?: boolean }>();
const Slot = typed<{ ok: true; task: SessionTaskSlot }>();

const read = { role: "viewer", idempotency: "none" } as const;
const write = { role: "controller", idempotency: "natural" } as const;
const once = { role: "controller", idempotency: "key" } as const;
const decide = { role: "approver", idempotency: "natural" } as const;
const owned = { role: "owner", idempotency: "natural" } as const;

/** Who works in a conversation and how: experts, Plan and Goal, staged modes, extensions and speech. */
export const agentWorkOperations = {
  "expert/list": defineOperation({ ...read, params: Type.Object({ projectId: Type.Optional(Id) }, strict), result: typed<{ experts: ExpertCatalogEntry[] }>() }),
  "expert/resolve": defineOperation({ ...read, params: SessionId, result: typed<{ resolution: ExpertResolutionStatus | null }>() }),
  "expert/pendingConfirmations": defineOperation({ ...read, params: SessionId, result: typed<{ confirmations: ExpertConfirmationRequest[] }>() }),
  "expert/confirmResolve": defineOperation({
    ...decide, params: Type.Object({ confirmationId: Id, sessionId: Id, actionId: Id, note: Type.Optional(Text) }, strict), result: typed<{ confirmation: ExpertConfirmationRequest }>(),
  }),
  "task/enterPlan": defineOperation({ ...write, params: SessionId, result: Slot }),
  "task/exitPlan": defineOperation({ ...write, params: SessionId, result: Slot }),
  "task/startGoal": defineOperation({
    ...once, params: Type.Object({ sessionId: Id, objective: Text, acceptance: Type.Optional(Text), maxTurns: Type.Optional(Type.Integer({ minimum: 1 })) }, strict), result: Slot,
  }),

  "mode/catalog": defineOperation({ ...read, params: EmptyParams, result: typed<unknown>() }),
  "mode/read": defineOperation({ ...read, params: ModeId, result: typed<unknown>() }),
  "mode/validate": defineOperation({ ...read, params: Type.Object({ id: Id, source: Type.String({ maxLength: 1_000_000 }) }, strict), result: typed<unknown>() }),
  "mode/skills": defineOperation({ ...read, params: ModeId, result: typed<unknown>() }),
  "mode/runGet": defineOperation({ ...read, params: SessionId, result: Run }),
  "mode/runControl": defineOperation({ ...write, params: Type.Object({ ...run, action: Type.Unsafe<ModeControlAction>({ type: "string", enum: ["pause", "resume", "stop", "remove"] }) }, strict), result: Run }),
  "mode/runUpdate": defineOperation({
    ...write, params: Type.Object({ ...run, input: Type.Optional(Text), budget: Type.Optional(Type.Object({ maxTurns: Limit, maxTokens: Limit }, strict)) }, strict), result: Run,
  }),
  /** A stage gate is an approval. */
  "mode/runResolve": defineOperation({ ...decide, params: Type.Object({ ...run, action: Type.Unsafe<ModeResolveAction>({ type: "string", enum: ["approve", "reject"] }) }, strict), result: Run }),

  "extension/commandRun": defineOperation({ ...once, params: Type.Object({ sessionId: Id, name: Id, args: Type.String({ maxLength: 200_000 }) }, strict), result: OkResult }),
  /** Without `value` the prompt is dismissed. */
  "extension/uiRespond": defineOperation({ ...write, params: Type.Object({ promptId: Id, value: Type.Optional(Type.Union([Text, Type.Boolean()])) }, strict), result: OkResult }),

  "session/collaborationList": defineOperation({ ...read, params: EmptyParams, result: typed<SessionCollaborationList>() }),
  /** Takes back a prompt whose turn has produced nothing. */
  "session/retractPendingPrompt": defineOperation({
    ...write, params: Type.Object({ sessionId: Id, userMessageId: Id, turnId: Type.Optional(Id) }, strict), result: typed<{ ok: true; retracted: boolean; removedCount: number; reason?: string }>(),
  }),

  "speech/getStatus": defineOperation({ ...read, params: EmptyParams, result: typed<SpeechStatus>() }),
  /** `attachmentId` is a recording uploaded to the same session. */
  "speech/transcribe": defineOperation({
    ...once, params: Type.Object({ sessionId: Id, attachmentId: Id, mimeType: Type.Optional(Id), language: Type.Optional(Id) }, strict), result: Type.Object({ text: Type.String() }),
  }),
  /** Without `dataUrl` the recording was too large to return. */
  "speech/synthesize": defineOperation({
    ...once, params: Type.Object({ sessionId: Id, text: Text, voice: Type.Optional(Id), format: Type.Optional(Id) }, strict), result: Type.Object({ mimeType: Type.String(), dataUrl: Type.Optional(Type.String()) }),
  }),
  /** Dictation models stored on the Host. */
  "voice/getModels": defineOperation({ role: "owner", idempotency: "none", params: EmptyParams, result: typed<{ models: unknown[] }>() }),
  "voice/downloadModel": defineOperation({ ...owned, params: Type.Object({ modelId: Id }, strict), result: OkResult }),
  "voice/deleteModel": defineOperation({ ...owned, params: Type.Object({ modelId: Id }, strict), result: OkResult }),
  "voice/updateSettings": defineOperation({ ...owned, params: Type.Object({ settings: Type.Unsafe<Record<string, unknown>>({ type: "object" }) }, strict), result: OkResult }),

  /** A machine this Host controls: its folders, projects and conversations. Its owner is this Host. */
  "remoteHost/projects": defineOperation({ role: "owner", idempotency: "none", params: Type.Object(Host, strict), result: typed<RemoteHostProjectsResult>() }),
  "remoteHost/browseProjects": defineOperation({ role: "owner", idempotency: "none", params: Type.Object({ ...Host, path: Type.Optional(Path) }, strict), result: typed<RemoteHostBrowseProjectsResult>() }),
  "remoteHost/registerProject": defineOperation({ ...owned, params: Type.Object({ ...Host, path: Path }, strict), result: typed<RemoteHostRegisterProjectResult>() }),
  "remoteHost/sessions": defineOperation({ role: "owner", idempotency: "none", params: Type.Object(Host, strict), result: typed<RemoteHostSessionsResult>() }),
  "remoteHost/createSession": defineOperation({
    role: "owner", idempotency: "key",
    params: Type.Object({
      ...Host, projectId: Id, title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      mode: Type.Optional(Type.Unsafe<NonNullable<RemoteHostCreateSessionRequest["mode"]>>({ type: "string" })),
      permissionMode: Type.Optional(Type.Unsafe<NonNullable<RemoteHostCreateSessionRequest["permissionMode"]>>({ type: "string" })),
    }, strict), result: typed<RemoteHostCreateSessionResult>(),
  }),
  "remoteHost/syncProviders": defineOperation({
    ...owned, params: Type.Object({ ...Host, providerIds: Type.Array(Id, { minItems: 1, maxItems: 1000 }), setDefault: Type.Boolean() }, strict), result: typed<RemoteHostSyncProvidersResult>(),
  }),
  "projectGroup/createRemote": defineOperation({ role: "owner", idempotency: "key", params: Type.Object({ ...Host, name: Type.String({ minLength: 1, maxLength: 200 }), path: Path }, strict), result: typed<{ group: ProjectGroupRecord }>() }),
};
