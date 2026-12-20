import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { PUBLIC_WEBUI_MIN_PASSWORD } from "@pi-desktop/shared";
import { LanError } from "./ports";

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

export function createPublicLogin(verifier: PasswordVerifier, now: () => number = Date.now) {
  let busy = false;
  let failures: number[] = [];
  return async (password: unknown) => {
    failures = failures.filter((time) => time > now() - 60_000);
    if (busy || failures.length >= 5) throw new LanError(429, "LOGIN_LIMIT");
    busy = true;
    try {
      if (typeof password !== "string" || !password || password.length > 256 ||
          !timingSafeEqual(await derive(password, verifier.salt), Buffer.from(verifier.hash, "hex"))) {
        failures.push(now());
        throw new LanError(401, "LOGIN_FAILED");
      }
    } finally {
      busy = false;
    }
  };
}
