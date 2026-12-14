import { stat } from "node:fs/promises";
import path from "node:path";
import {
  type CodexItemMessage,
  type CodexTurnContext,
  convertCodexItem,
  itemTime,
  legacySyntheticText,
  readTurnContext,
  readTurnUsage,
  toolMessage,
  userText,
} from "./codex-items";
import { archiveFileId, type CodexObject, isCodexSubagent, iso, object, rolloutRecords, string } from "./codex-source";
import type { ExternalSessionSummary, ImportedUiMessage } from "./types";
import { truncateTitle } from "./types";

const FULL_SCAN_BYTES = 5 * 1024 * 1024;
const BARE_ITEMS = new Set([
  "message", "reasoning", "function_call", "function_call_output",
  "custom_tool_call", "custom_tool_call_output", "web_search_call",
]);

export async function scanRollout(
  root: string,
  filePath: string,
  archived: boolean,
  titleOnly = false,
): Promise<ExternalSessionSummary | undefined> {
  let title: string | undefined;
  let externalId: string | undefined;
  let projectPath: string | undefined;
  let providerId: string | undefined;
  let createdAt: string | undefined;
  let updatedAt: string | undefined;
  let count = 0;
  let context: CodexTurnContext = {};
  const stats = await stat(filePath);
  const fileTime = stats.mtime.toISOString();
  let sampled = false;

  for await (const { row } of rolloutRecords(filePath)) {
    const payload = object(row.payload);
    updatedAt = iso(row.timestamp, updatedAt);
    const meta = row.type === "session_meta" ? payload : !row.type && row.id ? row : undefined;
    if (meta) {
      if (isCodexSubagent(meta.thread_source, meta.source)) return undefined;
      externalId ??= string(meta.id ?? meta.session_id);
      projectPath ??= string(meta.cwd);
      providerId ??= string(meta.model_provider);
      createdAt ??= iso(meta.timestamp ?? row.timestamp);
      continue;
    }
    if (row.type === "turn_context" && payload) {
      context = readTurnContext(payload);
      projectPath ??= string(payload.cwd);
      continue;
    }
    const item = responseItem(row);
    if (!item) continue;
    count++;
    const text = userText(item);
    if (text && !legacySyntheticText(text)) title ??= truncateTitle(text);
    if ((titleOnly || stats.size > FULL_SCAN_BYTES) && title && externalId) {
      sampled = true;
      break;
    }
  }
  externalId ??= archiveFileId(filePath) ?? path.basename(filePath).replace(/\.jsonl(?:\.zst)?$/i, "");
  if (!title && count === 0) return undefined;
  return {
    source: "codex",
    externalId,
    title: title ?? "",
    projectPath: projectPath ?? null,
    model: context.modelId ?? null,
    createdAt: createdAt ?? fileTime,
    updatedAt: sampled ? fileTime : updatedAt ?? createdAt ?? fileTime,
    messageCount: sampled ? null : count,
    archived,
    filePath,
    codexSource: { root, providerId, reasoningEffort: context.reasoningEffort },
  };
}

function responseItem(row: CodexObject): CodexObject | undefined {
  if (row.type === "response_item") return object(row.payload);
  if (row.type === "event_msg") {
    const event = object(row.payload);
    if (event?.type === "item_completed") return object(event.item);
    if (event?.type === "user_message" || event?.type === "agent_message") return event;
    return undefined;
  }
  return typeof row.type === "string" && BARE_ITEMS.has(row.type) ? row : undefined;
}

function decodeArgs(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

interface LegacyCall {
  name: string;
  args: unknown;
  rowIndex: number;
  base: CodexItemMessage;
}

export function codexUserPromptKey(turnId: string, text: string): string {
  return JSON.stringify([turnId, text]);
}

function namedImageFallbacks(item: CodexObject, base: CodexItemMessage) {
  if (!base.turnId || item.type !== "message" || item.role !== "user" || !Array.isArray(item.content)) return;
  const [prompt, ...parts] = item.content.map(object);
  const text = prompt?.type === "input_text" ? string(prompt.text) : undefined;
  if (!text || parts.length < 3) return;

  const images = new Map<string, string | null>();
  for (let index = 1; index < parts.length - 1; index++) {
    const opening = parts[index - 1];
    const closing = parts[index + 1];
    if (opening?.type !== "input_text" || closing?.type !== "input_text" ||
      string(closing.text)?.trim() !== "</image>" || parts[index]?.type !== "input_image") continue;
    const imagePath = /^<image name=\[[^\]\r\n]+\] path="([^"\r\n]+)">$/.exec(string(opening.text)?.trim() ?? "")?.[1];
    if (!imagePath) continue;
    const image = convertCodexItem({ ...item, content: [parts[index]] }, base, false)?.sourceImages?.[0];
    if (image && "dataUrl" in image) images.set(imagePath, images.has(imagePath) ? null : image.dataUrl);
  }
  if (images.size) return { key: codexUserPromptKey(base.turnId, text), images };
}

