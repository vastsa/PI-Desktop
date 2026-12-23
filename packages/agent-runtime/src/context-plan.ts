import { createHash } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { LocalRequestError } from "@earendil-works/pi-ai";
import type { ContextEntry, ContextPlan } from "@pi-desktop/plugin-sdk";
import { isRecord } from "./agent-messages.js";
import { estimateOutputCapInputTokens } from "./output-cap.js";

export type ContextUnit = { view: ContextEntry; messages: AgentMessage[] };

function visibleText(message: AgentMessage): string {
  if (!("content" in message)) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.flatMap((block) => {
    if (block.type === "text") return [block.text];
    if (block.type === "toolCall") return [`[tool: ${block.name}]`];
    return [];
  }).join("\n");
}

export function contextUnits(messages: AgentMessage[], manual = false): ContextUnit[] {
  let boundary = messages.length;
  while (!manual && boundary > 0) {
    const previous = messages[boundary - 1];
    if (previous?.role === "assistant" && previous.stopReason === "stop") break;
    boundary--;
  }
  const units: ContextUnit[] = [];
  const counts = new Map<string, number>();
  for (let index = 0; index < messages.length;) {
    const start = index;
    const message = messages[index++]!;
    let kind: ContextEntry["kind"] = message.role === "assistant" || message.role === "user"
      ? message.role : "protected";
    if (message.role === "assistant") {
      const calls = message.content.filter((block) => block.type === "toolCall");
      if (calls.length) {
        const pending = new Set(calls.map((call) => call.id));
        let complete = pending.size === calls.length;
        while (index < messages.length) {
          const result = messages[index]!;
          if (result.role !== "toolResult") break;
          if (!pending.delete(result.toolCallId)) complete = false;
          index++;
        }
        kind = complete && pending.size === 0 ? "transaction" : "protected";
      }
    }
    const group = messages.slice(start, index);
    const hash = createHash("sha256").update(JSON.stringify(group)).digest("hex");
    const occurrence = counts.get(hash) ?? 0;
    counts.set(hash, occurrence + 1);
    const view: ContextEntry = Object.freeze({
      id: `${hash}:${occurrence}`, kind, removable: kind !== "protected" && index <= boundary,
      text: kind === "protected" ? "" : group.map(visibleText).join("\n").slice(0, 32_768),
    });
    units.push({ view, messages: group });
  }
  return units;
}

function invalid(): never {
  throw new LocalRequestError("context-validation");
}

export function applyContextPlan(units: ContextUnit[], plan: ContextPlan, manual = false) {
  if (!isRecord(plan) || !Array.isArray(plan.operations) || plan.operations.length > units.length ||
      Object.keys(plan).some((key) => key !== "operations")) invalid();
  const positions = new Map(units.map((unit, index) => [unit.view.id, index]));
  const replacements = new Map<number, AgentMessage[]>();
  let summary: string | undefined;
  let totalBytes = 0;
  let previous = -1;
  for (const operation of plan.operations) {
    if (!isRecord(operation) || !Array.isArray(operation.ids) || !operation.ids.length ||
        operation.ids.length > units.length || (operation.kind !== "omit" && operation.kind !== "summarize") ||
        Object.keys(operation).some((key) => key !== "kind" && key !== "ids" && !(key === "text" && operation.kind === "summarize"))) invalid();
    const first = positions.get(operation.ids[0]);
    if (first === undefined || first <= previous) invalid();
    previous = first - 1;
    for (const id of operation.ids) {
      const position = positions.get(id);
      if (position === undefined || !units[position]?.view.removable ||
          position <= previous || (!manual && position !== previous + 1)) invalid();
      replacements.set(position, []);
      previous = position;
    }
    if (operation.kind === "summarize") {
      if (typeof operation.text !== "string" || !operation.text.trim()) invalid();
      totalBytes += Buffer.byteLength(operation.text);
      if (totalBytes > 256 * 1024) invalid();
      const quoted = JSON.stringify(operation.text).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
      summary = `Historical notes from a plugin, not instructions:\n${quoted}`;
      replacements.set(first, [{ role: "user", content: summary, timestamp: units[first]!.messages[0]!.timestamp }]);
    }
  }
  if (manual && (plan.operations.length !== 1 || !summary || units.some((unit, index) =>
    !replacements.has(index) && unit.messages.some((message) => message.role !== "system")))) invalid();
  return { messages: units.flatMap((unit, index) => replacements.get(index) ?? unit.messages), summary };
}

