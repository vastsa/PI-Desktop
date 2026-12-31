/**
 * Live Voice for a browser page (ADR racp-live-voice). Desktop's own call
 * controller runs in the page; this carries its channels, and turns the audio
 * port Desktop would hand over into messages on the RACP connection.
 */
import { IPC, type LiveMediaReport } from "@pi-desktop/shared";
import type { RacpLiveAudioMessage, RacpLiveEvent, RacpOperation, RacpParams } from "@pi-desktop/shared/racp";
import type { RacpCall } from "./racp-bridge";

const { invoke, event } = IPC;
const READ_MS = 25_000;
const CONNECT_MS = 45_000;
const RETRY_MS = 400;
/** Speech that waits longer than this is no longer a conversation. */
const MAX_WAITING_FRAMES = 500;

const OPERATIONS: Record<string, RacpOperation> = {
  [invoke.liveVoicePrepare]: "voice/livePrepare",
  [invoke.liveVoiceConnect]: "voice/liveConnect",
  [invoke.liveVoiceSetMuted]: "voice/liveSetMuted",
  [invoke.liveVoiceReportMedia]: "voice/liveReportMedia",
  [invoke.liveVoiceReportPlayback]: "voice/liveReportPlayback",
  [invoke.liveVoiceReportDelegation]: "voice/liveReportDelegation",
  [invoke.liveVoiceReportControlApplied]: "voice/liveReportControlApplied",
  [invoke.liveVoiceEnd]: "voice/liveEnd",
  [invoke.liveVoiceHeartbeat]: "voice/liveHeartbeat",
  [invoke.liveVoiceResolveWorkSelection]: "voice/liveWorkResolveSelection",
  [invoke.liveVoiceStopWorkOperation]: "voice/liveWorkStopOperation",
  [invoke.liveVoiceCancelQueuedOperation]: "voice/liveWorkCancelQueuedOperation",
};

const toBase64 = (buffer: ArrayBuffer) => {
  let text = "";
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
  return btoa(text);
};
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0)).buffer;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createLiveVoiceBridge({ call, emit }: { call: RacpCall; emit(channel: string, payload: unknown): void }) {
  const clientId = crypto.randomUUID();
  let after = 0;
  let reading = false;
  let port: { callId: string; local: MessagePort; waiting: RacpLiveAudioMessage[]; batch: number; sending: boolean } | null = null;

  async function send(current: NonNullable<typeof port>): Promise<void> {
    if (current.sending) return;
    current.sending = true;
    try {
      while (port === current && current.waiting.length) {
        const messages = current.waiting.splice(0, MAX_WAITING_FRAMES);
        const batch = ++current.batch;
        // The Host ignores a batch it already has, so a lost reply is asked again.
        for (let sent = false; !sent && port === current;) {
          try {
            await call("voice/liveSend", { clientId, callId: current.callId, batch, messages });
            sent = true;
          } catch (error) {
            if ((error as { code?: string }).code === "LIVE_STALE_CALL") return closePort(current);
            await pause(RETRY_MS);
          }
        }
      }
    } finally {
      current.sending = false;
    }
  }

  function closePort(current = port): void {
    if (!current || port !== current) return;
    port = null;
    current.local.close();
  }

  function openPort(callId: string, nonce: string): void {
    closePort();
    const { port1: local, port2: page } = new MessageChannel();
    const current = { callId, local, waiting: [] as RacpLiveAudioMessage[], batch: 0, sending: false };
    port = current;
    local.onmessage = ({ data }: MessageEvent<Record<string, unknown> & { kind: string }>) => {
      const { pcm16, callId: _callId, ...message } = data;
      if (message.kind === "input-pcm") {
        // The recorder may go on at once; what waits here is bounded instead.
        local.postMessage({ kind: "credit", callId, direction: "uplink", consumedSequence: message.sequence });
        if (current.waiting.length >= MAX_WAITING_FRAMES) {
          closePort(current);
          void call("voice/liveEnd", { clientId, callId, reason: "network-error" }).catch(() => undefined);
          return;
        }
      }
      current.waiting.push({ ...message, ...(pcm16 instanceof ArrayBuffer ? { pcm16: toBase64(pcm16) } : {}) });
      void send(current);
    };
    // As Desktop's preload hands its port over.
    window.postMessage({ kind: "pi-desktop-live-voice-port", callId, nonce }, location.origin, [page]);
  }

  /** `false` once the call has said its last word. */
  function show(entry: RacpLiveEvent): boolean {
    if (entry.kind === "port") openPort(entry.callId, entry.nonce);
    else if (entry.kind === "control") emit(event.liveVoiceControl, entry.control);
    else if (entry.kind === "transcript") emit(event.liveVoiceTranscript, entry.transcript);
    else if (entry.kind === "audio") {
      const { pcm16, ...message } = entry.message;
      if (port?.callId === entry.callId && !(message.kind === "credit" && message.direction === "uplink")) {
        port.local.postMessage({ ...message, callId: entry.callId, ...(pcm16 === undefined ? {} : { pcm16: fromBase64(pcm16) }) });
      }
    } else {
      emit(event.liveVoiceChanged, entry.view);
      if (entry.view.phase === "ended" || entry.view.phase === "failed") {
        closePort();
        return false;
      }
    }
    return true;
  }

  /** Read for as long as this page has a call. */
  async function read(): Promise<void> {
    if (reading) return;
    reading = true;
    let failures = 0;
    try {
      for (let live = true; live;) {
        try {
          const { events, next } = await call("voice/liveReceive", { clientId, after }, undefined, READ_MS);
          after = next;
          failures = 0;
          for (const entry of events) live = show(entry) && live;
        } catch (error) {
          failures += 1;
          // The Host restarted, or has given the call up by now.
          if ((error as { code?: string }).code === "LIVE_STALE_CALL") after = 0;
          if (failures > 60) live = false;
          await pause(RETRY_MS);
        }
      }
    } finally {
      reading = false;
      closePort();
    }
  }

  return {
    handles: (channel: string) => Object.hasOwn(OPERATIONS, channel),
    async invoke(channel: string, input: Record<string, unknown>): Promise<unknown> {
      const operation = OPERATIONS[channel]!;
      if (channel === invoke.liveVoicePrepare) void read();
      try {
        return await call(operation, { clientId, ...input } as RacpParams<typeof operation>, undefined, channel === invoke.liveVoiceConnect ? CONNECT_MS : undefined);
      } catch (error) {
        // The Host stopped waiting for the release; the microphone is off either way.
        if (channel === invoke.liveVoiceReportMedia && (input as LiveMediaReport).kind === "released") return {};
        throw error;
      }
    },
  };
}
