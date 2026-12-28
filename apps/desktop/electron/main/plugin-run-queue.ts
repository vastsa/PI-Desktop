import { randomUUID } from "node:crypto";
import type { PluginRunControl, PluginRunEvent, PluginRunInput, PluginRunResult, PluginRunStatus } from "@pi-desktop/plugin-sdk";
import { record, reject } from "./plugin-run-input";

export type RunChannel = {
  runId: string;
  signal: AbortSignal;
  projectPath?: string;
  sessionId?: string;
  projectId?: string;
  boundary(): Promise<void>;
  beforeTurn(): Promise<string[]>;
  hasPending(): boolean;
  emit(event: Omit<PluginRunEvent, "runId">): void;
  seal(): void;
};

type Start = (channel: RunChannel) => () => Promise<PluginRunResult>;
type Job = {
  status: PluginRunStatus;
  imageChars: number;
  controller: AbortController;
  channel: RunChannel;
  execute: () => Promise<PluginRunResult>;
  resolve: (result: PluginRunResult) => void;
  timer: ReturnType<typeof setTimeout>;
  wake?: () => void;
  sealed: boolean;
  inbox: string[];
  remaining: number;
  slots: number;
};

/** One queue per loaded plugin generation. Controls never consume execution slots. */
export class PluginRunQueue {
  private readonly live = new Map<string, Job>();
  private readonly finished = new Map<string, { status: PluginRunStatus; expires: number; projectPath?: string }>();
  private starts: number[] = [];
  private wakeup?: ReturnType<typeof setTimeout>;
  private eviction?: ReturnType<typeof setTimeout>;
  private disposed = false;

  cancel() {
    this.disposed = true;
    clearTimeout(this.wakeup);
    clearTimeout(this.eviction);
    this.finished.clear();
    for (const job of this.live.values()) this.abort(job, "cancelled");
  }

  control(input: PluginRunControl, permitted: (path: string) => boolean) {
    const { action, runId } = input;
    const job = this.live.get(runId);
    if (!job) {
      const row = this.finished.get(runId);
      if (!row || row.expires <= Date.now()) reject("NOT_FOUND");
      if (action !== "status" && action !== "stop") reject("CONFLICT");
      if (row.projectPath && !permitted(row.projectPath)) reject("PERMISSION_DENIED");
      return row.status;
    }
    if (action !== "stop" && job.channel.projectPath && !permitted(job.channel.projectPath)) reject("PERMISSION_DENIED");
    if (action === "status") return { ...job.status };
    if (action === "stop") this.abort(job, "cancelled");
    else if (job.sealed || job.controller.signal.aborted) reject("CONFLICT");
    else if (action === "send") {
      const size = input.messages.reduce((n, m) => n + m.content.length, 0);
      if (size > job.remaining || input.messages.length > job.slots) reject("LIMIT_EXCEEDED");
      job.remaining -= size;
      job.slots -= input.messages.length;
      job.inbox.push(...input.messages.map(m => m.content));
    } else if (action === "pause" && job.status.state === "running") this.state(job, "paused");
    else if (action === "resume" && job.status.state === "paused") {
      this.state(job, "running");
      job.wake?.();
    } else reject("CONFLICT");
    return { ...job.status };
  }

