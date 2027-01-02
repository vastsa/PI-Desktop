import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";

const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;

export type LogLevel = "info" | "warn" | "error";

const SECRET_KEY_RE = /token|secret|password|apikey|api_key|authorization|credential|cookie/i;

/** Drop secret-looking keys and bound the record; the Host log never carries a credential. */
export function redactLogData(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "string" && value.length > 2_000) return `${value.slice(0, 2_000)}…`;
    return value;
  }
  if (depth > 4) return "[depth]";
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactLogData(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
    out[key] = SECRET_KEY_RE.test(key) ? "***" : redactLogData(item, depth + 1);
  }
  return out;
}

export type HostLogger = {
  (level: LogLevel, message: string, data?: Record<string, unknown>): void;
  child: (channel: string) => (text: string) => void;
};

const LEVEL_RANK: Record<LogLevel, number> = { info: 0, warn: 1, error: 2 };

/**
 * Structured NDJSON on stderr, mirrored to `<dataDir>/logs/aiuo-host.log`.
 * stdout is reserved for the bootstrap handshake (the bound port and the
 * pairing token), so a supervisor can parse it without filtering log lines.
 */
export function createLogger(options: {
  dataDir: string;
  minLevel: LogLevel;
  stderr?: NodeJS.WritableStream;
  maxLogBytes?: number;
}): HostLogger {
  const stderr = options.stderr ?? process.stderr;
  const logDir = join(options.dataDir, "logs");
  const logPath = join(logDir, "aiuo-host.log");
  const maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  let chain: Promise<void> = mkdir(logDir, { recursive: true }).then(() => undefined, () => undefined);
  let bytesWritten = 0;
  let sizeInitialized = false;

  const appendLine = async (line: string) => {
    if (!sizeInitialized) {
      sizeInitialized = true;
      bytesWritten = (await stat(logPath).catch(() => null))?.size ?? 0;
    }
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (maxLogBytes > 0 && bytesWritten > 0 && bytesWritten + lineBytes > maxLogBytes) {
      await rename(logPath, `${logPath}.1`).catch(() => undefined);
      bytesWritten = 0;
    }
    await appendFile(logPath, line);
    bytesWritten += lineBytes;
  };

  const write = (record: Record<string, unknown>) => {
    const line = `${JSON.stringify(record)}\n`;
    stderr.write(line);
    chain = chain.then(() => appendLine(line)).catch(() => undefined);
  };
  const log = ((level, message, data) => {
    if (LEVEL_RANK[level] < LEVEL_RANK[options.minLevel]) return;
    write({ ts: new Date().toISOString(), level, channel: "aiuo-host", message, ...(data ? { data: redactLogData(data) } : {}) });
  }) as HostLogger;
  log.child = (channel) => (text) => {
    const output = text.trimEnd();
    if (!output) return;
    write({ ts: new Date().toISOString(), level: "info", channel, message: "child stderr", data: { output: output.slice(0, 4_000) } });
  };
  return log;
}
