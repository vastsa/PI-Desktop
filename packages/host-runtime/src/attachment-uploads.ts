import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, sep } from "node:path";

import { RacpError } from "@pi-desktop/agent-host";
import { isSvgAttachment, probeImageDimensions, type AgentPromptAttachment, type RacpAttachment } from "@pi-desktop/shared";
import { resolveRealPathWithinRoot } from "./workspace-files.js";

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PASSIVE_EXTENSIONS = new Set([".txt", ".md", ".csv", ".tsv", ".json", ".log", ".pdf"]);
/** Files the Host itself reads, by content; the name is only a label. */
const HOST_EXTENSIONS = new Set([".md", ".markdown", ".piplug", ".zip"]);
const BLOB_REF = /^attachments\/[0-9a-f]{64}$/;
/** Session-scoped scratch files (e.g. generated images) streamed in chunks like attachments. */
const SCRATCH_BLOB_REF = /^scratch\/([A-Za-z0-9_-]{1,128})\/([^\0\\]+)$/;
const MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf",
  ".txt": "text/plain", ".log": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".tsv": "text/tab-separated-values",
  ".json": "application/json",
};
/** Enough of a file to read any supported image header. */
const PROBE_BYTES = 256 * 1024;

export type UploadLimits = { maxBytes: number; maxPending: number; lifetimeMs: number };
export type AttachmentUploadsOptions = { dataDir: string; limits?: Partial<UploadLimits>; now?: () => number };

type Upload = {
  owner: string;
  /** Absent for a file the Host itself takes in, such as a plugin package. */
  sessionId?: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  path: string;
  received: number;
  status: "pending" | "ready";
  expiresAt: number;
  kind: "image" | "file";
  /** Serializes writes: chunks of one upload never interleave. */
  tail: Promise<unknown>;
};

/** The client's label, safe as part of a file name. The bytes decide the extension. */
function storedAttachmentName(name: string, extension: string): string {
  const original = basename(name, extname(name));
  return `${[...original].slice(0, 48).join("").replace(/[^\p{L}\p{N}_-]+/gu, "_") || "file"}${extension}`;
}

/** A client-supplied MIME type cannot turn arbitrary bytes into model image input. */
function classifyUpload(name: string, head: Uint8Array): { extension: string; kind: "image" | "file" } {
  if (!isSvgAttachment(undefined, name) && probeImageDimensions(head)) {
    const first = head[0];
    return { extension: first === 0x89 ? ".png" : first === 0xff ? ".jpg" : first === 0x47 ? ".gif" : ".webp", kind: "image" };
  }
  const original = extname(name).toLowerCase();
  return { extension: PASSIVE_EXTENSIONS.has(original) ? original : ".bin", kind: "file" };
}

async function safeDirectory(parent: string, name: string): Promise<string> {
  const path = join(parent, name);
  await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  // Reject a symlink or junction even when it targets a directory.
  if (!(await lstat(path)).isDirectory()) throw new RacpError("CONFLICT", "the session storage is unavailable");
  return path;
}

/** `scratch/<sessionId>` under the data root, created without following links. */
async function sessionScratchDirectory(dataDir: string, sessionId: string): Promise<string> {
  if (!SAFE_SESSION_ID.test(sessionId)) throw new RacpError("INVALID_ARGUMENT", "invalid session id");
  return safeDirectory(await safeDirectory(await realpath(dataDir), "scratch"), sessionId);
}

const hostUploads = (dataDir: string) => join(dataDir, "uploads");

/** The real path of a finished upload for the Host itself, or an error for any other file. */
export async function requireHostUpload(dataDir: string, path: string): Promise<string> {
  const [root, file] = await Promise.all([realpath(hostUploads(dataDir)), realpath(path)]).catch(() => []);
  if (!root || !file?.startsWith(root + sep) || !(await stat(file)).isFile()) throw new RacpError("NOT_FOUND", "the upload does not exist");
  return file;
}

/**
 * Chunked uploads for remote turns (spec §10). Bytes go to generated paths in
 * the session's private scratch directory; a client never names a path. An
 * upload that no turn used is removed when it expires. Without a session the
 * file is for the Host itself: it waits in `uploads/` and is removed once used.
 */
export class AttachmentUploads {
  private readonly uploads = new Map<string, Upload>();
  private readonly limits: UploadLimits;
  private readonly now: () => number;
  /** Files an earlier run left behind belong to no upload. */
  private cleared: Promise<void> | null = null;

