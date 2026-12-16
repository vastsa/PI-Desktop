import os from "node:os";
import path from "node:path";
import type { UiMessage } from "@pi-desktop/shared";
import { stripWinLongPrefix } from "../path-utils";
import { convertCodexItem, enrichCodexMessages, itemTime, legacySyntheticText, userText } from "./codex-items";
import { codexUserPromptKey, readRollout, scanRollout } from "./codex-rollout";
import { applyCodexDesktopProjects } from "./codex-desktop-projects";
import {
  archiveFileId,
  codexTitle,
  columns,
  isCodexSubagent,
  iso,
  jsonObject,
  listRollouts,
  number,
  readCodexDatabase,
  rolloutRecords,
  sourceRollout,
  string,
  toMillis,
} from "./codex-source";
import type { ExternalSessionSummary, ImportedSession, ImportedUiMessage } from "./types";
import { importedSessionId, truncateTitle } from "./types";

const STATE_DB = "state_5.sqlite";
const HISTORY_DB = "thread_history_1.sqlite";
const EPOCH = new Date(0).toISOString();
type CodexWindow = { tokens: number; totalTokens: number };
const codexWindows = new Map<string, Promise<Map<string, CodexWindow>>>();

function rolloutPathKey(root: string, filePath: string): string {
  const resolved = stripWinLongPrefix(path.resolve(root, filePath));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function codexHistoryRoot(): string {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

/** Restore source windows for sessions imported before the usage schema kept this field. */
export async function attachHistoricalCodexWindows(
  sessionId: string,
  messages: UiMessage[],
  root = codexHistoryRoot(),
): Promise<UiMessage[]> {
  const id = sessionId.startsWith("import-codex-") ? sessionId.slice("import-codex-".length) : "";
  if (!id) return messages;
  const needsWindow = (message: UiMessage) => Boolean(message.turnId && message.usage &&
    !message.usage.usageOrigin && !message.usage.contextWindowTokens);
  if (!messages.some(needsWindow)) return messages;

  const key = path.join(root, id);
  let pending = codexWindows.get(key);
  if (!pending) {
    pending = readCodexWindows(root, id).catch(() => new Map());
    if (codexWindows.size >= 24) codexWindows.delete(codexWindows.keys().next().value!);
    codexWindows.set(key, pending);
  }
  const windows = await pending;
  return messages.map((message) => {
    const usage = message.usage;
    const window = message.turnId && needsWindow(message) ? windows.get(message.turnId) : undefined;
    return !window || !usage || window.totalTokens !== usage.totalTokens ? message : {
      ...message, usage: { ...usage, contextWindowTokens: window.tokens },
    };
  });
}

async function readCodexWindows(root: string, id: string): Promise<Map<string, CodexWindow>> {
  const indexed = await readCodexDatabase(path.join(root, STATE_DB), (db) =>
    string(db.prepare("SELECT rollout_path FROM threads WHERE id=?").get(id)?.rollout_path));
  const found = indexed ? await sourceRollout(root, indexed) ??
    await sourceRollout(root, `${indexed}.zst`) : undefined;
  const alternate = found ? undefined : (await listRollouts(root)).files.find(({ filePath }) => archiveFileId(filePath) === id);
  const file = found ?? (alternate ? await sourceRollout(root, alternate.filePath) : undefined);
  const windows = new Map<string, CodexWindow>();
  if (!file) return windows;
  const { turns } = await readRollout(file, { createdAt: EPOCH }, true, undefined, true);
  for (const [turnId, { usage }] of turns) {
    if (usage?.contextWindowTokens) {
      windows.set(turnId, { tokens: usage.contextWindowTokens, totalTokens: usage.totalTokens });
    }
  }
  return windows;
}

async function stateSummaries(root: string) {
  const rows = await readCodexDatabase(path.join(root, STATE_DB), (db) => {
    const thread = columns(db, "threads");
    const project = columns(db, "projects");
    if (!thread.has("id")) return [];
    const fields = [
      "rollout_path", "cwd", "title", "name", "preview", "first_user_message",
      "model", "model_provider", "reasoning_effort", "archived",
      "created_at_ms", "updated_at_ms", "created_at", "updated_at", "thread_source", "source",
    ];
    const selects = fields.map((name) => thread.has(name) ? `t.${name}` : `NULL AS ${name}`);
    const projects = thread.has("project_id") && project.has("id") && project.has("name");
    const roots = projects && db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_roots'",
    ).get();
    const primaryRoot = roots
      ? "(SELECT r.path FROM project_roots r WHERE r.project_id = p.id ORDER BY r.position LIMIT 1)"
      : "NULL";
    return db.prepare(`
      SELECT t.id, ${selects.join(", ")}, ${projects ? "p.name" : "NULL"} AS project_label,
        ${primaryRoot} AS project_root
      FROM threads t
      ${projects ? "LEFT JOIN projects p ON t.project_id = p.id" : ""}
    `).all();
  });
  const excludedIds = new Set<string>();
  const indexedFiles = new Set<string>();
  const sessions: ExternalSessionSummary[] = [];
  for (const row of rows ?? []) {
    const externalId = string(row.id);
    if (!externalId) continue;
    const filePath = string(row.rollout_path) ?? "";
    if (filePath) indexedFiles.add(rolloutPathKey(root, filePath));
    if (isCodexSubagent(row.thread_source, row.source)) {
      excludedIds.add(externalId);
      continue;
    }
    const createdAt = iso(row.created_at_ms) ?? iso(toMillis(row.created_at)) ?? EPOCH;
    sessions.push({
      source: "codex",
      externalId,
      title: [row.name, row.title, row.preview, row.first_user_message]
        .map((value) => codexTitle(value, externalId)).find(Boolean) ?? "",
      projectPath: string(row.project_root) ?? string(row.cwd) ?? null,
      projectLabel: string(row.project_label),
      model: string(row.model) ?? null,
      createdAt,
      updatedAt: iso(row.updated_at_ms) ?? iso(toMillis(row.updated_at)) ?? createdAt,
      messageCount: null,
      filePath,
      archived: row.archived === 1,
      codexSource: {
        root,
        providerId: string(row.model_provider),
        reasoningEffort: string(row.reasoning_effort),
      },
    });
  }
  return { sessions, indexedFiles, excludedIds };
}

async function recoverChatTitles(root: string, sessions: ExternalSessionSummary[]) {
  const missing = new Map(sessions.filter(({ title }) => !title).map((session) => [session.externalId, session]));
  if (!missing.size) return;
  try {
    for await (const { row } of rolloutRecords(path.join(root, "session_index.jsonl"))) {
      const session = typeof row.id === "string" ? missing.get(row.id) : undefined;
      const title = session && codexTitle(row.thread_name, session.externalId);
      if (session && title) session.title = title;
    }
  } catch {
    // Older profiles may not have a name index.
  }
  await readCodexDatabase(path.join(root, HISTORY_DB), (db) => {
    const read = db.prepare(`
      SELECT item_json FROM thread_items
      WHERE thread_id = ? AND item_type IN ('userMessage', 'user_message', 'message')
      ORDER BY rollout_ordinal LIMIT 24
    `);
    for (const session of missing.values()) {
      if (session.title) continue;
      for (const { item_json } of read.iterate(session.externalId)) {
        const item = jsonObject(item_json);
        const prompt = item && userText(item);
        if (prompt && !legacySyntheticText(prompt)) {
          session.title = truncateTitle(prompt);
          break;
        }
      }
    }
  });
  for (const session of missing.values()) {
    if (!session.title) {
      const file = await sourceRollout(root, session.filePath);
      if (file) {
        const fallback = await scanRollout(root, file, Boolean(session.archived), true).catch(() => undefined);
        session.title = codexTitle(fallback?.title, session.externalId) ?? "";
      }
    }
    session.title ||= "Untitled Codex chat";
  }
}

export async function scanCodexHistory(root = codexHistoryRoot()): Promise<{
  sessions: ExternalSessionSummary[];
  truncated: boolean;
}> {
  root = path.resolve(root);
  const [indexed, rollouts] = await Promise.all([stateSummaries(root), listRollouts(root)]);
  const byId = new Map(indexed.sessions.map((session) => [session.externalId, session]));
  const archiveByPath = new Map(rollouts.files.map(({ filePath, archived }) =>
    [rolloutPathKey(root, filePath), archived]));
  let truncated = rollouts.truncated;

  for (const { filePath, archived } of rollouts.files) {
    const fileId = archiveFileId(filePath);
    if (fileId && indexed.excludedIds.has(fileId)) continue;
    const existing = fileId ? byId.get(fileId) : undefined;
    if (existing) {
      // The DB may still point to the former path after an archive move or profile copy.
      const currentArchive = archiveByPath.get(rolloutPathKey(root, existing.filePath));
      if (currentArchive === undefined || (existing.archived === archived && currentArchive !== archived)) {
        existing.filePath = filePath;
      }
      continue;
    }
    if (indexed.indexedFiles.has(rolloutPathKey(root, filePath))) continue;
    try {
      const session = await scanRollout(root, filePath, archived);
      if (session && !byId.has(session.externalId) && !indexed.excludedIds.has(session.externalId)) {
        byId.set(session.externalId, session);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") truncated = true;
    }
  }
  await applyCodexDesktopProjects(root, byId);
  const sessions = Array.from(byId.values());
  for (const session of sessions) {
    if (archiveByPath.get(rolloutPathKey(root, session.filePath)) === true) session.archived = true;
    if (session.projectPath) session.projectPath = stripWinLongPrefix(session.projectPath);
  }
  await recoverChatTitles(root, sessions);
  return {
    sessions: sessions.sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt) || a.externalId.localeCompare(b.externalId)),
    truncated,
  };
}

