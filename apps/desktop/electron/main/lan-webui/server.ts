import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { hashToken, isDeviceToken, isPairingToken, newDeviceToken, newPairingToken, offersNoise, refuseUpgrade, urlCarriesCredential } from "@pi-desktop/racp";
import { formatPairingUri } from "@pi-desktop/racp-client";
import { RACP_WS_PATH, type LanDevice, type RacpRole } from "@pi-desktop/shared";
import { createAssetDelivery } from "./asset-delivery";
import { sendOriginErrorPage } from "./origin-error";
import { LanError, lanSubject } from "@pi-desktop/host-runtime";
import { clientAddress, createPublicLogin, isProxyRequest, type PasswordVerifier } from "./public-auth";
import { LABEL_MAX, MAX_DEVICES, isRoles, savedDevice, type AppPairing, type LanPairedDevice } from "./state";

export type LanAsset = {
  type: string;
  /** Read on request when it is a function, so a large bundle does not stay in memory. */
  body: string | Uint8Array | (() => Uint8Array);
  /** The bundled Settings page: inline styles and its own fonts, still no other origin. */
  bundled?: boolean;
  /** Its name changes with its content. */
  immutable?: boolean;
};

/** The RACP Host behind this listener. Device ids are principal subjects. */
export type RacpEdge = {
  accept(request: IncomingMessage, socket: Duplex, head: Buffer, device: { id: string; label: string; roles: readonly RacpRole[] }): boolean;
  /** An installed app: it authenticates inside its own encrypted channel. */
  acceptApp(request: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  appIdentity(): { hostId: string; hostPublicKey: string };
  rotateAppKey(): void;
  closeDevice(deviceId: string, options: { revoked: boolean }): Promise<void>;
};

const CODE_TTL_MS = 5 * 60_000;
const CODE_ATTEMPTS = 5;
/** An app keeps its token in secure storage, so it stays paired until removed. */
const APP_TTL_MS = 10 * 365 * 24 * 60 * 60_000;
const COOKIE_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_BODY = 4096;
/** A refused body up to this size is read to its end, so the client gets the answer. */
const MAX_DRAIN = 300 * 1024;
const EXPIRY_CHECK_MS = 25_000;
const SESSION_COOKIE = "pi_lan";
const PUBLIC_COOKIE = "__Host-pi_web";
/** Some browsers do not let `'self'` cover WebSockets, so the serving host is named. */
const csp = (socketOrigin: string, bundled = false) =>
  `default-src 'none'; script-src 'self'; style-src 'self'${bundled ? " 'unsafe-inline'; font-src 'self' data:" : "; manifest-src 'self'"}; connect-src 'self' ${socketOrigin}; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

type Device = LanPairedDevice & { authority?: string };

const secret = () => randomBytes(32).toString("base64url");
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
// An open page keeps its CSRF token across restart without persisting a second secret.
const csrfFor = (token: string) => createHmac("sha256", token).update("pi-lan-csrf-v1").digest("base64url");

const sameSecret = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

function cookies(request: IncomingMessage): Map<string, string> {
  const result = new Map<string, string>();
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) result.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return result;
}

function cookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${name === PUBLIC_COOKIE ? "; Secure" : ""}`;
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}) {
  if (response.headersSent) return;
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (Number(request.headers["content-length"]) > MAX_BODY) throw new LanError(413, "PAYLOAD_TOO_LARGE");
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the response writable when a chunked body crosses the bound.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > MAX_BODY) throw new LanError(413, "PAYLOAD_TOO_LARGE");
    chunks.push(bytes);
  }
  if (!size) return {};
  if (!String(request.headers["content-type"] ?? "").startsWith("application/json")) {
    throw new LanError(415, "UNSUPPORTED_MEDIA_TYPE");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  } catch {
    throw new LanError(400, "INVALID_ARGUMENT");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new LanError(400, "INVALID_ARGUMENT");
  return parsed as Record<string, unknown>;
}

