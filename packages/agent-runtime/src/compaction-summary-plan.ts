import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import {
  COMPACTION_SUMMARY_REASONING_RESERVE_TOKENS,
  type SummaryRequestBudget,
} from "./compaction-summary-budget.js";
import {
  addSummaryUsage,
  compactionSummaryInputLimit,
  compactionSummaryRequestOutputCeiling,
  compactionSummaryReserveTokens,
  estimateSummaryPromptTokens,
  planSummaryChunks,
  reduceSummaryInput,
} from "./compaction-summary-input.js";
import { previousSummaryBody } from "./compaction-summary-text.js";
import type { CompactResult, CompactionPreparation, FileOperations, Result } from "./pi-runtime-types.js";

/**
 * How the summary of one checkpoint is requested (ADR 0282, ADR 0302,
 * issue #3099): one request for the full or once-reduced input, or a chain of
 * chunks when no single prompt fits. Every request shares the same
 * `SummaryRequestBudget`.
 */

export type SummaryWindow = { hardLimit: number; requestHeadroom: number };

export type SummaryPlan<T extends CompactionPreparation> =
  | { kind: "single"; input: T }
  | { kind: "chunked"; chunks: AgentMessage[][] }
  | { kind: "over_budget" };

/** Tokens one summary prompt may carry for this window and summary budget. */
export function summaryPromptLimit(
  window: SummaryWindow,
  modelMaxTokens: number | undefined,
  budget: SummaryRequestBudget,
): number {
  const input = { ...window, ...(modelMaxTokens !== undefined ? { modelMaxTokens } : {}) };
  return compactionSummaryInputLimit({
    ...input,
    outputCeiling: compactionSummaryRequestOutputCeiling({
      ...input,
      summaryCap: budget.limits.summaryCap,
      reasoningReserve: COMPACTION_SUMMARY_REASONING_RESERVE_TOKENS.low,
    }),
  });
}

/**
 * The prompt as the summary request will send it: the previous checkpoint
 * contributes only its model-written body.
 */
function asSent<T extends CompactionPreparation>(preparation: T): T {
  const previousSummary = previousSummaryBody(preparation.previousSummary);
  if (previousSummary === preparation.previousSummary) return preparation;
  const { previousSummary: _dropped, ...rest } = preparation;
  return (previousSummary === undefined ? rest : { ...rest, previousSummary }) as T;
}

export function planCompactionSummary<T extends CompactionPreparation>(
  preparation: T,
  window: SummaryWindow,
  modelMaxTokens: number | undefined,
  budget: SummaryRequestBudget,
): SummaryPlan<T> {
  const limit = summaryPromptLimit(window, modelMaxTokens, budget);
  const sent = asSent(preparation);
  const fits = (input: CompactionPreparation) => estimateSummaryPromptTokens(input) < limit;
  if (fits(sent)) return { kind: "single", input: preparation };
  const reduced = reduceSummaryInput(preparation);
  if (reduced && fits(asSent(reduced))) return { kind: "single", input: reduced };
  const chunks = planSummaryChunks(reduced ?? preparation, {
    summaryInputLimit: limit,
    reserveTokens: compactionSummaryReserveTokens({
      ...(sent.previousSummary !== undefined ? { previousSummary: sent.previousSummary } : {}),
      outputBudget: budget.limits.summaryCap,
    }),
  });
  return chunks ? { kind: "chunked", chunks } : { kind: "over_budget" };
}

function emptyFileOps(): FileOperations {
  return { read: new Set(), written: new Set(), edited: new Set() };
}

/**
 * Summarize a range no single prompt can carry. Each chunk is one summary
 * request carrying the running summary of the chunks before it, all under
 * one budget, so the chain converges on one bounded summary. Only the last
 * chunk receives the file operations, so the appendix is written once. A
 * failed chunk fails the whole chain: a partial chain is never returned.
 */
export async function generateChunkedSummary(
  preparation: CompactionPreparation,
  chunks: AgentMessage[][],
  generate: (chunk: CompactionPreparation) => Promise<Result<CompactResult>>,
): Promise<Result<CompactResult>> {
  let summary = preparation.previousSummary;
  let usage: Usage | undefined;
  let details: unknown;
  for (const [index, messages] of chunks.entries()) {
    const last = index === chunks.length - 1;
    const step = await generate({
      ...preparation,
      messagesToSummarize: messages,
      turnPrefixMessages: [],
      isSplitTurn: false,
      previousSummary: summary,
      fileOps: last ? preparation.fileOps : emptyFileOps(),
      recentFileOps: last ? preparation.recentFileOps : undefined,
    });
    if (!step.ok) return step;
    summary = step.value.summary;
    usage = addSummaryUsage(usage, step.value.usage);
    if (last) details = step.value.details;
  }
  return {
    ok: true,
    value: {
      summary: summary ?? "",
      tokensBefore: preparation.tokensBefore,
      ...(usage ? { usage } : {}),
      retainedTail: preparation.retainedTail,
      details,
    },
  };
}