async function indexedMessages(root: string, summary: ExternalSessionSummary) {
  return readCodexDatabase(path.join(root, HISTORY_DB), (db) => {
    const item = columns(db, "thread_items");
    const turn = columns(db, "thread_turns");
    const optional = ["created_at_ms", "started_at_ms", "completed_at_ms", "item_type"];
    const joinTurns = turn.has("thread_id") && turn.has("turn_id");
    const selectTurn = (name: string) => joinTurns && turn.has(name) ? `t.${name}` : "NULL";
    const statement = db.prepare(`
      SELECT i.turn_id, i.item_id, i.item_json, i.rollout_ordinal,
        ${optional.map((name) => item.has(name) ? `i.${name}` : `NULL AS ${name}`).join(", ")},
        ${selectTurn("started_at")} AS turn_started_at
      FROM thread_items i
      ${joinTurns ? "LEFT JOIN thread_turns t ON i.thread_id = t.thread_id AND i.turn_id = t.turn_id" : ""}
      WHERE i.thread_id = ?
      ORDER BY i.rollout_ordinal
    `);
    const messages: ImportedUiMessage[] = [];
    const ids = new Set<string>();
    let rows = 0;
    for (const row of statement.iterate(summary.externalId)) {
      const parsed = jsonObject(row.item_json);
      if (!parsed) continue;
      rows++;
      const sourceItemId = string(row.item_id ?? parsed.id);
      const itemId = sourceItemId ?? `codex-row-${row.rollout_ordinal}`;
      const id = ids.has(itemId) ? `${itemId}-${row.rollout_ordinal}` : itemId;
      const message = convertCodexItem(
        { ...parsed, type: parsed.type ?? row.item_type },
        {
          id,
          sourceItemId,
          turnId: string(row.turn_id),
          createdAt: itemTime(row.created_at_ms ?? row.started_at_ms ?? toMillis(row.turn_started_at), summary.createdAt),
        },
        false,
      );
      if (message) {
        ids.add(id);
        if (message.role === "tool") {
          message.toolCompletedAt = iso(row.completed_at_ms);
          const startedAt = number(row.started_at_ms);
          const completedAt = number(row.completed_at_ms);
          if (message.toolDurationMs === undefined && startedAt !== undefined && completedAt !== undefined) {
            message.toolDurationMs = Math.max(0, completedAt - startedAt);
          }
        }
        messages.push(message);
      }
    }
    const hasProjection = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_history_projection_state'",
    ).get();
    const projection = hasProjection ? db.prepare(`
      SELECT next_rollout_ordinal FROM thread_history_projection_state WHERE thread_id = ?
    `).get(summary.externalId) : undefined;
    return { messages, rows, projectionEnd: number(projection?.next_rollout_ordinal) };
  });
}

