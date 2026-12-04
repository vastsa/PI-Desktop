export const FILE_LINES_ADD_CHANNEL = "composer.addFileLines";
export const MAX_FILE_LINE_REFERENCES = 4;
export const MAX_FILE_LINE_NUMBER = 2_147_483_647;
// Match the Host Read line budget.
export const MAX_FILE_LINE_RANGE_LINES = 4_000;

export type FileLineRange = { start: number; end: number; mtimeMs: number; size: number; selectionSha256: string };
export type FileLineReference = FileLineRange & { path: string; workspace: string };

export function parseFileLineRange(value: unknown): FileLineRange | undefined {
  if (!value || typeof value !== "object") return;
  const { start, end, mtimeMs, size, selectionSha256 } = value as Partial<FileLineRange>;
  if (typeof start !== "number" || typeof end !== "number" ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs) ||
      typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > 2 * 1024 * 1024 ||
      typeof selectionSha256 !== "string" || !/^[0-9a-f]{64}$/.test(selectionSha256) ||
      start < 1 || end < start || end > MAX_FILE_LINE_NUMBER ||
      end - start + 1 > MAX_FILE_LINE_RANGE_LINES) return;
  return { start, end, mtimeMs, size, selectionSha256 };
}

export function parseFileLineReference(value: unknown): FileLineReference | undefined {
  const range = parseFileLineRange(value);
  if (!range) return;
  const { path, workspace } = value as Partial<FileLineReference>;
  if (typeof path !== "string" || typeof workspace !== "string" ||
      !path || !workspace || path.length > 4096 || workspace.length > 4096 ||
      /[\0\r\n]/.test(path) || /[\0\r\n]/.test(workspace)) return;
  return { path, workspace, ...range };
}

export function fileLineLabel(name: string, { start, end }: Pick<FileLineRange, "start" | "end">): string {
  return `${name} (${start === end ? start : `${start}:${end}`})`;
}
