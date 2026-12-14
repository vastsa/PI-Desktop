import { createReadStream } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";
import { stripWinLongPrefix } from "../path-utils";

export type CodexObject = Record<string, unknown>;

export function object(value: unknown): CodexObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as CodexObject)
    : undefined;
}

export function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function jsonObject(text: unknown): CodexObject | undefined {
  if (typeof text !== "string") return undefined;
  try {
    return object(JSON.parse(text));
  } catch {
    return undefined;
  }
}

export function isCodexSubagent(threadSource: unknown, source: unknown): boolean {
  if (threadSource === "subagent" || source === "subagent") return true;
  const origin = object(source) ?? jsonObject(source);
  return origin !== undefined && Object.hasOwn(origin, "subagent");
}

export function codexTitle(value: unknown, id: string): string | undefined {
  const title = string(value)?.trim();
  return title && title.toLowerCase() !== id.toLowerCase() ? title : undefined;
}

export function iso(value: unknown, fallback?: string): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

export function toMillis(value: unknown): number | undefined {
  const epoch = number(value);
  return epoch !== undefined && Math.abs(epoch) < 100_000_000_000 ? epoch * 1000 : epoch;
}

export function archiveFileId(file: string): string | undefined {
  return /(?:^|[-_])([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.jsonl(?:\.zst)?$/i.exec(
    path.basename(file),
  )?.[1]?.toLowerCase();
}

const SESSION_DIRS = ["sessions", "archived_sessions"] as const;
const ROLLOUT_EXTENSION = /\.jsonl(?:\.zst)?$/i;

export async function listRollouts(root: string) {
  const files: Array<{ filePath: string; archived: boolean }> = [];
  let truncated = false;
  for (const dir of SESSION_DIRS) {
    const folders = [path.join(root, dir)];
    for (const folder of folders) {
      try {
        const entries = await readdir(folder, { withFileTypes: true });
        for (const entry of entries) {
          const filePath = path.join(folder, entry.name);
          if (entry.isDirectory()) folders.push(filePath);
          else if (entry.isFile() && ROLLOUT_EXTENSION.test(entry.name)) {
            files.push({ filePath, archived: dir === "archived_sessions" });
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") truncated = true;
      }
    }
  }
  return { files, truncated };
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== "" && relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function sourceRollout(root: string, filePath: string): Promise<string | undefined> {
  if (!filePath || !ROLLOUT_EXTENSION.test(filePath)) return undefined;
  const sourceRoot = stripWinLongPrefix(root);
  const resolvedPath = path.resolve(sourceRoot, stripWinLongPrefix(filePath));
  if (!SESSION_DIRS.some((dir) => isWithin(path.join(sourceRoot, dir), resolvedPath))) return undefined;
  try {
    const [resolvedRoot, file] = await Promise.all([realpath(sourceRoot), realpath(resolvedPath)]);
    if (SESSION_DIRS.some((dir) => isWithin(path.join(resolvedRoot, dir), file))) return file;
  } catch {
    // Archive moves and copies can leave a stale or missing rollout path.
  }
  return undefined;
}

/** Split on literal LF so Unicode paragraph separators stay inside JSON strings. */
export async function* rolloutRecords(
  filePath: string,
  accept?: (line: string, ordinal: number) => boolean,
): AsyncGenerator<{ row: CodexObject; ordinal: number }> {
  const input = createReadStream(filePath);
  const decompressor = filePath.toLowerCase().endsWith(".zst") ? createZstdDecompress() : undefined;
  const stream = decompressor ?? input;
  // The iterator reports read failures. Also observe the pipeline rejection
  // when a header-only scan intentionally closes the decompressor early.
  const completed = decompressor && pipeline(input, decompressor).catch(() => undefined);
  const decoder = new StringDecoder("utf8");
  const pending: string[] = [];
  let ordinal = 0;
  try {
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
      const current = decoder.write(chunk);
      let start = 0;
      for (let end = current.indexOf("\n"); end !== -1; end = current.indexOf("\n", start)) {
        const fragment = current.slice(start, end);
        const line = pending.length ? pending.join("") + fragment : fragment;
        pending.length = 0;
        const row = (!accept || accept(line, ordinal)) && jsonObject(line);
        if (row) yield { row, ordinal };
        ordinal++;
        start = end + 1;
      }
      if (start < current.length) pending.push(current.slice(start));
    }
    const lastLine = pending.join("") + decoder.end();
    const row = (!accept || accept(lastLine, ordinal)) && jsonObject(lastLine);
    if (row) yield { row, ordinal };
  } finally {
    stream.destroy();
    await completed;
  }
}

export async function readCodexDatabase<T>(
  filePath: string,
  read: (db: DatabaseSync) => T,
): Promise<T | undefined> {
  let db: DatabaseSync | undefined;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(filePath, { readOnly: true });
    db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF");
    return read(db);
  } catch {
    // Older, missing, or unreadable indexes still have the rollout fallback.
    return undefined;
  } finally {
    db?.close();
  }
}

export function columns(db: DatabaseSync, table: "threads" | "projects" | "thread_turns" | "thread_items"): Set<string> {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)));
}
