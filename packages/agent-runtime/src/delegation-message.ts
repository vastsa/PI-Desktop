import type { ToolTokenUsage, UiMessage } from "@pi-desktop/shared";
import type { DelegationRecord } from "./runtime.js";

function delegationInstructionDetails(record: DelegationRecord) {
  const instructions = record.instructions?.snapshot();
  return instructions && Object.values(instructions).some(ids => ids.length) ? { instructions } : {};
}

export function delegationInstructionNote(record: DelegationRecord): string {
  const { instructions } = delegationInstructionDetails(record);
  return instructions ? `Instructions: ${instructions.queued.length} queued, ${instructions.delivered.length} delivered, ${instructions.undelivered.length} undelivered.` : "";
}

/** TaskList remains a summary. Only the individual Task snapshot carries the report. */
export function delegationSummary(record: DelegationRecord): Record<string, unknown> {
  const { result } = record;
  return {
    delegationId: record.delegationId,
    agent: record.agentName,
    modelId: record.modelId,
    thinkingLevel: record.thinkingLevel,
    status: record.status,
    startedAt: record.startedAt,
    turns: result?.turns ?? record.turns,
    toolCalls: result?.toolCalls ?? record.toolCalls,
    ...(record.lastToolName ? { lastToolName: record.lastToolName } : {}),
    ...(record.completedAt ? { completedAt: record.completedAt } : {}),
    ...(result?.modelFailures ? { modelFailures: result.modelFailures } : {}),
    ...(result?.error ? { error: result.error } : {}),
    ...(result?.contextCompactions ? { contextCompactions: result.contextCompactions } : {}),
    ...(result?.contextDegraded ? { contextDegraded: result.contextDegraded } : {}),
    ...(result?.scratchReportPath ? { scratchReportPath: result.scratchReportPath } : {}),
    ...(record.resumedFrom ? { resumedFrom: record.resumedFrom } : {}),
    ...(record.modelChangedFrom ? { modelChangedFrom: record.modelChangedFrom } : {}),
    ...(record.policy ? { delegationPolicy: record.policy } : {}),
    ...(record.modelSelection ? { delegationModel: record.modelSelection } : {}),
    ...delegationInstructionDetails(record),
  };
}

/** Refresh the original Task row without repeating the tool or its token usage. */
export function settledDelegationMessage(
  message: UiMessage,
  summary: Record<string, unknown>,
  output?: DelegationRecord["result"],
): UiMessage {
  const result = {
    content: [
      { type: "text", text: `Delegation ${summary.delegationId}: ${summary.status}.` },
    ],
    details: output ? { ...summary, reportKind: output.reportKind, report: output.report } : summary,
  };
  return { ...message, content: JSON.stringify(result), toolResult: result };
}

/** Retain the original, already completed Task call when its delegate starts. */
export function taskMessageSnapshot({
  toolCallId,
  toolName,
  args,
  startedAt,
  endedAt,
  result,
  toolUsage,
}: {
  toolCallId: string;
  toolName: string;
  args: unknown;
  startedAt: number;
  endedAt: number;
  result: unknown;
  toolUsage?: ToolTokenUsage;
}): UiMessage {
  return {
    id: toolCallId,
    role: "tool",
    content: JSON.stringify(result),
    createdAt: new Date(startedAt).toISOString(),
    toolCallId,
    toolName,
    toolArgs: args,
    toolStatus: "success",
    toolResult: result,
    toolCompletedAt: new Date(endedAt).toISOString(),
    toolDurationMs: Math.max(0, endedAt - startedAt),
    ...(toolUsage ? { toolUsage } : {}),
    status: "complete",
    isError: false,
  };
}
