import {
  AUTOMATIC_BACKGROUND_COMPLETION_ID_PREFIX,
  AUTOMATIC_BACKGROUND_COMPLETION_TOOL_NAME,
  AUTOMATIC_SUBAGENT_COMPLETION_ID_PREFIX,
  AUTOMATIC_SUBAGENT_COMPLETION_TOOL_NAME,
  summarizeMessageUsage,
  summarizeUsageRows,
  type MessageUsage,
  type UiMessage,
} from "@pi-desktop/shared";

export type SessionTimingMessage = Pick<
  UiMessage,
  | "role"
  | "usage"
  | "responseDurationMs"
  | "providerWaitMs"
  | "modelStreamDurationMs"
  | "toolDurationMs"
  | "toolCompletedAt"
  | "toolStatus"
  | "toolCallId"
  | "toolName"
  | "parentToolCallId"
  | "nestedParentToolCallId"
  | "status"
  | "createdAt"
>;

export type SessionTimingPage = {
  messages?: SessionTimingMessage[];
  messageStart?: number;
  hasMoreBefore?: boolean;
};

export type SessionTiming = {
  elapsedMs: number;
  modelResponseMs: number;
  modelResponsePercent?: number;
};

export type SessionHistoryTotals = SessionTimingTotals & { usage?: MessageUsage };

export type SessionTimingTotals = {
  providerWaitMs: number;
  hasProviderWait: boolean;
  modelResponseMs: number;
  hasModelResponse: boolean;
  toolMessageCount: number;
  toolTimingCount: number;
  toolIntervals: Array<{ start: number; end: number }>;
  unplacedToolDurationMs: number;
};

export type SessionTimingBreakdown = {
  networkRequestMs?: number;
  networkRequestPercent?: number;
  modelResponseMs?: number;
  modelResponsePercent?: number;
  toolCallMs?: number;
  toolCallPercent?: number;
  /** Session elapsed time no timed dimension above covers: idle, waiting for input, untimed work. */
  otherMs?: number;
  otherPercent?: number;
};

const SESSION_TIMING_PAGE_SIZE = 1_000;
const SESSION_TIMING_CONTENT_LIMIT = 256;

/** Sum completed top-level model responses. Delegate calls can overlap. */
export function sumModelResponseDuration(
  messages: readonly SessionTimingMessage[],
): number {
  return messages.reduce((total, message) => {
    if (
      message.role !== "assistant" ||
      message.parentToolCallId ||
      message.nestedParentToolCallId
    ) {
      return total;
    }
    const duration = message.responseDurationMs;
    return typeof duration === "number" && Number.isFinite(duration) && duration > 0
      ? total + duration
      : total;
  }, 0);
}