export function createLanServer(options: {
  assets: ReadonlyMap<string, LanAsset>;
  onChange?: () => void;
  now?: () => number;
  racp?: RacpEdge;
  publicVerifier?: PasswordVerifier;
  /** Persisted devices; when `publicVerifier` is set, only Noise `app` devices are written. */
  pairings?: { devices: readonly LanPairedDevice[]; save: (devices: LanPairedDevice[]) => void };
}) {
  const now = options.now ?? Date.now;
  const deliverAsset = createAssetDelivery(options.assets);
  let login = options.publicVerifier ? createPublicLogin(options.publicVerifier, now) : null;
  const sessionCookie = login ? PUBLIC_COOKIE : SESSION_COOKIE;
  let server: Server | null = null;
  let host = "";
  let code: { value: string; expiresAt: number; attempts: number } | null = null;
  let appPairing: AppPairing | null = null;
  const devices = new Map<string, Device>();
  for (const paired of options.pairings?.devices ?? []) {
    if (paired.expiresAt > now()) devices.set(paired.id, { ...paired });
  }
  const sockets = new Set<Socket>();
  let expiryCheck: ReturnType<typeof setInterval> | null = null;

  const changed = () => options.onChange?.();

  const deviceFor = (request: IncomingMessage): { device: Device; token: string } | null => {
    const token = cookies(request).get(sessionCookie);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    pruneExpired();
    const hash = tokenHash(token);
    for (const device of devices.values()) {
      if (login && device.authority !== request.headers.host?.toLowerCase()) continue;
      if (sameSecret(device.tokenHash, hash)) return { device, token };
    }
    return null;
  };

  /** DNS rebinding and cross-site request guard; not a TLS check. */
  const sameOrigin = (request: IncomingMessage) => {
    if (login) return isProxyRequest(request);
    if (request.headers.host !== host) return false;
    const origin = request.headers.origin;
    return origin === undefined || origin === `http://${host}`;
  };

  const closeRacp = (device: Device, revoked: boolean) => {
    void options.racp?.closeDevice(lanSubject(device.id), { revoked }).catch(() => undefined);
  };

  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => socket.destroy());
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname !== RACP_WS_PATH) return refuseUpgrade(socket, 404, "Not Found");
    if (offersNoise(request)) {
      // No cookie is involved, so neither Host nor Origin decides anything here.
      if (urlCarriesCredential(url) || request.headers.authorization !== undefined) return refuseUpgrade(socket, 403, "Forbidden");
      if (login && !sameOrigin(request)) return refuseUpgrade(socket, 403, "Forbidden");
      if (!options.racp?.acceptApp(request, socket, head)) refuseUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    // The cookie is sent by any page, so the Origin decides (security §5.2).
    if (request.headers.origin === undefined || !sameOrigin(request) || urlCarriesCredential(url)) return refuseUpgrade(socket, 403, "Forbidden");
    const device = deviceFor(request)?.device;
    if (!device) return refuseUpgrade(socket, 401, "Unauthorized");
    device.lastActiveAt = now();
    if (!options.racp?.accept(request, socket, head, { id: lanSubject(device.id), label: device.label, roles: device.roles })) {
      refuseUpgrade(socket, 503, "Service Unavailable");
    }
  }

  function pruneExpired() {
    const time = now();
    for (const device of devices.values()) {
      if (device.expiresAt > time) continue;
      devices.delete(device.id);
      closeRacp(device, true);
    }
  }

  function saveDevices(next: Iterable<LanPairedDevice>) {
    const list = Array.from(next, savedDevice);
    options.pairings?.save(login ? list.filter(({ kind }) => kind === "app") : list);
  }

  function removeDevice(device: Device) {
    if (!login || device.kind === "app") {
      saveDevices([...devices.values()].filter(({ id }) => id !== device.id));
    }
    devices.delete(device.id);
    closeRacp(device, true);
    changed();
  }

  function expireCode() {
    if (code && code.expiresAt <= now()) code = null;
    if (appPairing && appPairing.expiresAt <= now()) appPairing = null;
  }

  async function enroll(request: IncomingMessage, response: ServerResponse) {
    const listener = server;
    const authenticate = login;
    const body = await readBody(request);
    if (authenticate) {
      await authenticate(body.password, clientAddress(request));
    } else {
      expireCode();
      const supplied = typeof body.code === "string" ? body.code.trim() : "";
      if (!code) throw new LanError(403, "PAIRING_CLOSED");
      if (!sameSecret(code.value, supplied)) {
        code.attempts += 1;
        if (code.attempts >= CODE_ATTEMPTS) {
          code = null;
          changed();
        }
        throw new LanError(403, "PAIRING_FAILED");
      }
    }
    if (!listener || listener !== server || authenticate !== login || response.destroyed) throw new LanError(401, "UNAUTHORIZED");
    const label = (typeof body.label === "string" ? body.label.trim() : "").slice(0, LABEL_MAX) || "Browser";
    pruneExpired();
    if (devices.size >= MAX_DEVICES) throw new LanError(429, "RATE_LIMITED");

    // Save before consuming the code or issuing the cookie, without an async gap.
    const token = secret();
    const lastActiveAt = now();
    const ttl = authenticate ? 12 * 60 * 60 : COOKIE_TTL_SECONDS;
    const device: Device = {
      id: randomUUID(), label, lastActiveAt, tokenHash: tokenHash(token), expiresAt: lastActiveAt + ttl * 1000,
      // Product decision (D696): a new device gets full control; Desktop can lower it.
      kind: "browser", roles: ["owner"],
    };
    if (authenticate) device.authority = request.headers.host?.toLowerCase();
    else saveDevices([...devices.values(), device]);
    code = null;
    devices.set(device.id, device);
    changed();
    sendJson(response, 200, { state: "paired" }, { "Set-Cookie": cookie(sessionCookie, token, ttl) });
  }

  /** Who is signed in, and signing out. Everything else travels over RACP. */
  function account(request: IncomingMessage, response: ServerResponse, path: string) {
    const paired = deviceFor(request);
    if (!paired) throw new LanError(401, "UNAUTHORIZED");
    const { device, token } = paired;
    device.lastActiveAt = now();
    if (request.method === "GET" && path === "/session") {
      // Compatibility metadata for already-open browser tabs; not per-device grants.
      const access = { deviceId: device.id, projectScope: "all-local", temporary: true, chat: true, organize: true };
      return sendJson(response, 200, { csrf: csrfFor(token), access, label: device.label });
    }
    if (request.method !== "POST" || path !== "/logout") throw new LanError(404, "NOT_FOUND");
    if (!sameSecret(csrfFor(token), String(request.headers["x-csrf-token"] ?? ""))) throw new LanError(403, "CSRF");
    removeDevice(device);
    sendJson(response, 200, { ok: true }, { "Set-Cookie": cookie(sessionCookie, "", 0) });
  }

  async function route(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", `http://${host || "localhost"}`);
    if (request.method !== "GET" && request.method !== "POST") throw new LanError(405, "METHOD_NOT_ALLOWED");
    if (!sameOrigin(request)) {
      const entry = request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html");
      if (entry && request.headers.accept?.split(",").some((type) => type.trim().toLowerCase() === "text/html")) {
        return sendOriginErrorPage(response, request.headers["accept-language"], !!login);
      }
      throw new LanError(403, "FORBIDDEN_ORIGIN");
    }
    if (request.method === "GET") {
      const delivered = await deliverAsset(request, response, url, (asset) => ({
        "Content-Security-Policy": csp(`${login ? "wss" : "ws"}://${request.headers.host}`, asset.bundled),
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      }));
      if (delivered) return;
    }
    if (login && url.pathname === "/session") response.setHeader("X-PI-WebUI-Auth", "password");
    if (url.pathname === (login ? "/login" : "/pair") && request.method === "POST") return enroll(request, response);
    // Older pages poll this route after pairing. It only checks the live cookie now.
    if (url.pathname === "/pair/status" && request.method === "GET") {
      if (!deviceFor(request)) throw new LanError(401, "UNAUTHORIZED");
      return sendJson(response, 200, { state: "paired" });
    }
    if (url.pathname === "/session" || url.pathname === "/logout") return account(request, response, url.pathname);
    // The REST surface before RACP: a page from then must load the current one.
    if (url.pathname.startsWith("/v1/") && url.pathname !== RACP_WS_PATH) throw new LanError(410, "RELOAD_REQUIRED");
    throw new LanError(404, "NOT_FOUND");
  }

  return {
    async start(address: string, port: number): Promise<{ address: string; port: number }> {
      if (server) throw new LanError(409, "ALREADY_RUNNING");
      if (login && address !== "127.0.0.1") throw new LanError(400, "INVALID_ADDRESS");
      const next = createServer((request, response) => {
        route(request, response).catch((error: unknown) => {
          const safe = error instanceof LanError ? error : new LanError(500, "FAILED");
          if (response.destroyed) return;
          const length = Number(request.headers["content-length"]);
          // Node discards a bounded unread body after the response. Closing
          // first can turn a valid 401/403 into EPIPE for a client still writing.
          const canDrain = request.complete || (Number.isSafeInteger(length) && length >= 0 && length <= MAX_DRAIN);
          sendJson(response, safe.status, { code: safe.code }, canDrain ? {} : { Connection: "close" });
        });
      });
      next.on("upgrade", upgrade);
      next.headersTimeout = 15_000;
      next.requestTimeout = 60_000;
      next.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      await new Promise<void>((resolve, reject) => {
        next.once("error", reject);
        next.listen(port, address, () => {
          next.off("error", reject);
          resolve();
        });
      });
      const bound = next.address();
      const boundPort = typeof bound === "object" && bound ? bound.port : port;
      server = next;
      host = `${address}:${boundPort}`;
      expiryCheck = setInterval(pruneExpired, EXPIRY_CHECK_MS);
      expiryCheck.unref?.();
      return { address, port: boundPort };
    },

    /** Close the listener and discard runtime state; the service owns durable intent. */
    async stop(): Promise<void> {
      const current = server;
      server = null;
      if (expiryCheck) clearInterval(expiryCheck);
      expiryCheck = null;
      for (const device of devices.values()) closeRacp(device, false);
      devices.clear();
      code = null;
      appPairing = null;
      host = "";
      if (!current) return;
      const closed = new Promise<void>((resolve) => current.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await closed;
    },

    running: () => server !== null,
    origin: () => (host ? `http://${host}` : null),

    issueCode(): { value: string; expiresAt: number } {
      if (login) throw new LanError(403, "FORBIDDEN");
      if (!server) throw new LanError(409, "NOT_RUNNING");
      code = { value: String(randomInt(0, 1_000_000)).padStart(6, "0"), expiresAt: now() + CODE_TTL_MS, attempts: 0 };
      changed();
      return { value: code.value, expiresAt: code.expiresAt };
    },

    code(): { value: string; expiresAt: number } | null {
      expireCode();
      return code ? { value: code.value, expiresAt: code.expiresAt } : null;
    },

    issueAppPairing(endpoints?: readonly string[]): void {
      if (!server || !options.racp) throw new LanError(409, "NOT_RUNNING");
      const targets = endpoints?.length ? [...endpoints] : login ? [] : [`ws://${host}${RACP_WS_PATH}`];
      if (!targets.length) throw new LanError(400, "INVALID_PUBLIC_URL");
      let identity: ReturnType<RacpEdge["appIdentity"]>;
      try {
        identity = options.racp.appIdentity();
      } catch {
        throw new LanError(500, "APP_KEY_UNAVAILABLE");
      }
      const pairingToken = newPairingToken();
      const expiresAt = now() + CODE_TTL_MS;
      const uri = formatPairingUri({
        endpoints: targets, ...identity, pairingToken, expiresAt: new Date(expiresAt).toISOString(),
      });
      appPairing = { uri, tokenHash: hashToken(pairingToken), expiresAt };
      changed();
    },

    hasAppPairing(tokenHash: string): boolean {
      expireCode();
      return Boolean(appPairing && sameSecret(appPairing.tokenHash, tokenHash));
    },

    appPairing(): { uri: string; expiresAt: number } | null {
      expireCode();
      return appPairing && { uri: appPairing.uri, expiresAt: appPairing.expiresAt };
    },

    /** Resolve a token received inside an app's encrypted channel. */
    authenticateApp(token: string) {
      const hash = hashToken(token);
      if (isPairingToken(token)) {
        expireCode();
        return appPairing && sameSecret(appPairing.tokenHash, hash) ? { pairingTokenHash: hash } : null;
      }
      if (!isDeviceToken(token)) return null;
      pruneExpired();
      for (const device of devices.values()) {
        if (device.kind !== "app" || !sameSecret(device.tokenHash, hash)) continue;
        device.lastActiveAt = now();
        return { id: lanSubject(device.id), label: device.label, roles: device.roles };
      }
      return null;
    },

    pairApp(pairingTokenHash: string, label: string, roles: RacpRole[]): { deviceId: string; token: string } {
      expireCode();
      pruneExpired();
      if (!appPairing || !sameSecret(appPairing.tokenHash, pairingTokenHash)) {
        throw Object.assign(new Error("the pairing code was already used or has expired"), { errorCode: "PAIRING_FAILED" });
      }
      if (devices.size >= MAX_DEVICES) throw Object.assign(new Error("too many paired devices"), { errorCode: "PAIRING_FAILED" });
      const token = newDeviceToken();
      const lastActiveAt = now();
      const device: Device = {
        id: randomUUID(), label: label.slice(0, LABEL_MAX), lastActiveAt, tokenHash: hashToken(token),
        expiresAt: lastActiveAt + APP_TTL_MS, kind: "app", roles: [...roles],
      };
      // Save before the code is spent, without an async gap.
      saveDevices([...devices.values(), device]);
      appPairing = null;
      devices.set(device.id, device);
      changed();
      return { deviceId: lanSubject(device.id), token };
    },

    /** The Host key changes: forget every app that trusted the old one. */
    resetApps(rotateKey = true): void {
      const removed = [...devices.values()].filter(({ kind }) => kind === "app");
      saveDevices([...devices.values()].filter(({ kind }) => kind !== "app"));
      appPairing = null;
      for (const device of removed) {
        devices.delete(device.id);
        closeRacp(device, true);
      }
      if (rotateKey) options.racp?.rotateAppKey();
      changed();
    },

    devices(): LanDevice[] {
      pruneExpired();
      return [...devices.values()].map(({ id, label, lastActiveAt, kind, roles }) => ({ id, label, lastActiveAt, kind, roles: [...roles] }));
    },

    changePassword(verifier: PasswordVerifier) {
      if (!login) throw new LanError(403, "FORBIDDEN");
      login = createPublicLogin(verifier, now);
      // Password rotation invalidates browser sessions; Noise-paired apps authenticate by Host key and device token.
      for (const device of [...devices.values()]) {
        if (device.kind === "app") continue;
        devices.delete(device.id);
        closeRacp(device, true);
      }
      changed();
    },

    setRoles(id: string, roles: RacpRole[]): void {
      pruneExpired();
      const device = devices.get(id);
      if (!device) throw new LanError(404, "NOT_FOUND");
      if (!isRoles(roles)) throw new LanError(400, "INVALID_ARGUMENT");
      saveDevices([...devices.values()].map((entry) => entry === device ? { ...entry, roles } : entry));
      device.roles = [...new Set(roles)];
      closeRacp(device, false);
      changed();
    },

    revoke(id: string): boolean {
      const device = devices.get(id);
      if (!device) return false;
      removeDevice(device);
      return true;
    },
  };
}

export type LanServer = ReturnType<typeof createLanServer>;