  submit(input: PluginRunInput, notify: ((event: PluginRunEvent) => void) | undefined, prepare: Start) {
    if (this.disposed) reject("PLUGIN_UNLOADED");
    if ([...this.live.values()].filter(j => j.status.state === "queued").length >= 32) reject("RATE_LIMITED");
    const imageChars = input.attachments?.reduce((sum, a) => sum + a.data.length, 0) ?? 0;
    if ([...this.live.values()].reduce((sum, j) => sum + j.imageChars, imageChars) > 32 * 1024 * 1024) reject("RATE_LIMITED");
    const runId = randomUUID();
    const controller = new AbortController();
    const { signal } = controller;
    const channel: RunChannel = {
      runId, signal, projectId: input.session?.projectId,
      async boundary() {
        signal.throwIfAborted();
        while (job.status.state === "paused") {
          await new Promise<void>(resolve => { job.wake = resolve; });
          job.wake = undefined;
          signal.throwIfAborted();
        }
      },
      async beforeTurn() {
        await channel.boundary();
        return job.inbox.splice(0);
      },
      hasPending: () => job.inbox.length > 0,
      seal: () => { job.sealed = true; },
      emit: event => {
        if (!this.disposed && (!signal.aborted || event.type === "state")) notify?.({ ...event, runId });
      },
    };
    const execute = prepare(channel);
    let resolve!: Job["resolve"];
    const completion = new Promise<PluginRunResult>(done => { resolve = done; });
    const job: Job = {
      status: { runId, agentId: input.agentId, state: "queued" }, controller, channel, execute, resolve,
      imageChars,
      sealed: false, inbox: [], slots: 512 - input.messages.length,
      remaining: 200000 - input.messages.reduce((n, m) => n + m.content.length, 0),
      timer: setTimeout(() => this.abort(job, "timeout"), input.timeoutMs),
    };
    this.live.set(runId, job);
    this.state(job, "queued");
    this.drain();
    return input.background ? { ...job.status } : completion;
  }

  private state(job: Job, state: PluginRunStatus["state"]) {
    job.status.state = state;
    job.channel.emit({ type: "state", state });
  }

  private abort(job: Job, reason: string) {
    if (job.controller.signal.aborted) return;
    const queued = job.status.state === "queued";
    this.state(job, "stopping");
    job.controller.abort(reason);
    job.wake?.();
    if (queued) this.finish(job, this.failure(job));
  }

  private failure(job: Job, error?: unknown): PluginRunResult {
    const signal = job.controller.signal;
    const stopReason = signal.aborted ? signal.reason === "timeout" ? "timeout" : "cancelled"
      : record(error) && ["DENIED", "PERMISSION_DENIED"].includes(String(error.code ?? error.errorCode)) ? "denied" : "failed";
    return { runId: job.status.runId, text: "", stopReason, turns: 0, toolCalls: 0,
      usage: { inputTokens: 0, outputTokens: 0, incomplete: true } };
  }

  private drain() {
    clearTimeout(this.wakeup);
    if (this.disposed) return;
    const now = Date.now();
    this.starts = this.starts.filter(at => now - at < 60000);
    let slots = 2 - [...this.live.values()].filter(j => j.status.state !== "queued").length;
    for (const job of this.live.values()) {
      if (slots <= 0) break;
      if (job.status.state !== "queued") continue;
      if (this.starts.length >= 8) {
        this.wakeup = setTimeout(() => this.drain(), this.starts[0] + 60000 - now);
        break;
      }
      slots--;
      this.starts.push(now);
      this.state(job, "running");
      void job.execute().then(result => this.finish(job, result), error => this.finish(job, this.failure(job, error)));
    }
  }

  private expire() {
    clearTimeout(this.eviction);
    const now = Date.now();
    for (const [id, row] of this.finished) {
      if (row.expires <= now || this.finished.size > 32) this.finished.delete(id);
      else {
        this.eviction = setTimeout(() => this.expire(), row.expires - now);
        this.eviction.unref();
        break;
      }
    }
  }

  private finish(job: Job, result: PluginRunResult) {
    clearTimeout(job.timer);
    const { signal } = job.controller;
    if (signal.aborted) result = { ...result, stopReason: signal.reason === "timeout" ? "timeout" : "cancelled" };
    const id = job.status.runId;
    this.live.delete(id);
    job.status.result = result;
    job.status.sessionId = result.sessionId ?? job.channel.sessionId;
    if (!this.disposed) {
      this.finished.set(id, { status: job.status, expires: Date.now() + 600000, projectPath: job.channel.projectPath });
      this.expire();
    }
    this.state(job, "finished");
    job.resolve(result);
    job.controller.abort("finished");
    this.drain();
  }
}