function finiteDuration(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** Host-synthesized automatic completion rows are delivery rows, not tool
 * executions: they never pass through `tool_start`/`tool_end` and never carry a
 * duration (#3237). Identity is the producer's tool name plus call-id prefix —
 * deliberately more lenient than `continuation-source.ts`, which also requires
 * the `toolResult.details` completion marker: rows persisted before those
 * markers existed carry the prefix without the marker and must still be
 * excluded here, or their sessions show tool time as unavailable again. The
 * cost is display-only: a real tool call whose id collides with the prefix is
 * excluded, understating tool time. */
function isAutomaticCompletionRow(message: SessionTimingMessage): boolean {
  const callId = message.toolCallId ?? "";
  if (message.toolName === AUTOMATIC_BACKGROUND_COMPLETION_TOOL_NAME) {
    return callId.startsWith(AUTOMATIC_BACKGROUND_COMPLETION_ID_PREFIX) &&
      callId.length > AUTOMATIC_BACKGROUND_COMPLETION_ID_PREFIX.length;
  }
  if (message.toolName === AUTOMATIC_SUBAGENT_COMPLETION_TOOL_NAME) {
    return callId.startsWith(AUTOMATIC_SUBAGENT_COMPLETION_ID_PREFIX) &&
      callId.length > AUTOMATIC_SUBAGENT_COMPLETION_ID_PREFIX.length;
  }
  return false;
}

function emptySessionTimingTotals(): SessionTimingTotals {
  return {
    providerWaitMs: 0,
    hasProviderWait: false,
    modelResponseMs: 0,
    hasModelResponse: false,
    toolMessageCount: 0,
    toolTimingCount: 0,
    toolIntervals: [],
    unplacedToolDurationMs: 0,
  };
}

export function combineSessionTimingTotals(
  left: SessionTimingTotals,
  right: SessionTimingTotals,
): SessionTimingTotals {
  return {
    providerWaitMs: left.providerWaitMs + right.providerWaitMs,
    hasProviderWait: left.hasProviderWait || right.hasProviderWait,
    modelResponseMs: left.modelResponseMs + right.modelResponseMs,
    hasModelResponse: left.hasModelResponse || right.hasModelResponse,
    toolMessageCount: left.toolMessageCount + right.toolMessageCount,
    toolTimingCount: left.toolTimingCount + right.toolTimingCount,
    toolIntervals: [...left.toolIntervals, ...right.toolIntervals],
    unplacedToolDurationMs:
      left.unplacedToolDurationMs + right.unplacedToolDurationMs,
  };
}

/** Sum persisted timing signals without double-counting nested delegate work. */
export function sumSessionTiming(
  messages: readonly SessionTimingMessage[],
  now = Date.now(),
): SessionTimingTotals {
  const totals = emptySessionTimingTotals();

  for (const message of messages) {
    const isNested =
      Boolean(message.parentToolCallId) || Boolean(message.nestedParentToolCallId);
    if (isNested) continue;

    if (message.role === "assistant") {
      const providerWaitMs = finiteDuration(message.providerWaitMs);
      if (providerWaitMs !== undefined) {
        totals.providerWaitMs += providerWaitMs;
        totals.hasProviderWait = true;
      }

      const modelResponseMs =
        finiteDuration(message.modelStreamDurationMs) ??
        finiteDuration(message.responseDurationMs);
      if (modelResponseMs !== undefined) {
        totals.modelResponseMs += modelResponseMs;
        totals.hasModelResponse = true;
      }

      if (message.status === "streaming") {
        const startedAt = Date.parse(message.createdAt);
        if (Number.isFinite(startedAt)) {
          totals.modelResponseMs += Math.max(0, now - startedAt);
          totals.hasModelResponse = true;
        }
      }
      continue;
    }

    if (message.role !== "tool") continue;
    if (isAutomaticCompletionRow(message)) continue;
    totals.toolMessageCount += 1;
    const storedDurationMs = finiteDuration(message.toolDurationMs);
    const startedAt = Date.parse(message.createdAt);
    const isRunning = message.toolStatus === "running" || message.status === "streaming";
    const durationMs =
      isRunning && Number.isFinite(startedAt)
        ? Math.max(storedDurationMs ?? 0, now - startedAt)
        : storedDurationMs;
    if (durationMs === undefined) continue;

    totals.toolTimingCount += 1;
    if (Number.isFinite(startedAt)) {
      const completedAt = message.toolCompletedAt
        ? Date.parse(message.toolCompletedAt)
        : Number.NaN;
      totals.toolIntervals.push({
        start: startedAt,
        end:
          Number.isFinite(completedAt) && completedAt >= startedAt
            ? completedAt
            : startedAt + durationMs,
      });
    } else {
      totals.unplacedToolDurationMs += durationMs;
    }
  }

  return totals;
}

function unionDurationMs(intervals: readonly { start: number; end: number }[]): number {
  const sorted = intervals
    .filter((interval) => Number.isFinite(interval.start) && interval.end > interval.start)
    .slice()
    .sort((left, right) => left.start - right.start);
  if (sorted.length === 0) return 0;

  let total = 0;
  let start = sorted[0].start;
  let end = sorted[0].end;
  for (const interval of sorted.slice(1)) {
    if (interval.start <= end) {
      end = Math.max(end, interval.end);
    } else {
      total += end - start;
      start = interval.start;
      end = interval.end;
    }
  }
  return total + end - start;
}

/**
 * Whole percents over `elapsedMs` that add up to 100 (largest remainder).
 * Timers that overlap or exceed the elapsed window are scaled to it first, so
 * the shares never claim more than the whole. Returns `undefined` when the
 * durations cannot close the split — weights that leave time unaccounted for,
 * or more rows than the remainder can distribute — so a partial split is
 * never reported as a closed one.
 */
export function apportionPercentages(
  durations: readonly number[],
  elapsedMs: number,
): number[] | undefined {
  if (!Number.isFinite(elapsedMs) || !(elapsedMs > 0) || durations.length === 0) return undefined;
  const weights = durations.map((value) => Number.isFinite(value) && value > 0 ? value : 0);
  const measured = weights.reduce((sum, value) => sum + value, 0);
  const scale = measured > elapsedMs ? elapsedMs / measured : 1;
  const exact = weights.map((value) => (value * scale / elapsedMs) * 100);
  const percents = exact.map((value) => Math.floor(value));
  let remaining = 100 - percents.reduce((sum, value) => sum + value, 0);
  const order = exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((left, right) => right.fraction - left.fraction || left.index - right.index);
  for (const { index } of order) {
    if (remaining <= 0) break;
    percents[index] += 1;
    remaining -= 1;
  }
  return remaining === 0 ? percents : undefined;
}

export function calculateSessionTimingBreakdown({
  elapsedMs,
  messages,
  now,
  earlierTotals = emptySessionTimingTotals(),
  activeNetworkRequestStartedAt,
}: {
  elapsedMs: number;
  messages: readonly SessionTimingMessage[];
  now: number;
  earlierTotals?: SessionTimingTotals;
  activeNetworkRequestStartedAt?: number;
}): SessionTimingBreakdown {
  const totals = combineSessionTimingTotals(
    earlierTotals,
    sumSessionTiming(messages, now),
  );
  const activeNetworkWaitMs =
    typeof activeNetworkRequestStartedAt === "number" &&
    Number.isFinite(activeNetworkRequestStartedAt)
      ? Math.max(0, now - activeNetworkRequestStartedAt)
      : 0;
  const networkRequestMs = totals.providerWaitMs + activeNetworkWaitMs;
  const hasNetworkRequest = totals.hasProviderWait || activeNetworkWaitMs > 0;
  const toolCallMs =
    totals.toolMessageCount === 0 ||
    totals.toolTimingCount === totals.toolMessageCount
      ? unionDurationMs(totals.toolIntervals) + totals.unplacedToolDurationMs
      : undefined;
  const measured: Array<{ key: "network" | "model" | "tool" | "other"; ms: number }> = [];
  if (hasNetworkRequest) measured.push({ key: "network", ms: networkRequestMs });
  if (totals.hasModelResponse) measured.push({ key: "model", ms: totals.modelResponseMs });
  if (toolCallMs !== undefined) measured.push({ key: "tool", ms: toolCallMs });
  const coveredMs = measured.reduce((sum, part) => sum + part.ms, 0);
  // A real timing signal is measured activity. The placeholder zero-length tool
  // row of a session with no timed work is not one: without any signal there is
  // no basis for an "other time" share or a closed 100% split.
  const hasTimingSignal = hasNetworkRequest || totals.hasModelResponse || totals.toolTimingCount > 0;
  // The untimed remainder closes the split: every dimension plus it covers the
  // whole session elapsed time, so the shares add up to 100%.
  const otherMs = hasTimingSignal && elapsedMs > 0
    ? Math.max(0, elapsedMs - coveredMs)
    : undefined;
  const parts = otherMs === undefined
    ? measured
    : [...measured, { key: "other" as const, ms: otherMs }];
  // Without a closed split the measured rows carry no positive time (a signal
  // would have opened one), so they keep a zero share instead of borrowing the
  // whole; with no elapsed span there is no share at all.
  const percents = elapsedMs <= 0
    ? undefined
    : otherMs === undefined
      ? parts.map(() => 0)
      : apportionPercentages(parts.map((part) => part.ms), elapsedMs);
  const percentOf = (key: (typeof parts)[number]["key"]) => {
    const index = parts.findIndex((part) => part.key === key);
    return index < 0 ? undefined : percents?.[index];
  };

  return {
    ...(hasNetworkRequest
      ? {
          networkRequestMs,
          networkRequestPercent: percentOf("network"),
        }
      : {}),
    ...(totals.hasModelResponse
      ? {
          modelResponseMs: totals.modelResponseMs,
          modelResponsePercent: percentOf("model"),
        }
      : {}),
    ...(toolCallMs !== undefined
      ? {
          toolCallMs,
          toolCallPercent: percentOf("tool"),
        }
      : {}),
    ...(otherMs !== undefined
      ? {
          otherMs,
          otherPercent: percentOf("other"),
        }
      : {}),
  };
}

/**
 * Read earlier transcript pages for the response durations omitted from the
 * renderer's bounded transcript window. The callback keeps this helper
 * independent of the IPC transport and easy to test.
 */
export async function loadEarlierModelResponseDuration(
  messageBefore: number,
  readPage: (options: {
    messageBefore: number;
    messageLimit: number;
    contentLimit: number;
  }) => Promise<SessionTimingPage | null>,
  signal?: AbortSignal,
): Promise<number> {
  let before = messageBefore;
  let total = 0;

  while (before > 0) {
    if (signal?.aborted) return total;
    const page = await readPage({
      messageBefore: before,
      messageLimit: SESSION_TIMING_PAGE_SIZE,
      contentLimit: SESSION_TIMING_CONTENT_LIMIT,
    });
    if (signal?.aborted) return total;
    if (!page) throw new Error("Session timing history is unavailable");

    total += sumModelResponseDuration(page.messages ?? []);
    if (page.hasMoreBefore !== true) return total;

    const nextBefore = page.messageStart;
    if (
      typeof nextBefore !== "number" ||
      !Number.isInteger(nextBefore) ||
      nextBefore < 0 ||
      nextBefore >= before
    ) {
      throw new Error("Session timing history did not advance");
    }
    before = nextBefore;
  }

  return total;
}

export async function loadEarlierSessionTiming(
  messageBefore: number,
  readPage: (options: {
    messageBefore: number;
    messageLimit: number;
    contentLimit: number;
  }) => Promise<SessionTimingPage | null>,
  signal?: AbortSignal,
): Promise<SessionHistoryTotals> {
  let before = messageBefore;
  let totals: SessionHistoryTotals = emptySessionTimingTotals();
  const usageRows: MessageUsage[] = [];

  while (before > 0) {
    if (signal?.aborted) return totals;
    const page = await readPage({
      messageBefore: before,
      messageLimit: SESSION_TIMING_PAGE_SIZE,
      contentLimit: SESSION_TIMING_CONTENT_LIMIT,
    });
    if (signal?.aborted) return totals;
    if (!page) throw new Error("Session timing history is unavailable");

    const usage = summarizeMessageUsage(page.messages ?? []);
    if (usage) usageRows.push(usage);
    totals = combineSessionTimingTotals(
      totals,
      sumSessionTiming(page.messages ?? []),
    );
    if (page.hasMoreBefore !== true) break;

    const nextBefore = page.messageStart;
    if (
      typeof nextBefore !== "number" ||
      !Number.isInteger(nextBefore) ||
      nextBefore < 0 ||
      nextBefore >= before
    ) {
      throw new Error("Session timing history did not advance");
    }
    before = nextBefore;
  }

  if (usageRows.length) totals.usage = summarizeUsageRows(usageRows);
  return totals;
}

export function calculateSessionTiming({
  createdAt,
  updatedAt,
  isRunning,
  messages,
  now,
  earlierModelResponseMs = 0,
  activeModelRequestStartedAt,
}: {
  createdAt: string;
  updatedAt: string;
  isRunning: boolean;
  messages: readonly SessionTimingMessage[];
  now: number;
  earlierModelResponseMs?: number;
  activeModelRequestStartedAt?: number;
}): SessionTiming | undefined {
  const startedAt = Date.parse(createdAt);
  if (!Number.isFinite(startedAt)) return undefined;

  const updatedAtMs = Date.parse(updatedAt);
  const endedAt = isRunning || !Number.isFinite(updatedAtMs) ? now : updatedAtMs;
  const elapsedMs = Math.max(0, endedAt - startedAt);
  const streamingMessageStartedAt = [...messages]
    .reverse()
    .find(
      (message) =>
        message.role === "assistant" &&
        !message.parentToolCallId &&
        !message.nestedParentToolCallId &&
        message.status === "streaming",
    )?.createdAt;
  const streamingStartedAt = streamingMessageStartedAt
    ? Date.parse(streamingMessageStartedAt)
    : Number.NaN;
  const activeStartedAt = Number.isFinite(activeModelRequestStartedAt)
    ? activeModelRequestStartedAt
    : streamingStartedAt;
  const activeModelResponseMs =
    isRunning &&
    typeof activeStartedAt === "number" &&
    Number.isFinite(activeStartedAt)
      ? Math.max(0, now - activeStartedAt)
      : 0;
  const modelResponseMs =
    Math.max(0, earlierModelResponseMs) +
    sumModelResponseDuration(messages) +
    activeModelResponseMs;

  return {
    elapsedMs,
    modelResponseMs,
    modelResponsePercent:
      elapsedMs > 0 ? Math.round((modelResponseMs / elapsedMs) * 100) : undefined,
  };
}
