import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { LAN_ATTACHMENT_LIMITS } from "@pi-desktop/shared";
import { LanError, type LanUpload } from "./ports";

export const MAX_MULTIPART_BYTES = LAN_ATTACHMENT_LIMITS.totalBytes + 512 * 1024;
const FIELD_NAMES = new Set(["text", "queue", "files"]);
export const UPLOAD_MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isLanMultipartContentType(contentType: string): boolean {
  return /^multipart\/form-data(?:\s*;|$)/i.test(contentType);
}

export async function readRequestBytes(request: IncomingMessage, maxBytes: number) {
  if (Number(request.headers["content-length"]) > maxBytes) throw new LanError(413, "PAYLOAD_TOO_LARGE");
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the response writable when a chunked body crosses the bound.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > maxBytes) throw new LanError(413, "PAYLOAD_TOO_LARGE");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}

export async function readLanAttachmentPrompt(request: IncomingMessage, contentType: string) {
  const bytes = await readRequestBytes(request, MAX_MULTIPART_BYTES);
  let form: FormData;
  try {
    form = await new Response(bytes, { headers: { "Content-Type": contentType } }).formData();
  } catch {
    throw new LanError(400, "INVALID_ARGUMENT");
  }
  form.forEach((_value, key) => {
    if (!FIELD_NAMES.has(key)) throw new LanError(400, "INVALID_ARGUMENT");
  });
  const text = form.get("text");
  const queue = form.get("queue");
  if (typeof text !== "string" || form.getAll("text").length !== 1 ||
    (queue !== "0" && queue !== "1") || form.getAll("queue").length !== 1) {
    throw new LanError(400, "INVALID_ARGUMENT");
  }
  const entries = form.getAll("files");
  if (entries.length === 0) throw new LanError(400, "INVALID_ARGUMENT");
  if (entries.length > LAN_ATTACHMENT_LIMITS.count) throw new LanError(413, "ATTACHMENT_LIMIT");
  let total = 0;
  const files: LanUpload[] = [];
  const hashes: Array<[string, string]> = [];
  for (const entry of entries) {
    if (typeof entry === "string") throw new LanError(400, "INVALID_ARGUMENT");
    const name = entry.name.trim();
    if (!name || name === "." || name === ".." || Buffer.byteLength(name) > 255 || /[\\/:\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name)) {
      throw new LanError(400, "ATTACHMENT_NAME");
    }
    total += entry.size;
    if (entry.size > LAN_ATTACHMENT_LIMITS.fileBytes || total > LAN_ATTACHMENT_LIMITS.totalBytes) {
      throw new LanError(413, "ATTACHMENT_LIMIT");
    }
    const data = new Uint8Array(await entry.arrayBuffer());
    files.push({ name, data });
    hashes.push([name, createHash("sha256").update(data).digest("hex")]);
  }
  const body = { text: text.trim(), queue: queue === "1" };
  return { body, files, fingerprint: createHash("sha256").update(JSON.stringify([body, hashes])).digest("hex") };
}
