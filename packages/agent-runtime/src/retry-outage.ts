import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { AgentActivity, AgentActivityError } from "@pi-desktop/shared";
import type { ClassifiedAgentError } from "./agent-errors.js";
import { activeNodeTransportRoute, rebuildNodeNetworkTransport } from "./node-proxy.js";
import { createProviderTransportHealth, type ProviderFetchFailure } from "./provider-transport-recovery.js";
import { retryTiming, waitForRetry } from "./retry-wait.js";

export const retryDiagnostics = channel("pi-desktop.provider.retry");
export type RetryWaitActivity = Extract<AgentActivity, { phase: "retrying" }>;
type RetryOwner = {
  kind: "session" | "delegate" | "summary";
  sessionId: string;
  turnId?: string;
  parentToolCallId?: string;
  providerId: string;
  modelId: string;
  infinite: boolean;
};
type RetryFailure = {
  error: ClassifiedAgentError;
  phase: "request" | "stream";
  attempt: number;
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
};
type RetryEvent = "started" | "attempt" | "recovery" | "succeeded" | "stopped";

export function activityError(error: ClassifiedAgentError, http?: number): AgentActivityError {
  const { providerStatus, networkCode } = error.details ?? {};
  const status = typeof providerStatus === "number" ? providerStatus : http;
  return {
    code: error.code, message: error.message,
    ...(status !== undefined ? { providerStatus: status } : {}),
    ...(typeof networkCode === "string" ? { networkCode } : {}),
  };
}

/** Owned by one model caller. Fetch callbacks observe attempts; only an admitted failure starts an outage. */
export class RetryOutage {
  // Evidence belongs to this caller, not to the process-wide dispatcher.
  private readonly transport = createProviderTransportHealth();
  private readonly owner: () => RetryOwner;
  private readonly onWait?: (activity: RetryWaitActivity) => void;
  private current?: { owner: RetryOwner; requestId: string; since: number; count: number };
  private last?: { code: string; networkCode?: string; providerStatus?: number; phase: "request" | "stream" };
  private startedAt?: number;
  private requestBytes?: number;
  private requestMessages?: number;
  private http?: number;
  private rejected = false;
  private output = false;

  constructor(owner: () => RetryOwner, onWait?: (activity: RetryWaitActivity) => void) {
    this.owner = owner;
    this.onWait = onWait;
  }

  beginAttempt(messages?: number): void {
    this.startedAt = Date.now();
    this.http = undefined;
    this.rejected = false;
    this.output = false;
    this.requestBytes = undefined;
    this.requestMessages = messages;
  }

  capture(response?: { status: number }, bytes?: number, failure?: ProviderFetchFailure): void {
    if (!response && !failure && bytes === undefined) this.beginAttempt(this.requestMessages);
    this.http = response?.status;
    this.requestBytes = bytes;
    this.rejected = !!failure;
    if (response) this.transport.observeResponse();
    if (failure && this.transport.observeFailure(failure)) {
      // The dispatcher owner throttles rebuilds across sessions and closes
      // the replaced pool gracefully so other live requests can finish.
      const { rebuilt, route } = rebuildNodeNetworkTransport();
      this.log("recovery", { action: rebuilt ? "rebuilt" : "throttled" });
      process.stderr.write(
        `[agent-runtime] provider transport ${rebuilt ? "rebuilt after" : "rebuild skipped within throttling for"}` +
        ` a ${failure.category} failure (session=${this.owner().sessionId} route=${route})\n`,
      );
    }
  }

  observedOutput(): void { this.output = true; }

  private log(event: RetryEvent, fields?: Record<string, number | string>): void {
    if (!this.current || !retryDiagnostics.hasSubscribers) return;
    const { owner, requestId, since, count } = this.current;
    // Select scalars explicitly. In particular, never publish error prose, headers, bodies or origin URLs.
    retryDiagnostics.publish({
      event, ...owner, requestId, attempt: count, elapsedMs: Math.max(0, Date.now() - since),
      ...this.last, networkRoute: activeNodeTransportRoute(), requestBytes: this.requestBytes,
      requestMessages: this.requestMessages, receivedHeaders: this.http !== undefined,
      receivedOutput: this.output, ...fields,
    });
  }

  async wait({ error, phase, attempt, headers, signal }: RetryFailure): Promise<void> {
    const now = Date.now();
    const outage = this.current ??= { owner: this.owner(), requestId: randomUUID(), since: now, count: 0 };
    const { infinite } = outage.owner;
    const total = ++outage.count;
    const activity = activityError(error, this.http);
    const { code, providerStatus, networkCode } = activity;
    this.last = { code, providerStatus, networkCode, phase: this.rejected ? "request" : phase };
    const timing = retryTiming({
      infinite, rateLimited: code === "PROVIDER_RATE_LIMITED", attempt: infinite ? total : attempt,
      elapsedMs: now - outage.since, headers, now,
    });
    const lastAttemptMs = this.startedAt === undefined ? undefined : Math.max(0, now - this.startedAt);
    if (total === 1) this.log("started");
    this.log("attempt", { ...timing, ...(lastAttemptMs !== undefined ? { lastAttemptMs } : {}) });
    const show = (retryDelayMs: number) => this.onWait?.({
      phase: "retrying", since: Date.now(), outageSince: outage.since, retryDelayMs, lastAttemptMs,
      attempt: infinite ? total : attempt, ...(infinite ? { infinite: true } : {}), error: activity,
    });
    show(timing.delayMs);
    try {
      await waitForRetry({
        ...timing, signal,
        wakeOnNetwork: (providerStatus === undefined || providerStatus < 400) &&
          (code === "NETWORK_ERROR" || code === "TIMEOUT" || (code === "STREAM_FAILED" && !!networkCode)),
        onWake: (action, delayMs) => {
          this.log("recovery", { action, delayMs });
          show(delayMs);
        },
      });
      signal?.throwIfAborted();
    } catch (cause) {
      if (signal?.aborted) this.stopped("cancelled");
      throw cause;
    }
  }

  succeeded(): void {
    this.transport.reset();
    this.log("succeeded");
    this.current = undefined;
    this.last = undefined;
  }

  stopped(reason: "cancelled" | "terminal" | "disposed", error?: ClassifiedAgentError): void {
    this.transport.reset();
    if (reason === "terminal" && error && this.last) {
      const { code, networkCode, providerStatus } = activityError(error, this.http);
      this.last = { phase: this.rejected ? "request" : this.last.phase, code, networkCode, providerStatus };
    }
    this.log("stopped", { reason });
    this.current = undefined;
    this.last = undefined;
  }
}
