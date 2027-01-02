import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizePublicUrl } from "@pi-desktop/shared";

export type AiuoHostConfig = {
  dataDir: string;
  /** Loopback by default. Any other address serves the encrypted subprotocol only. */
  host: string;
  /** `0` picks a free port and prints it. */
  port: number;
  /** Public HTTPS origin (for example behind Cloudflare Tunnel or Caddy) for Noise pairing codes. */
  publicUrl?: string;
  hostCoreBinary: string;
  sidecarEntry: string;
  /** The Node executable used for the sidecar; defaults to this process's. */
  nodeBinary: string;
  /** Print a fresh single-use pairing token at start and exit once it is consumed or expired. */
  pair: boolean;
  pairingLifetimeMs: number;
  /** Where the folder picker may browse; defaults to the user's home. */
  browseRoot: string;
  logLevel: "info" | "warn" | "error";
};

const DEFAULT_PORT = 0;
const DEFAULT_PAIRING_LIFETIME_MS = 10 * 60 * 1000;

function here(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/** Locations the bundle and a source checkout keep host-core in, first hit wins. */
export function hostCoreCandidates(root = here()): string[] {
  const exe = process.platform === "win32" ? ".exe" : "";
  return [
    process.env.AIUO_HOST_CORE_BIN ?? "",
    process.env.PI_HOST_CORE_BIN ?? "",
    process.env.PI_DESKTOP_HOST_BIN ?? "",
    join(root, `bin/pi-desktop-host-core${exe}`),
    join(root, `../bin/pi-desktop-host-core${exe}`),
    join(root, `../../../target/release/pi-desktop-host-core${exe}`),
    join(root, `../../../target/debug/pi-desktop-host-core${exe}`),
  ].filter(Boolean);
}

export function sidecarCandidates(root = here()): string[] {
  return [
    process.env.AIUO_HOST_SIDECAR ?? "",
    process.env.PI_HOST_SIDECAR ?? "",
    join(root, "agent-runtime/sidecar.js"),
    join(root, "../agent-runtime/sidecar.js"),
    join(root, "../../../packages/agent-runtime/dist-bundle/sidecar.js"),
    join(root, "../../../packages/agent-runtime/dist/sidecar.js"),
  ].filter(Boolean);
}

function firstExisting(candidates: string[], what: string): string {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return resolve(candidate);
  }
  throw Object.assign(new Error(`${what} not found; tried ${candidates.join(", ")}`), { errorCode: "HOST_BOOTSTRAP_FAILED" });
}

export type CliArgs = Record<string, string | boolean>;

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq > 0) {
      args[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      args[arg.slice(2)] = next;
      index += 1;
    } else {
      args[arg.slice(2)] = true;
    }
  }
  return args;
}

function nonEmpty(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export const resolveDataDir = (args: CliArgs, env: NodeJS.ProcessEnv = process.env): string =>
  resolve(nonEmpty(args["data-dir"]) ?? nonEmpty(env.AIUO_HOST_DATA_DIR) ?? nonEmpty(env.PI_DESKTOP_DATA_DIR) ?? join(homedir(), ".aiuo-host"));

export function resolveConfig(args: CliArgs, env: NodeJS.ProcessEnv = process.env): AiuoHostConfig {
  const dataDir = resolveDataDir(args, env);
  const rawPort = nonEmpty(args.port) ?? nonEmpty(env.AIUO_HOST_PORT) ?? nonEmpty(env.PI_HOST_PORT) ?? DEFAULT_PORT;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw Object.assign(new Error(`invalid port ${String(rawPort)}`), { errorCode: "INVALID_ARGUMENT" });
  }
  const rawPublicUrl = nonEmpty(args["public-url"]) ?? nonEmpty(env.AIUO_HOST_PUBLIC_URL);
  const publicUrl = rawPublicUrl ? normalizePublicUrl(rawPublicUrl) : undefined;
  if (rawPublicUrl && !publicUrl) {
    throw Object.assign(new Error(`invalid public url ${rawPublicUrl}`), { errorCode: "INVALID_ARGUMENT" });
  }
  const rawPairingLifetime = nonEmpty(args["pairing-lifetime-ms"]) ?? DEFAULT_PAIRING_LIFETIME_MS;
  const pairingLifetimeMs = Number(rawPairingLifetime);
  if (!Number.isInteger(pairingLifetimeMs) || pairingLifetimeMs <= 0) {
    throw Object.assign(new Error(`invalid pairing-lifetime-ms ${String(rawPairingLifetime)}`), { errorCode: "INVALID_ARGUMENT" });
  }
  const level = nonEmpty(args["log-level"]) ?? nonEmpty(env.AIUO_HOST_LOG_LEVEL) ?? nonEmpty(env.PI_HOST_LOG_LEVEL) ?? "info";
  return {
    dataDir,
    host: nonEmpty(args.host) ?? nonEmpty(env.AIUO_HOST_BIND) ?? nonEmpty(env.PI_HOST_BIND) ?? "127.0.0.1",
    port,
    ...(publicUrl ? { publicUrl } : {}),
    hostCoreBinary: nonEmpty(args["host-core"]) ? resolve(String(args["host-core"])) : firstExisting(hostCoreCandidates(), "host-core binary"),
    sidecarEntry: nonEmpty(args.sidecar) ? resolve(String(args.sidecar)) : firstExisting(sidecarCandidates(), "agent sidecar entry"),
    nodeBinary: nonEmpty(args.node) ?? nonEmpty(env.AIUO_HOST_NODE) ?? nonEmpty(env.PI_HOST_NODE) ?? process.execPath,
    pair: args.pair === true || args.pair === "true",
    pairingLifetimeMs,
    browseRoot: resolve(nonEmpty(args["browse-root"]) ?? nonEmpty(env.AIUO_HOST_BROWSE_ROOT) ?? nonEmpty(env.PI_HOST_BROWSE_ROOT) ?? homedir()),
    logLevel: level === "warn" || level === "error" ? level : "info",
  };
}
