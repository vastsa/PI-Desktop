import Type from "typebox";

import type {
  LiveCallView, LiveConnectResult, LiveControlEvent, LiveEndReason, LivePreparedCall, LiveStatus, LiveTranscriptEvent, LiveWorkCancelQueuedOperationResult, LiveWorkStopOperationResult,
} from "../../types/live-voice.js";
import { EmptyParams, Id, OkResult, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

/** One message of a call's audio port; `pcm16` is base64. */
export type RacpLiveAudioMessage = { kind: string; pcm16?: string } & Record<string, unknown>;
export type RacpLiveEvent =
  | { kind: "view"; view: LiveCallView }
  | { kind: "control"; control: LiveControlEvent }
  | { kind: "transcript"; transcript: LiveTranscriptEvent }
  /** The audio port of a call whose audio passes through the Host. */
  | { kind: "port"; callId: string; nonce: string }
  | { kind: "audio"; callId: string; message: RacpLiveAudioMessage };

const count = Type.Integer({ minimum: 0 });
const client = { clientId: Id };
const inCall = { ...client, callId: Id };
const operation = Type.Object({ ...inCall, operationId: Id }, strict);
const Cursor = Type.Object({ itemId: Id, contentIndex: count, playedSamples: count, sampleRate: Type.Literal(24_000) }, strict);
/** Not keyed: the call itself refuses what comes twice or too late. */
const live = { role: "owner", idempotency: "none" } as const;

/**
 * A Live Voice call whose microphone and speaker are the client's (ADR
 * racp-live-voice). `clientId` names one page or app run; only it can use its call.
 */
export const liveVoiceOperations = {
  "voice/liveStatus": defineOperation({ ...live, params: EmptyParams, result: typed<LiveStatus>() }),
  "voice/livePrepare": defineOperation({
    ...live, params: Type.Object({
      ...client, requestId: Id, bindingId: Id, expectedSettingsRevision: count, initialMuted: Type.Boolean(),
      workTarget: Type.Optional(Type.Object({ workSessionId: Id }, strict)), shareSelectedSessionContext: Type.Optional(Type.Boolean()),
    }, strict), result: typed<LivePreparedCall>(),
  }),
  "voice/liveConnect": defineOperation({ ...live, params: Type.Object({ ...inCall, offerSdp: Type.Optional(Type.String({ maxLength: 256 * 1024 })) }, strict), result: typed<LiveConnectResult>() }),
  /** What happened after `after`; waits up to ten seconds when nothing did. */
  "voice/liveReceive": defineOperation({ ...live, params: Type.Object({ ...client, after: count }, strict), result: typed<{ events: RacpLiveEvent[]; next: number }>() }),
  /** Audio-port messages in order. A `batch` already taken is ignored, so a lost reply can be retried. */
  "voice/liveSend": defineOperation({
    ...live, params: Type.Object({ ...inCall, batch: Type.Integer({ minimum: 1 }), messages: Type.Array(Type.Unsafe<RacpLiveAudioMessage>({ type: "object" }), { minItems: 1, maxItems: 500 }) }, strict), result: OkResult,
  }),
  "voice/liveSetMuted": defineOperation({ ...live, params: Type.Object({ ...inCall, muted: Type.Boolean(), captureEpoch: count }, strict), result: typed<LiveCallView>() }),
  "voice/liveReportMedia": defineOperation({
    ...live, params: Type.Union([
      Type.Object({ ...inCall, kind: Type.Literal("microphone-active"), active: Type.Boolean() }, strict),
      Type.Object({ ...inCall, kind: Type.Literal("phase"), phase: Type.Union([Type.Literal("connecting"), Type.Literal("connected")]) }, strict),
      Type.Object({ ...inCall, kind: Type.Literal("activity"), userSpeaking: Type.Optional(Type.Boolean()), assistantSpeaking: Type.Optional(Type.Boolean()) }, strict),
      Type.Object({ ...inCall, kind: Type.Literal("playback-activity"), active: Type.Boolean(), ready: Type.Boolean() }, strict),
      Type.Object({ ...inCall, kind: Type.Literal("playback-blocked"), blocked: Type.Boolean() }, strict),
      Type.Object({ ...inCall, kind: Type.Literal("released") }, strict),
    ]), result: typed<LiveCallView>(),
  }),
  "voice/liveReportPlayback": defineOperation({ ...live, params: Type.Object({ ...inCall, cursors: Type.Array(Cursor, { maxItems: 64 }) }, strict), result: OkResult }),
  "voice/liveReportDelegation": defineOperation({ ...live, params: Type.Object({ ...inCall, delegationId: Id, instruction: Type.String({ maxLength: 8192 }) }, strict), result: typed<{ accepted: boolean }>() }),
  "voice/liveReportControlApplied": defineOperation({ ...live, params: Type.Object({ ...inCall, actionId: Id, applied: Type.Boolean(), errorCode: Type.Optional(Type.String({ maxLength: 80 })) }, strict), result: OkResult }),
  "voice/liveHeartbeat": defineOperation({ ...live, params: Type.Object(inCall, strict), result: OkResult }),
  "voice/liveEnd": defineOperation({
    ...live, params: Type.Union([
      Type.Object({ ...inCall, reason: Type.Unsafe<LiveEndReason>({ type: "string", enum: ["user-ended", "user-cancelled-start", "network-error", "renderer-gone"] }) }, strict),
      Type.Object({ ...client, requestId: Id, reason: Type.Literal("user-cancelled-start") }, strict),
    ]), result: OkResult,
  }),
  "voice/liveWorkResolveSelection": defineOperation({
    ...live, params: Type.Object({ ...inCall, selectionRef: Id }, strict), result: typed<{ kind: "session"; sessionId: string } | { kind: "project"; projectPath: string }>(),
  }),
  "voice/liveWorkStopOperation": defineOperation({ ...live, params: operation, result: typed<LiveWorkStopOperationResult>() }),
  "voice/liveWorkCancelQueuedOperation": defineOperation({ ...live, params: operation, result: typed<LiveWorkCancelQueuedOperationResult>() }),
};
