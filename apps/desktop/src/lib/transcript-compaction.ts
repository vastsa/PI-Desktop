import type { ContextCompactionMark } from "@pi-desktop/shared";

/** A stream mark gains its summary from the existing session detail read. */
export type TranscriptCompactionMark = ContextCompactionMark & { summary?: string };

/** Row reuse and React memoization must agree, including on a text-only backfill. */
export function compactionMarksEqual(a: TranscriptCompactionMark, b: TranscriptCompactionMark): boolean {
  return a === b || (
    a.id === b.id && a.throughMessageId === b.throughMessageId &&
    a.generation === b.generation && a.summarized === b.summarized && a.fallback === b.fallback &&
    a.summaryTokens === b.summaryTokens && a.summary === b.summary &&
    a.createdAt === b.createdAt && a.modelId === b.modelId && a.providerId === b.providerId
  );
}