  constructor(private readonly options: AttachmentUploadsOptions) {
    this.limits = { maxBytes: 50 * 1024 * 1024, maxPending: 4, lifetimeMs: 60 * 60 * 1000, ...options.limits };
    this.now = options.now ?? (() => Date.now());
  }

  async create(
    input: { sessionId?: string; name: string; mimeType: string; sizeBytes: number; sha256: string }, owner: string,
  ): Promise<RacpAttachment> {
    await this.expire();
    if (input.sizeBytes > this.limits.maxBytes) throw new RacpError("PAYLOAD_TOO_LARGE", "the attachment exceeds maxAttachmentBytes");
    const pending = [...this.uploads.values()].filter((upload) => upload.owner === owner && upload.status === "pending");
    if (pending.length >= this.limits.maxPending) throw new RacpError("RATE_LIMITED", "too many uploads in progress");
    const id = `att_${randomUUID()}`;
    const upload: Upload = {
      ...input, sha256: input.sha256.toLowerCase(), owner, path: "", received: 0, status: "pending", kind: "file",
      expiresAt: this.now() + this.limits.lifetimeMs, tail: Promise.resolve(),
    };
    // Reserve before any await, so parallel calls cannot pass the limit.
    this.uploads.set(id, upload);
    try {
      // A Host file gets a directory of its own, so it can keep its name.
      const directory = input.sessionId === undefined
        ? await safeDirectory(await this.hostDirectory(), id)
        : await safeDirectory(await sessionScratchDirectory(this.options.dataDir, input.sessionId), "uploads");
      upload.path = join(directory, id);
      await writeFile(upload.path, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      this.uploads.delete(id);
      throw error;
    }
    return this.describe(id, upload);
  }

  /** Accept the next chunk. Repeating the last accepted range is a no-op. */
  append(id: string, offset: number, bytes: Uint8Array, owner: string): Promise<{ receivedBytes: number }> {
    const upload = this.require(id, owner);
    return this.serialize(upload, async () => {
      if (upload.status !== "pending") throw new RacpError("CONFLICT", "the attachment is already complete");
      if (offset + bytes.byteLength > upload.sizeBytes) throw new RacpError("PAYLOAD_TOO_LARGE", "the chunk exceeds the declared size");
      const file = await open(upload.path, "r+");
      try {
        if (offset + bytes.byteLength <= upload.received) {
          const stored = Buffer.alloc(bytes.byteLength);
          await file.read(stored, 0, stored.byteLength, offset);
          if (stored.equals(bytes)) return { receivedBytes: upload.received };
        }
        if (offset !== upload.received) {
          throw new RacpError("CONFLICT", "the chunk is out of order", { details: { receivedBytes: upload.received } });
        }
        await file.write(bytes, 0, bytes.byteLength, offset);
        upload.received += bytes.byteLength;
      } finally {
        await file.close();
      }
      return { receivedBytes: upload.received };
    });
  }

  complete(id: string, owner: string): Promise<RacpAttachment> {
    const upload = this.require(id, owner);
    return this.serialize(upload, async () => {
      if (upload.status === "ready") return this.describe(id, upload);
      if (upload.received !== upload.sizeBytes) {
        throw new RacpError("CONFLICT", "the upload is incomplete", { details: { receivedBytes: upload.received } });
      }
      const hash = createHash("sha256");
      const head: Buffer[] = [];
      let headBytes = 0;
      for await (const chunk of createReadStream(upload.path) as AsyncIterable<Buffer>) {
        hash.update(chunk);
        if (headBytes < PROBE_BYTES) { head.push(chunk); headBytes += chunk.byteLength; }
      }
      if (hash.digest("hex") !== upload.sha256) {
        await this.discard(id, upload);
        throw new RacpError("INVALID_ARGUMENT", "the attachment does not match its SHA-256");
      }
      const { extension, kind } = classifyUpload(upload.name, Buffer.concat(head));
      const original = extname(upload.name).toLowerCase();
      const target = upload.sessionId === undefined
        ? join(dirname(upload.path), storedAttachmentName(upload.name, HOST_EXTENSIONS.has(original) ? original : ".bin"))
        : `${upload.path}-${storedAttachmentName(upload.name, extension)}`;
      await rename(upload.path, target);
      Object.assign(upload, { path: target, kind, status: "ready", mimeType: MIME_BY_EXTENSION[extension] ?? "application/octet-stream" });
      return this.describe(id, upload);
    });
  }

  /** The prompt attachments behind ready ids of this device and session. */
  resolve(ids: readonly string[], sessionId: string, owner: string): AgentPromptAttachment[] {
    return ids.map((id) => {
      const upload = this.require(id, owner);
      if (upload.sessionId !== sessionId || upload.status !== "ready") {
        throw new RacpError("NOT_FOUND", `attachment ${id} is not ready for this session`);
      }
      return { path: upload.path, name: upload.name, kind: upload.kind, mimeType: upload.mimeType, size: upload.sizeBytes };
    });
  }

  /** Hand a finished Host file to `work`, then remove it whatever the outcome. */
  async consume<T>(id: string, owner: string, work: (path: string) => Promise<T>): Promise<T> {
    const upload = this.require(id, owner);
    if (upload.sessionId !== undefined || upload.status !== "ready") throw new RacpError("NOT_FOUND", `attachment ${id} is not ready for the Host`);
    this.uploads.delete(id);
    try {
      return await work(upload.path);
    } finally {
      await this.discard(id, upload);
    }
  }

  /** A turn was admitted: its files now follow the session's scratch lifecycle. */
  retain(ids: readonly string[]): void {
    for (const id of ids) {
      const upload = this.uploads.get(id);
      if (upload) upload.expiresAt = Number.POSITIVE_INFINITY;
    }
    // Retained ids stay resolvable for a same-key retry, within a bound.
    const retained = [...this.uploads].filter(([, upload]) => upload.expiresAt === Number.POSITIVE_INFINITY);
    for (const [id] of retained.slice(0, Math.max(0, retained.length - 200))) this.uploads.delete(id);
  }

  private require(id: string, owner: string): Upload {
    const upload = this.uploads.get(id);
    if (!upload || upload.owner !== owner || upload.expiresAt <= this.now()) {
      throw new RacpError("NOT_FOUND", `attachment ${id} is unknown or expired`);
    }
    return upload;
  }

  private serialize<T>(upload: Upload, work: () => Promise<T>): Promise<T> {
    const result = upload.tail.then(work);
    upload.tail = result.catch(() => undefined);
    return result;
  }

  private async hostDirectory(): Promise<string> {
    const dataDir = await realpath(this.options.dataDir);
    this.cleared ??= rm(hostUploads(dataDir), { recursive: true, force: true });
    await this.cleared;
    return safeDirectory(dataDir, "uploads");
  }

  private async discard(id: string, upload: Upload): Promise<void> {
    this.uploads.delete(id);
    if (upload.path) await rm(upload.sessionId === undefined ? dirname(upload.path) : upload.path, { recursive: true, force: true });
  }

  private async expire(): Promise<void> {
    for (const [id, upload] of [...this.uploads]) {
      if (upload.expiresAt <= this.now()) await upload.tail.then(() => this.discard(id, upload));
    }
  }

  private describe(id: string, upload: Upload): RacpAttachment {
    return {
      id, ...(upload.sessionId === undefined ? {} : { sessionId: upload.sessionId }), name: upload.name, mimeType: upload.mimeType, sizeBytes: upload.sizeBytes,
      sha256: upload.sha256, status: upload.status,
      expiresAt: new Date(Math.min(upload.expiresAt, this.now() + this.limits.lifetimeMs)).toISOString(),
    };
  }
}

/** Read part of a stored attachment or session scratch file (`attachments/<sha256>` or `scratch/<sessionId>/<rel>`). */
export async function readAttachmentBlob(
  dataDir: string, ref: string, offset: number, length: number,
): Promise<{ data: string; sizeBytes: number; eof: boolean }> {
  let path: string;
  if (BLOB_REF.test(ref)) {
    path = join(dataDir, ref);
  } else {
    const scratch = SCRATCH_BLOB_REF.exec(ref);
    if (!scratch || /(?:^|\/)\.\.(?:\/|$)/.test(scratch[2]!)) {
      throw new RacpError("INVALID_ARGUMENT", "invalid blob reference");
    }
    const resolved = await resolveRealPathWithinRoot(join(dataDir, "scratch", scratch[1]!), scratch[2]!);
    if (!resolved) throw new RacpError("NOT_FOUND", "the blob does not exist");
    path = resolved;
  }
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new RacpError("NOT_FOUND", "the blob does not exist");
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, Math.min(length, info.size - offset)));
    const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, offset);
    return { data: buffer.subarray(0, bytesRead).toString("base64"), sizeBytes: info.size, eof: offset + bytesRead >= info.size };
  } finally {
    await file.close();
  }
}
