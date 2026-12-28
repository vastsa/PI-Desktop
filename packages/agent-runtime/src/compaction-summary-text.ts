import { estimateSummaryTokens } from "./compaction-summary-budget.js";
import type { FileOperations } from "./pi-runtime-types.js";

/**
 * Host-written text around a model-written checkpoint summary (issue #3099):
 * the file appendix appended after the body, and the cleanup applied to the
 * previous checkpoint's summary before it is shown to the next request.
 */

/**
 * The previous checkpoint summary as the next summary request should see it:
 * the model-written body only. The host appends the file appendix and then the
 * Expert revision reminder to every checkpoint, so passing them back made the
 * model copy them into the body while a fresh appendix and reminder were
 * appended again — one more copy every generation.
 *
 * Only that trailing host text is removed. The same markers inside the body
 * (a model quoting a reminder or a tag) are content and are kept.
 */
export function previousSummaryBody(summary: string | undefined, details?: unknown): string | undefined {
  if (!summary) return undefined;
  // A quoted header and a real notice can be identical. Keep ambiguous text
  // from older checkpoints rather than guessing where the model stopped.
  const offset = details && typeof details === "object" && "expertReminderOffset" in details
    ? details.expertReminderOffset : undefined;
  const appended = typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0
    && summary.startsWith(offset === 0 ? '[Expert "' : '\n\n[Expert "', offset);
  const text = appended ? summary.slice(0, offset) : summary;
  const files = details && typeof details === "object" && "fileAppendixOffset" in details
    ? details.fileAppendixOffset : undefined;
  // The renderer always adds two newlines before its first section. Never
  // scan backwards: the model body may itself end in an identical block.
  const hasAppendix = typeof files === "number" && Number.isSafeInteger(files) && files > 0
    && ["\n\n<read-files>\n", "\n\n<modified-files>\n", "\n\n[file list truncated: "]
      .some(prefix => text.startsWith(prefix, files));
  const body = (hasAppendix ? text.slice(0, files) : text).trim();
  return body.length > 0 ? body : undefined;
}

export type CheckpointFileLists = {
  readFiles: string[];
  modifiedFiles: string[];
};

/**
 * Complete file lists for checkpoint details. Details are structured and
 * never shown to the model, so they keep every path; only the appendix in
 * the summary text is bounded.
 */
export function checkpointFileLists(fileOps: FileOperations): CheckpointFileLists {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  return {
    readFiles: [...fileOps.read].filter((path) => !modified.has(path)).sort(),
    modifiedFiles: [...modified].sort(),
  };
}

function render(read: string[], modified: string[], omitted: number): string {
  const sections = [
    ...(read.length ? [`<read-files>\n${[...read].sort().join("\n")}\n</read-files>`] : []),
    ...(modified.length ? [`<modified-files>\n${[...modified].sort().join("\n")}\n</modified-files>`] : []),
    ...(omitted > 0 ? [`[file list truncated: ${omitted} more ${omitted === 1 ? "path" : "paths"} omitted]`] : []),
  ];
  return sections.length ? `\n\n${sections.join("\n\n")}` : "";
}

/**
 * The file appendix, bounded to `capTokens`. Paths are admitted whole in
 * priority order — files modified by the range being compacted, then files
 * modified earlier, then files read — so a cap never cuts a path in half and
 * the most relevant paths survive. Without a cap the output is exactly the
 * unbounded appendix the summary has always carried.
 */
export function formatFileAppendix(
  lists: CheckpointFileLists,
  recent: FileOperations | undefined,
  capTokens: number,
): string {
  const full = render(lists.readFiles, lists.modifiedFiles, 0);
  if (estimateSummaryTokens(full) <= capTokens) return full;
  const recentModified = new Set([...(recent?.edited ?? []), ...(recent?.written ?? [])]);
  const recentRead = recent?.read ?? new Set<string>();
  const byRecency = (paths: string[], isRecent: (path: string) => boolean) => [
    ...paths.filter(isRecent),
    ...paths.filter((path) => !isRecent(path)),
  ];
  const queue: Array<{ path: string; modified: boolean }> = [
    ...byRecency(lists.modifiedFiles, (path) => recentModified.has(path))
      .map((path) => ({ path, modified: true })),
    ...byRecency(lists.readFiles, (path) => recentRead.has(path))
      .map((path) => ({ path, modified: false })),
  ];
  const read: string[] = [];
  const modified: string[] = [];
  let admitted = 0;
  for (const item of queue) {
    const nextRead = item.modified ? read : [...read, item.path];
    const nextModified = item.modified ? [...modified, item.path] : modified;
    const remaining = queue.length - admitted - 1;
    if (estimateSummaryTokens(render(nextRead, nextModified, remaining)) > capTokens) break;
    if (item.modified) modified.push(item.path);
    else read.push(item.path);
    admitted += 1;
  }
  const appendix = render(read, modified, queue.length - admitted);
  return estimateSummaryTokens(appendix) <= capTokens ? appendix : "";
}

/**
 * A plugin strategy's checkpoint: its new summary after the previous one
 * (issue #3099). The concatenation is held to `capTokens`; when it would not
 * fit, the oldest paragraphs of the previous body are dropped first, so the
 * session keeps compacting instead of failing on every later attempt. Returns
 * undefined only when the new summary alone exceeds the cap.
 */
export function joinSummariesWithinCap(
  previous: string | undefined,
  latest: string,
  capTokens: number,
): { text: string; trimmed: boolean } | undefined {
  if (estimateSummaryTokens(latest) > capTokens) return undefined;
  const body = previous;
  if (!body) return { text: latest, trimmed: false };
  const join = (head: string) => (head ? `${head}\n\n${latest}` : latest);
  if (estimateSummaryTokens(join(body)) <= capTokens) return { text: join(body), trimmed: false };
  const paragraphs = body.split(/\n{2,}/);
  while (paragraphs.length > 0) {
    paragraphs.shift();
    const candidate = join(paragraphs.join("\n\n"));
    if (estimateSummaryTokens(candidate) <= capTokens) return { text: candidate, trimmed: true };
  }
  return { text: latest, trimmed: true };
}