/** When the SQLite transcript is available, read only rollout metadata and
 * image-bearing input events absent from that projection. */
export async function readRollout(
  filePath: string,
  summary: Pick<ExternalSessionSummary, "createdAt">,
  indexed: boolean,
  firstUnindexedOrdinal?: number,
  metadataOnly = false,
) {
  const messages: Array<{ index: number; message: ImportedUiMessage }> = [];
  const turns = new Map<string, CodexTurnContext>();
  const userImages = new Map<string, ImportedUiMessage>();
  const namedUserImages = new Map<string, ReadonlyMap<string, string | null> | null>();
  const seen = new Set<string>();
  const calls = new Map<string, LegacyCall>();
  let currentTurn: string | undefined;
  const projectionEnd = indexed ? firstUnindexedOrdinal ?? Number.POSITIVE_INFINITY : 0;
  const accept = indexed || metadataOnly ? (line: string, ordinal: number) =>
    line.includes('"turn_context"') || line.includes('"task_started"') ||
    line.includes('"turn_started"') || line.includes('"token_count"') ||
    (!metadataOnly && (ordinal >= projectionEnd || line.includes('"userMessage"') ||
      (line.includes('"role"') && line.includes('"user"')))) : undefined;

  for await (const { row, ordinal: index } of rolloutRecords(filePath, accept)) {
    const payload = object(row.payload);
    const event = row.type === "event_msg" ? payload : undefined;
    if (event?.type === "task_started" || event?.type === "turn_started") {
      currentTurn = string(event.turn_id) ?? currentTurn;
    }
    if (row.type === "turn_context" && payload) {
      currentTurn = string(payload.turn_id) ?? currentTurn;
      if (currentTurn) turns.set(currentTurn, { ...turns.get(currentTurn), ...readTurnContext(payload) });
      continue;
    }
    if (event?.type === "token_count" && currentTurn) {
      const usage = readTurnUsage(event);
      if (usage) turns.set(currentTurn, { ...turns.get(currentTurn), usage });
      continue;
    }
    if (metadataOnly) continue;

    const item = responseItem(row);
    if (!item) continue;
    // Older rollout producers could write a bare string for an item's type.
    // Do not infer roles or execute any of the archived events.
    const itemId = string(item.id ?? event?.item_id);
    const base = {
      id: itemId ?? `codex-row-${index}`,
      sourceItemId: itemId,
      turnId: string(event?.turn_id ?? item.turn_id) ?? currentTurn,
      createdAt: itemTime(row.timestamp, summary.createdAt),
    };
    if (index < projectionEnd) {
      if (row.type === "response_item") {
        const named = namedImageFallbacks(item, base);
        if (named) namedUserImages.set(named.key, namedUserImages.has(named.key) ? null : named.images);
      }
      if (itemId && (item.type === "userMessage" || item.role === "user")) {
        const message = convertCodexItem(item, base, true);
        if (message?.sourceImages) userImages.set(itemId, message);
      }
      continue;
    }

    const callId = string(item.call_id);
    if (callId && (item.type === "function_call" || item.type === "custom_tool_call")) {
      const name = [string(item.namespace), string(item.name)].filter(Boolean).join(".");
      calls.set(callId, { name: name || "tool", args: decodeArgs(item.arguments ?? item.input), rowIndex: index, base });
      continue;
    }
    if (callId && (item.type === "function_call_output" || item.type === "custom_tool_call_output")) {
      const call = calls.get(callId);
      calls.delete(callId);
      const name = call?.name ?? string(item.name) ?? "tool";
      const result = object(item.output)?.content ?? item.output;
      const message = toolMessage(base, name, call?.args, result, item.status, callId);
      if (call) message.toolCompletedAt = base.createdAt;
      messages.push({ index, message });
      continue;
    }

    const message = convertCodexItem(item, base, true);
    if (!message) continue;
    const key = itemId ?? (event ? `${base.turnId}:${message.role}:${message.content}` : base.id);
    if (seen.has(key)) continue;
    seen.add(key);
    messages.push({ index, message });
  }
  for (const [callId, call] of calls) {
    messages.push({ index: call.rowIndex, message: toolMessage(call.base, call.name, call.args, undefined, "interrupted", callId) });
  }
  return {
    messages: messages.sort((a, b) => a.index - b.index).map(({ message }) => message),
    turns,
    userImages,
    namedUserImages,
  };
}
