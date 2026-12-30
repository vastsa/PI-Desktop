import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { PUBLIC_WEBUI_MIN_PASSWORD } from "@pi-desktop/shared";
import { LanError } from "@pi-desktop/host-runtime";

/** Failed password attempts allowed per client address inside one rolling window. */
export const PUBLIC_LOGIN_FAILURE_LIMIT = 5;
export const PUBLIC_LOGIN_FAILURE_WINDOW_MS = 60_000;
/** Upper bound on tracked client addresses; the oldest entry is evicted first. */
export const PUBLIC_LOGIN_MAX_CLIENTS = 1024;
const UNKNOWN_CLIENT = "unknown";

export type PasswordVerifier = { salt: string; hash: string };

export function isProxyRequest(request: IncomingMessage): boolean {
  const { host, origin } = request.headers;
  if (request.socket.remoteAddress !== "127.0.0.1" || request.headers["x-forwarded-proto"] !== "https" ||
      !host || request.headersDistinct.host?.length !== 1 || !/^[a-z0-9.\-:\[\]_]+$/i.test(host)) return false;
  let url: URL;
  try {
    url = new URL(`https://${host}`);
  } catch {
    return false;
  }
  if (url.host !== host.toLowerCase() && `${url.hostname}:443` !== host.toLowerCase()) return false;
  return origin === url.origin || (origin === undefined && request.method === "GET");
}

function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, Buffer.from(salt, "hex"), 32, { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 }, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

export async function makeVerifier(password: string): Promise<PasswordVerifier> {
  if (typeof password !== "string" || password.length > 256 || [...password.trim()].length < PUBLIC_WEBUI_MIN_PASSWORD) {
    throw new LanError(400, "INVALID_PASSWORD");
  }
  const salt = randomBytes(16).toString("hex");
  return { salt, hash: (await derive(password, salt)).toString("hex") };
}

/** Canonical IP literal for throttling, or null when the value is not an address. */
function canonicalIp(raw: string): string | null {
  const value = raw.trim().replace(/^"(.*)"$/, "$1").trim();
  const version = isIP(value);
  if (!version) return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  if (mapped) return mapped[1]!;
  if (version === 4) return value;
  try {
    return new URL(`http://[${value}]/`).hostname.slice(1, -1);
  } catch {
    return value;
  }
}

/**
 * Client bucket for the password retry limit. A trusted reverse proxy appends
 * the real client address as the rightmost `X-Forwarded-For` entry, so only
 * that entry is read; earlier entries are client-supplied. Without the header
 * (or without a valid address in it) every request shares the peer address,
 * which for the loopback upstream means one bucket for all clients.
 */
export function clientAddress(request: IncomingMessage): string {
  const forwarded = request.headersDistinct?.["x-forwarded-for"] ?? [];
  for (const header of [...forwarded].reverse()) {
    for (const entry of header.split(",").reverse()) {
      const address = canonicalIp(entry);
      if (address) return address;
    }
  }
  return canonicalIp(request.socket?.remoteAddress ?? "") ?? UNKNOWN_CLIENT;
}

export function createPublicLogin(verifier: PasswordVerifier, now: () => number = Date.now) {
  let busy = false;
  // In-memory only: a restart clears every failure, and the map is bounded.
  const failures = new Map<string, number[]>();

  function recentFailures(client: string, time: number): number[] {
    const recent = (failures.get(client) ?? []).filter((at) => at > time - PUBLIC_LOGIN_FAILURE_WINDOW_MS);
    if (recent.length) failures.set(client, recent);
    else failures.delete(client);
    return recent;
  }

  function recordFailure(client: string, time: number) {
    const recent = recentFailures(client, time);
    recent.push(time);
    // Re-insert so iteration order stays least-recently-failed first.
    failures.delete(client);
    failures.set(client, recent);
    for (const [key, times] of failures) {
      if (failures.size <= PUBLIC_LOGIN_MAX_CLIENTS) break;
      if (times.every((at) => at <= time - PUBLIC_LOGIN_FAILURE_WINDOW_MS)) failures.delete(key);
    }
    while (failures.size > PUBLIC_LOGIN_MAX_CLIENTS) {
      const oldest = failures.keys().next().value;
      if (oldest === undefined) break;
      failures.delete(oldest);
    }
  }

  return async (password: unknown, client: string = UNKNOWN_CLIENT) => {
    if (busy || recentFailures(client, now()).length >= PUBLIC_LOGIN_FAILURE_LIMIT) throw new LanError(429, "LOGIN_LIMIT");
    busy = true;
    try {
      if (typeof password !== "string" || !password || password.length > 256 ||
          !timingSafeEqual(await derive(password, verifier.salt), Buffer.from(verifier.hash, "hex"))) {
        recordFailure(client, now());
        throw new LanError(401, "LOGIN_FAILED");
      }
      failures.delete(client);
    } finally {
      busy = false;
    }
  };
}
