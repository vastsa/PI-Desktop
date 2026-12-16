import { aggregateUsage } from "./message-usage.js";
import type { MessageUsage, ModelCall, UiMessage } from "./types/messages.js";

type UsageMessage = Pick<UiMessage, "role" | "status" | "parentToolCallId" | "nestedParentToolCallId" | "usage">;

export function summarizeMessageUsage(messages: readonly UsageMessage[], earlier?: MessageUsage) {
  const rows = earlier ? [earlier] : [];
  for (const message of messages) {
    if (message.role === "assistant" && message.status !== "streaming" && message.usage &&
        !message.parentToolCallId && !message.nestedParentToolCallId) rows.push(message.usage);
  }
  return summarizeUsageRows(rows);
}

export function summarizeUsageRows(rows: readonly MessageUsage[]) {
  const usage = aggregateUsage(rows);
  if (!usage || rows.length < 2) return usage;
  if (rows.some((row) => row.outputTokens > 0 && row.reasoningTokens === undefined)) delete usage.reasoningTokens;
  return usage;
}

type Reason = NonNullable<ModelCall["stopReason"]>;

export function summarizeModelCalls(usage: MessageUsage) {
  const records = usage.operations?.length ? usage.operations : [usage];
  const reasons = new Map<Reason, number>();
  let count = 0;
  let durationMs = 0;
  let output = 0;
  let fastest = 0;
  let rateCount = 0;
  let slowest = Infinity;
  let latencyCount = 0;
  let latencySum = 0;
  let earliest = Infinity;
  let latest = 0;
  for (const record of records) {
    const call = record.modelCall;
    if (!call || !Number.isFinite(call.durationMs) || call.durationMs < 0) continue;
    count++;
    durationMs += call.durationMs;
    output += record.outputTokens;
    if (call.durationMs > 0 && record.outputTokens > 0) {
      rateCount++;
      const rate = record.outputTokens * 1000 / call.durationMs;
      slowest = Math.min(slowest, rate);
      fastest = Math.max(fastest, rate);
    }
    const latency = call.firstTokenMs;
    if (typeof latency === "number" && latency >= 0 && latency <= call.durationMs) {
      latencyCount++;
      latencySum += latency;
      earliest = Math.min(earliest, latency);
      latest = Math.max(latest, latency);
    }
    const reason = call.stopReason;
    if (reason && ["stop", "length", "toolUse", "error", "aborted", "deferred"].includes(reason)) {
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
  }
  if (!count) return undefined;
  return {
    count, durationMs, reasons, complete: count === records.length && output === usage.outputTokens,
    average: durationMs > 0 && output > 0 ? output * 1000 / durationMs : undefined,
    rates: rateCount > 1 ? { fastest, slowest } : undefined,
    latency: latencyCount ? { count: latencyCount, average: latencySum / latencyCount, earliest, latest } : undefined,
  };
}