function addNamedImageFallbacks(
  messages: ImportedUiMessage[],
  namedImages: ReadonlyMap<string, ReadonlyMap<string, string | null> | null>,
) {
  const indexedPrompts = new Map<string, ImportedUiMessage | null>();
  for (const message of messages) {
    if (message.role !== "user" || !message.turnId) continue;
    const key = codexUserPromptKey(message.turnId, message.content);
    if (namedImages.has(key)) indexedPrompts.set(key, indexedPrompts.has(key) ? null : message);
  }
  for (const [key, images] of namedImages) {
    const message = indexedPrompts.get(key);
    if (!images || !message?.sourceImages) continue;
    message.sourceImages = message.sourceImages.map((source) => {
      if (!("path" in source)) return source;
      const fallbackDataUrl = images.get(source.path);
      return fallbackDataUrl ? { ...source, fallbackDataUrl } : source;
    });
  }
}

export async function convertCodexHistory(summary: ExternalSessionSummary): Promise<ImportedSession> {
  const root = summary.codexSource?.root ?? codexHistoryRoot();
  const [indexed, filePath] = await Promise.all([
    indexedMessages(root, summary),
    sourceRollout(root, summary.filePath),
  ]);
  const hasIndex = Boolean(indexed?.rows);
  let rollout: Awaited<ReturnType<typeof readRollout>> | undefined;
  if (filePath) {
    try {
      rollout = await readRollout(filePath, summary, hasIndex, indexed?.projectionEnd);
    } catch {
      if (!hasIndex) throw new Error("Cannot read the Codex transcript");
    }
  }
  if (!hasIndex && !rollout) throw new Error("The Codex transcript is unavailable");

  const messages = indexed?.messages ?? [];
  // Only reconcile raw image bytes to a unique indexed prompt in the same turn.
  if (rollout?.namedUserImages.size) addNamedImageFallbacks(messages, rollout.namedUserImages);
  const ids = new Set(messages.map((message) => message.id));
  for (const message of rollout?.messages ?? []) {
    if (!ids.has(message.id)) {
      ids.add(message.id);
      messages.push(message);
    }
  }
  for (const message of messages) {
    const raw = rollout?.userImages.get(message.id);
    if (!raw?.sourceImages) continue;
    const images = message.sourceImages ? [...message.sourceImages] : [];
    for (const image of raw.sourceImages) {
      const hasImage = images.some((candidate) => "path" in image
        ? "path" in candidate && candidate.path === image.path
        : ("dataUrl" in candidate ? candidate.dataUrl : candidate.fallbackDataUrl) === image.dataUrl);
      if (!hasImage) images.push(image);
    }
    message.sourceImages = images;
  }
  return {
    session: {
      id: importedSessionId("codex", summary.externalId),
      title: summary.title,
      projectPath: summary.projectPath,
      modelId: null,
      providerId: null,
      mode: "agent",
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    },
    messages: enrichCodexMessages(messages, rollout?.turns ?? new Map(), {
      modelId: summary.model ?? undefined,
      providerId: summary.codexSource?.providerId,
      reasoningEffort: summary.codexSource?.reasoningEffort,
    }),
  };
}
