/**
 * Live Voice calls owned by a paired device (ADR racp-live-voice). The device
 * holds the microphone and the speaker. Main keeps what it has to tell the
 * device until the device's next read, so audio needs no stream of its own.
 */
import type { LiveCallView, LiveControlEvent, LiveTranscriptEvent, RacpLiveAudioMessage, RacpLiveEvent } from "@pi-desktop/shared";
import type { LiveAudioLink } from "./audio-port";
import type { LiveOwner } from "./call-service-internals";

const READ_WAIT_MS = 10_000;
/** A caller that has not read for this long is gone. */
const SILENT_MS = 20_000;
const MAX_CALLERS = 32;
/** About a minute of speech. */
const MAX_WAITING_CHARS = 6 * 1024 * 1024;

type Entry = { seq: number; event: RacpLiveEvent; size: number };
type Caller = {
  device: string;
  entries: Entry[];
  size: number;
  seq: number;
  readAt: number;
  reading: boolean;
  wake: (() => void) | null;
  /** The last batch of audio messages taken; a repeated one is ignored. */
  batch: number;
  port: { callId: string; receive(message: unknown): void } | null;
};

const liveError = (code: string, message: string) => Object.assign(new Error(message), { errorCode: code });

export class LiveRemoteCallers {
  private readonly callers = new Map<string, Caller>();
  private readonly now: () => number;
  /** A device is gone for good; its call must end without waiting for it. */
  onGone: (owner: LiveOwner) => void = () => undefined;

  constructor(options: { now?: () => number } = {}) { this.now = options.now ?? Date.now; }

  /** `clientId` tells two pages of one device apart. */
  owner(device: string, clientId: string): LiveOwner {
    return { webContentsId: -1, frameProcessId: -1, frameRoutingId: -1, url: "", device: JSON.stringify([device, clientId]) };
  }

  /** The page is about to call: keep what it has to be told until it reads. */
  attach(owner: LiveOwner): void { this.open(owner); }

  alive(owner: LiveOwner): boolean {
    const caller = owner.device === undefined ? undefined : this.callers.get(owner.device);
    return caller !== undefined && (caller.reading || this.now() - caller.readAt < SILENT_MS);
  }

  view(owner: LiveOwner, view: LiveCallView): void { this.push(owner, { kind: "view", view }); }
  control(owner: LiveOwner, control: LiveControlEvent): void { this.push(owner, { kind: "control", control }); }
  transcript(owner: LiveOwner, transcript: LiveTranscriptEvent): void { this.push(owner, { kind: "transcript", transcript }); }

  /** Everything after `after`, waiting a while when there is nothing yet. Reading confirms what came before. */
  async read(owner: LiveOwner, after: number): Promise<{ events: RacpLiveEvent[]; next: number }> {
    const caller = this.open(owner);
    if (after > caller.seq) throw liveError("LIVE_STALE_CALL", "the call belongs to an earlier run of this Host");
    caller.wake?.();
    while (caller.entries.length && caller.entries[0]!.seq <= after) caller.size -= caller.entries.shift()!.size;
    if (!caller.entries.length) {
      caller.reading = true;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, READ_WAIT_MS);
        function done() { clearTimeout(timer); if (caller.wake === done) { caller.wake = null; caller.reading = false; } resolve(); }
        caller.wake = done;
      });
    }
    caller.readAt = this.now();
    return { events: caller.entries.map(({ event }) => event), next: caller.entries.at(-1)?.seq ?? Math.max(after, 0) };
  }

  /** Audio-port messages of the device, in order. */
  take(owner: LiveOwner, input: { callId: string; batch: number; messages: RacpLiveAudioMessage[] }): void {
    const caller = this.callers.get(owner.device!);
    if (!caller?.port || caller.port.callId !== input.callId) throw liveError("LIVE_STALE_CALL", "the call has ended");
    if (input.batch <= caller.batch) return;
    caller.batch = input.batch;
    for (const { pcm16, ...message } of input.messages) {
      const bytes = pcm16 === undefined ? undefined : Uint8Array.from(Buffer.from(pcm16, "base64"));
      caller.port?.receive({ ...message, callId: input.callId, ...(bytes ? { pcm16: bytes.buffer } : {}) });
    }
  }

  openPort(owner: LiveOwner, callId: string, nonce: string, receive: (message: unknown) => void): LiveAudioLink {
    const caller = this.open(owner);
    const port = { callId, receive };
    caller.port = port;
    caller.batch = 0;
    this.push(owner, { kind: "port", callId, nonce });
    return {
      post: ({ callId: _callId, pcm16, ...message }) => this.push(owner, {
        kind: "audio", callId, message: { ...message, ...(pcm16 instanceof ArrayBuffer ? { pcm16: Buffer.from(pcm16).toString("base64") } : {}) } as RacpLiveAudioMessage,
      }),
      close: () => { if (caller.port === port) caller.port = null; },
    };
  }

  /** The device was removed or lost its role. */
  drop(device: string): void {
    for (const [key, caller] of [...this.callers]) if (caller.device === device) this.forget(key, caller);
  }

  private open(owner: LiveOwner): Caller {
    const key = owner.device!;
    const known = this.callers.get(key);
    if (known) return known;
    for (const [other, caller] of [...this.callers]) {
      if (!caller.reading && this.now() - caller.readAt > SILENT_MS) this.forget(other, caller);
    }
    if (this.callers.size >= MAX_CALLERS) throw liveError("LIVE_ALREADY_ACTIVE", "too many pages are waiting for a call");
    const caller: Caller = {
      device: (JSON.parse(key) as [string, string])[0], entries: [], size: 0, seq: 0, readAt: this.now(), reading: false, wake: null, batch: 0, port: null,
    };
    this.callers.set(key, caller);
    return caller;
  }

  private push(owner: LiveOwner, event: RacpLiveEvent): void {
    const key = owner.device!;
    // Nobody is left to tell: a call that ends because its device went away still says so.
    const caller = this.callers.get(key);
    if (!caller) return;
    const size = event.kind === "audio" ? (event.message.pcm16?.length ?? 0) + 100 : JSON.stringify(event).length;
    caller.entries.push({ seq: ++caller.seq, event, size });
    caller.size += size;
    if (caller.size > MAX_WAITING_CHARS) return this.forget(key, caller);
    caller.wake?.();
  }

  private forget(key: string, caller: Caller): void {
    this.callers.delete(key);
    caller.wake?.();
    this.onGone({ webContentsId: -1, frameProcessId: -1, frameRoutingId: -1, url: "", device: key });
  }
}