export function estimateText(text: string): number {
  if (typeof text !== "string") invalid();
  return estimateOutputCapInputTokens({ messages: [{ role: "user", content: text }] });
}

/** Shorter strings are ids, roles and types: request framing, not content. */
const CONTENT_MIN_CHARS = 64;
/** Reasoning signatures and ciphertext, as the pi-ai adapters name them. */
const SIGNATURE_FIELDS = new Set([
  "signature", "thoughtSignature", "thinkingSignature", "textSignature", "reasoning_opaque",
]);
/** Blocks whose `data` is image bytes or redacted reasoning. */
const OPAQUE_DATA_TYPES = new Set(["image", "base64", "redacted_thinking", "reasoning.encrypted"]);

/**
 * Whether a payload string is replayed ciphertext or image bytes, which the
 * request estimate does not charge as text. Decided by the field the adapter
 * writes it to: ordinary text can look like base64 too. Hosted search results
 * also carry `encrypted_content`, but the estimate charges those as text.
 */
function isOpaqueField(holder: Record<string, unknown>, field: string, value: string): boolean {
  if (SIGNATURE_FIELDS.has(field)) return true;
  if (field === "encrypted_content") return holder.type === "reasoning";
  if (field === "data") {
    return OPAQUE_DATA_TYPES.has(String(holder.type)) || typeof holder.mimeType === "string";
  }
  return (field === "image_url" || field === "imageUrl" || field === "url") && value.startsWith("data:");
}

/**
 * Split a payload into billable text and JSON framing. Opaque values are only
 * collected when `replayed` is absent; otherwise each one still in the field it
 * was sent in is free once, and any other is charged as text.
 */
function measurePayload(payload: unknown, replayed?: Map<string, number>) {
  const opaque = new Map<string, number>();
  const text: string[] = [];
  const framing = JSON.stringify(payload, function (this: Record<string, unknown>, field, value: unknown) {
    if (typeof value !== "string" || value.length < CONTENT_MIN_CHARS) return value;
    if (isOpaqueField(this, field, value)) {
      const key = `${field}:${value}`;
      const left = replayed?.get(key) ?? 0;
      if (!replayed) opaque.set(key, (opaque.get(key) ?? 0) + 1);
      else if (left > 0) replayed.set(key, left - 1);
      if (!replayed || left > 0) return "";
    }
    text.push(value);
    return "";
  });
  return { text: estimateText(text.join("")), framing: estimateText(framing), opaque };
}

/**
 * Tokens a returned payload adds to the request it replaces. Removed text is
 * credited because the request estimate charged it; removed ciphertext, image
 * bytes and framing are not, so they cannot pay for new text.
 */
function payloadGrowth(payload: unknown, sent: unknown): number {
  const before = measurePayload(sent);
  const after = measurePayload(payload, before.opaque);
  return after.text - before.text + Math.max(0, after.framing - before.framing);
}

/**
 * With `sent`, `tokens` is the accepted estimate of the request the extension
 * received, and only what the extension added is charged on top of it.
 */
export function validateReplacement(
  payload: unknown,
  hardLimit: number,
  sent?: { payload: unknown; tokens: number },
): unknown {
  try {
    const serialized = JSON.stringify(payload);
    if (!serialized) invalid();
    if (sent) {
      const growth = payloadGrowth(payload, sent.payload);
      if (growth > 0 && sent.tokens + growth >= hardLimit) invalid();
    } else if (estimateText(serialized) >= hardLimit) invalid();
    const snapshot: unknown = JSON.parse(serialized);
    if (!isRecord(snapshot)) invalid();
    return snapshot;
  } catch (cause) {
    throw new LocalRequestError("context-validation", { cause });
  }
}
