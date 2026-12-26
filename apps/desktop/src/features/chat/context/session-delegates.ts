import type { SubagentLiveSummary, ThinkingLevel, UiMessage } from "@pi-desktop/shared";
import { delegationChainMaps } from "../../../lib/assistant-turns";
import { turnUsageBreakdown } from "../../../lib/context-usage";
import { delegationIdForMessage, recordedDelegationId } from "../../../lib/subagent-panel";
import { isDelegationStartTool, delegationLifecycleKind } from "../../../lib/tool-display";
import {
  collectDelegationStatuses,
  collectDelegationTimings,
  delegationIsCreating,
  isDelegationActivityItem,
  subagentOutcome,
  type SubagentOutcome,
  type SubagentTiming,
} from "../../../lib/subagent-topology";
import { delegateTaskDescription } from "../../../lib/subagent-transcript";
import { delegateAgentName, delegateModelId, delegateThinkingLevel } from "../transcript/model";

export type ContextDelegate = {
  id: string;
  agent: string;
  task: string;
  model: string;
  thinkingLevel?: ThinkingLevel;
  status: SubagentOutcome;
  /** Running, but its Task call has not returned the delegate handle yet. */
  creating: boolean;
  /** Recorded run time of every settled call in a resumed chain. */
  settledMs: number;
  /** Start of the call still running, when one is. */
  runningSince: number | null;
  /** Whether any run time was recorded at all; unrecorded time is not estimated. */
  timed: boolean;
  /** Every token the delegate's own requests used, cache included. */
  totalTokens: number | null;
  outputTokens: number | null;
};

const NO_DELEGATES: readonly ContextDelegate[] = [];
type Usage = { total: number; output: number; model: string; counted: boolean };

function argText(message: UiMessage, key: string): string {
  const args = message.toolArgs;
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" ? value.trim() : "";
}

/** Usage and the last effective model of the rows each Task call produced. */
function usageByCall(messages: readonly UiMessage[]) {
  const names = new Map<string, string>();
  const usage = new Map<string, Usage>();
  for (const message of messages) {
    const parent = message.parentToolCallId;
    if (!parent) continue;
    if (message.agentName) names.set(parent, message.agentName);
    if (message.role !== "assistant") continue;
    const entry = usage.get(parent) ?? { total: 0, output: 0, model: "", counted: false };
    if (message.usage) {
      const breakdown = turnUsageBreakdown(message.usage);
      entry.total += breakdown.totalTokens;
      entry.output += breakdown.outputTokens;
      entry.counted = true;
    }
    if (message.modelId) entry.model = message.modelId;
    usage.set(parent, entry);
  }
  return { names, usage };
}

/** One call's recorded run time; a call still being created ticks from its own timestamp. */
function span(call: UiMessage, outcome: SubagentOutcome, timings: ReadonlyMap<string, SubagentTiming>) {
  const id = recordedDelegationId(call);
  const timing = id ? timings.get(id) : undefined;
  const creating = outcome === "running" && delegationIsCreating(call);
  const start = timing?.startedAt ?? (creating && call.createdAt ? Date.parse(call.createdAt) || undefined : undefined);
  return { start, end: timing?.completedAt };
}

/**
 * Every delegate of the session, newest first, with the same reading window
 * and ids as SubagentTranscriptTab. A resumed chain is one delegate
 * conversation, so its calls share one row whose usage and run time add up
 * across the chain; lifecycle polls are never rows.
 */
export function contextDelegates(
  messages: readonly UiMessage[],
  running: boolean,
  liveSubagents?: ReadonlyMap<string, SubagentLiveSummary>,
): readonly ContextDelegate[] {
  const calls = messages.filter(message => message.role === "tool" && isDelegationStartTool(message.toolName));
  if (!calls.length) return NO_DELEGATES;
  const tools = messages.filter(message => message.role === "tool" && (isDelegationStartTool(message.toolName) || delegationLifecycleKind(message.toolName)))
    .map(message => ({ kind: "tool" as const, message }));
  const statuses = collectDelegationStatuses(tools, { turnLive: running, liveSubagents });
  const timings = collectDelegationTimings(tools);
  // `childOf` maps a call to the later call that resumed it.
  const { childOf } = delegationChainMaps(calls);
  const resumed = new Map<string, string>();
  for (const [prior, next] of childOf) resumed.set(next, prior);
  const byCall = new Map(calls.flatMap(call => call.toolCallId ? [[call.toolCallId, call] as const] : []));
  const { names, usage } = usageByCall(messages);
  const result = new Map<string, ContextDelegate>();
  for (const item of tools.filter(isDelegationActivityItem).reverse()) {
    const latest = item.message;
    if (!latest.toolCallId || childOf.has(latest.toolCallId)) continue;
    const id = delegationIdForMessage(latest);
    if (result.has(id)) continue;
    const chain: UiMessage[] = [];
    const seen = new Set<string>();
    for (let call: UiMessage | undefined = latest; call?.toolCallId && !seen.has(call.toolCallId);
      call = byCall.get(resumed.get(call.toolCallId) ?? "")) {
      seen.add(call.toolCallId);
      chain.push(call);
    }
    const status = subagentOutcome(latest, statuses);
    let settledMs = 0, runningSince: number | null = null, timed = false;
    let totalTokens: number | null = null, outputTokens: number | null = null;
    for (const call of chain) {
      const outcome = call === latest ? status : subagentOutcome(call, statuses);
      const { start, end } = span(call, outcome, timings);
      // A call that ended without a recorded end time adds nothing: unknown
      // run time is never estimated.
      if (start !== undefined && end !== undefined) {
        timed = true;
        settledMs += Math.max(0, end - start);
      } else if (start !== undefined && outcome === "running") {
        timed = true;
        runningSince = start;
      }
      const spent = usage.get(call.toolCallId ?? "");
      if (spent?.counted) {
        totalTokens = (totalTokens ?? 0) + spent.total;
        outputTokens = (outputTokens ?? 0) + spent.output;
      }
    }
    result.set(id, {
      id,
      agent: names.get(latest.toolCallId) || delegateAgentName(latest),
      task: delegateTaskDescription(latest).slice(0, 800),
      model: delegateModelId(latest) || usage.get(latest.toolCallId)?.model || argText(latest, "model"),
      thinkingLevel: delegateThinkingLevel(latest),
      status,
      creating: status === "running" && delegationIsCreating(latest),
      settledMs,
      runningSince,
      timed,
      totalTokens,
      outputTokens,
    });
  }
  return [...result.values()];
}

/** Elapsed run time at `now`, or null when none was recorded. */
export function delegateElapsedMs(delegate: ContextDelegate, now: number): number | null {
  if (!delegate.timed) return null;
  return delegate.settledMs + (delegate.runningSince === null ? 0 : Math.max(0, now - delegate.runningSince));
}

/** Average output tokens per elapsed second; null when either is unknown. */
export function delegateSpeed(delegate: ContextDelegate, elapsedMs: number | null): number | null {
  return elapsedMs && delegate.outputTokens !== null ? delegate.outputTokens * 1000 / elapsedMs : null;
}
