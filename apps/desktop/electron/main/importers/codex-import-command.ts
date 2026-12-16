import fs from "node:fs/promises";
import path from "node:path";

type CodexImportSelection = {
  includeArchived?: boolean;
  chatIds?: string[];
  projectPath?: string;
};

export type CodexImportCommandRequest = CodexImportSelection &
  ({ operation: "list" } | { operation: "import"; targetProjectPath?: string; all?: boolean });

const FLAG = "--pi-codex-import";
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const MAX_CHAT_IDS = 2500;
const MAX_PATH_LENGTH = 32_767;
const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
const INVALID_REQUEST = { ok: false, error: "Invalid Codex import request." };
const FAILED_REQUEST = { ok: false, error: "Codex import could not complete." };
const REQUEST_FIELDS = new Set([
  "operation",
  "includeArchived",
  "chatIds",
  "projectPath",
  "targetProjectPath",
  "all",
]);

function isCommandArgument(value: string): boolean {
  return value === FLAG || value.startsWith(`${FLAG}=`);
}

export function hasCodexImportArgument(argv: readonly string[]): boolean {
  return argv.some(isCommandArgument);
}

function isProjectPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_PATH_LENGTH &&
    !value.includes("\0") &&
    (path.posix.isAbsolute(value) || path.win32.isAbsolute(value))
  );
}

function isRequest(value: unknown): value is CodexImportCommandRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).some((key) => !REQUEST_FIELDS.has(key))) return false;

  const { operation, includeArchived, chatIds, projectPath, targetProjectPath, all } =
    value as Record<string, unknown>;
  if (includeArchived !== undefined && typeof includeArchived !== "boolean") return false;
  if (projectPath !== undefined && !isProjectPath(projectPath)) return false;
  if (
    chatIds !== undefined &&
    (!Array.isArray(chatIds) ||
      chatIds.length === 0 ||
      chatIds.length > MAX_CHAT_IDS ||
      chatIds.some((id) => typeof id !== "string" || id !== id.trim() || !CHAT_ID.test(id)))
  ) {
    return false;
  }
  if (operation === "list") return targetProjectPath === undefined && all === undefined;
  if (operation !== "import" || (all !== undefined && typeof all !== "boolean")) return false;
  if (all && chatIds !== undefined) return false;
  const scoped = chatIds !== undefined || projectPath !== undefined;
  return (
    (all === true || scoped) &&
    (targetProjectPath === undefined || (scoped && isProjectPath(targetProjectPath)))
  );
}

async function readRequest(requestPath: string): Promise<CodexImportCommandRequest> {
  const entry = await fs.lstat(requestPath, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n || entry.size > MAX_REQUEST_BYTES) {
    throw new Error(INVALID_REQUEST.error);
  }
  const file = await fs.open(requestPath, "r");
  try {
    const opened = await file.stat({ bigint: true });
    if (opened.dev !== entry.dev || opened.ino !== entry.ino || opened.nlink !== 1n) {
      throw new Error(INVALID_REQUEST.error);
    }

    // Keep the read bounded even if the request changed after lstat.
    const buffer = Buffer.alloc(MAX_REQUEST_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_REQUEST_BYTES) throw new Error(INVALID_REQUEST.error);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
    const value: unknown = JSON.parse(text);
    if (!isRequest(value)) throw new Error(INVALID_REQUEST.error);
    return value;
  } finally {
    await file.close();
  }
}

async function runRequest(
  directory: string,
  perform: (request: CodexImportCommandRequest) => Promise<unknown>,
): Promise<string> {
  let request: CodexImportCommandRequest;
  try {
    request = await readRequest(path.join(directory, "request.json"));
  } catch {
    return JSON.stringify(INVALID_REQUEST);
  }

  try {
    const result = JSON.stringify({ ok: true, result: await perform(request) });
    if (Buffer.byteLength(result, "utf8") <= MAX_RESULT_BYTES) return result;
  } catch {
    // Keep exception details out of the command response.
  }
  return JSON.stringify(FAILED_REQUEST);
}

export async function handleCodexImportArguments(
  argv: readonly string[],
  tempDir: string,
  perform: (request: CodexImportCommandRequest) => Promise<unknown>,
): Promise<boolean> {
  const command = argv.filter(isCommandArgument);
  if (command.length === 0) return false;
  if (command.length !== 1) return true;
  const id = command[0]?.slice(FLAG.length + 1) ?? "";
  if (id.length !== 36 || !REQUEST_ID.test(id)) return true;

  const directory = path.join(tempDir, `pi-desktop-codex-import-${id.toLowerCase()}`);
  try {
    const entry = await fs.lstat(directory, { bigint: true });
    if (!entry.isDirectory()) return true;
    // Claim a request only once, including duplicate single-instance events.
    await fs.writeFile(path.join(directory, "request.claim"), "", { flag: "wx", mode: 0o600 });
    const result = await runRequest(directory, perform);
    const current = await fs.lstat(directory, { bigint: true });
    if (!current.isDirectory() || current.dev !== entry.dev || current.ino !== entry.ino) return true;
    const temporaryResult = path.join(directory, "result.tmp");
    await fs.writeFile(temporaryResult, result, { flag: "wx", mode: 0o600 });
    await fs.rename(temporaryResult, path.join(directory, "result.json"));
  } catch {
    // The request may already be handled or have expired and been cleaned up.
  }
  return true;
}
