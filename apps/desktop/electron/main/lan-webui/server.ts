import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { hashToken, isDeviceToken, isPairingToken, newDeviceToken, newPairingToken, offersNoise, refuseUpgrade, urlCarriesCredential } from "@pi-desktop/racp";
import { formatPairingUri } from "@pi-desktop/racp-client";
import { RACP_WS_PATH, mayApprove, type LanDevice, type RacpRole } from "@pi-desktop/shared";
import { isLanMultipartContentType, MAX_MULTIPART_BYTES, readLanAttachmentPrompt, readRequestBytes, UPLOAD_MESSAGE_ID } from "./multipart";
import { sendOriginErrorPage } from "./origin-error";
import { LanError, type LanChange, type LanRequest } from "./ports";
import { clientAddress, createPublicLogin, isProxyRequest, type PasswordVerifier } from "./public-auth";
import { LABEL_MAX, MAX_DEVICES, isRoles, savedDevice, type AppPairing, type LanPairedDevice } from "./state";
import { lanSubject } from "./tool-approvals";

export type LanAsset = { type: string; body: string | Uint8Array };
export type LanServerHandler = {
  handle(request: LanRequest, key: string | null): Promise<unknown>;
  subscribe(listener: (change: LanChange) => void): () => void;
  mayReveal(sessionId: string): Promise<boolean>;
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
const MAX_BODY = 300 * 1024;
const MAX_IDEMPOTENT = 200;
const MAX_CONCURRENT_UPLOADS = 2;
const HEARTBEAT_MS = 25_000;
const SESSION_COOKIE = "pi_lan";
const PUBLIC_COOKIE = "__Host-pi_web";
/** Some browsers do not let `'self'` cover WebSockets, so the serving host is named. */
const csp = (socketOrigin: string) =>
  `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self' ${socketOrigin}; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

type Device = LanPairedDevice & {
  authority?: string;
  streams: Set<ServerResponse>;
  idempotent: Map<string, { fingerprint: string; result: Promise<unknown> }>;
};

const secret = () => randomBytes(32).toString("base64url");
const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
// An open page keeps its CSRF token across restart without persisting a second secret.
const csrfFor = (token: string) => createHmac("sha256", token).update("pi-lan-csrf-v1").digest("base64url");
const liveDevice = (paired: LanPairedDevice): Device => ({
  ...paired,
  streams: new Set(),
  idempotent: new Map(),
});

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

async function readBody(request: IncomingMessage, limit = MAX_BODY): Promise<Record<string, unknown>> {
  const bytes = await readRequestBytes(request, limit);
  if (!bytes.length) return {};
  if (!String(request.headers["content-type"] ?? "").startsWith("application/json")) {
    throw new LanError(415, "UNSUPPORTED_MEDIA_TYPE");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new LanError(400, "INVALID_ARGUMENT");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new LanError(400, "INVALID_ARGUMENT");
  return parsed as Record<string, unknown>;
}

export function createLanServer(options: {
  handler: LanServerHandler;
  assets: ReadonlyMap<string, LanAsset>;
  onChange?: () => void;
  now?: () => number;
  racp?: RacpEdge;
} & (
  | { publicVerifier: PasswordVerifier; pairings?: never }
  | { publicVerifier?: never; pairings?: { devices: readonly LanPairedDevice[]; save: (devices: LanPairedDevice[]) => void } }
)) {
  const now = options.now ?? Date.now;
  let login = options.publicVerifier ? createPublicLogin(options.publicVerifier, now) : null;
  const sessionCookie = login ? PUBLIC_COOKIE : SESSION_COOKIE;
  let server: Server | null = null;
  let host = "";
  let uploadsInFlight = 0;
  let code: { value: string; expiresAt: number; attempts: number } | null = null;
  let appPairing: AppPairing | null = null;
  const devices = new Map<string, Device>();
  for (const paired of options.pairings?.devices ?? []) {
    if (paired.expiresAt > now()) devices.set(paired.id, liveDevice(paired));
  }
  const sockets = new Set<Socket>();
  let unsubscribe: (() => void) | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;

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

  function requireDevice(device: Device) {
    if (devices.get(device.id) !== device || device.expiresAt <= now()) throw new LanError(401, "UNAUTHORIZED");
  }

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

  function closeStreams(device: Device) {
    for (const stream of device.streams) stream.end(login ? "event: revoked\ndata: {}\n\n" : "");
    device.streams.clear();
  }

  function pruneExpired() {
    const time = now();
    for (const device of devices.values()) {
      if (device.expiresAt > time) continue;
      devices.delete(device.id);
      closeStreams(device);
      closeRacp(device, true);
    }
  }

  function saveDevices(next: Iterable<LanPairedDevice>) {
    options.pairings?.save(Array.from(next, savedDevice));
  }

  function removeDevice(device: Device) {
    saveDevices([...devices.values()].filter(({ id }) => id !== device.id));
    devices.delete(device.id);
    closeStreams(device);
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
    const body = await readBody(request, authenticate ? 4096 : MAX_BODY);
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
    const device = liveDevice({
      id: randomUUID(), label, lastActiveAt, tokenHash: tokenHash(token), expiresAt: lastActiveAt + ttl * 1000,
      // Product decision (D696): a new device gets full control; Desktop can lower it.
      kind: "browser", roles: ["owner"],
    });
    if (authenticate) device.authority = request.headers.host?.toLowerCase();
    saveDevices([...devices.values(), device]);
    code = null;
    devices.set(device.id, device);
    changed();
    sendJson(response, 200, { state: "paired" }, { "Set-Cookie": cookie(sessionCookie, token, ttl) });
  }

  function events(device: Device, request: IncomingMessage, response: ServerResponse, sessionFilter: string | null) {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Content-Type-Options": "nosniff",
    });
    response.write(": open\n\n");
    device.streams.add(response);
    const remove = () => device.streams.delete(response);
    request.on("close", remove);
    response.on("close", remove);
    (response as ServerResponse & { lanSession?: string | null }).lanSession = sessionFilter;
  }

  async function broadcast(change: LanChange) {
    if (![...devices.values()].some((device) => device.streams.size)) return;
    const reveal = change.sessionId && await options.handler.mayReveal(change.sessionId).catch(() => false);
    pruneExpired();
    const data = reveal ? { sessionId: change.sessionId } : {};
    for (const device of devices.values()) {
      for (const stream of device.streams) {
        const filter = (stream as ServerResponse & { lanSession?: string | null }).lanSession ?? null;
        if (filter && change.sessionId !== filter) continue;
        if (filter && !reveal) continue;
        stream.write(`event: change\ndata: ${JSON.stringify(data)}\n\n`);
      }
    }
  }

  async function api(request: IncomingMessage, response: ServerResponse, url: URL) {
    const paired = deviceFor(request);
    if (!paired) throw new LanError(401, "UNAUTHORIZED");
    const { device, token } = paired;
    device.lastActiveAt = now();
    const method = request.method === "POST" ? "POST" : "GET";
    if ((url.pathname === "/session" || url.pathname === "/v1/me") && method === "GET") {
      // Compatibility metadata for already-open browser tabs; not per-device grants.
      const access = { deviceId: device.id, projectScope: "all-local", temporary: true, chat: true, organize: true };
      return sendJson(response, 200, { csrf: csrfFor(token), access, label: device.label });
    }
    if (method === "POST") {
      const csrf = String(request.headers["x-csrf-token"] ?? "");
      if (!sameSecret(csrfFor(token), csrf)) throw new LanError(403, "CSRF");
    }
    const signingOut = url.pathname === "/logout" || url.pathname === "/v1/logout";
    if (method === "POST" && !signingOut && !device.roles.some((role) => role === "controller" || role === "owner")) throw new LanError(403, "FORBIDDEN");
    if (signingOut && method === "POST") {
      removeDevice(device);
      return sendJson(response, 200, { ok: true }, { "Set-Cookie": cookie(sessionCookie, "", 0) });
    }
    if (method === "GET" && url.pathname === "/v1/events") return events(device, request, response, null);
    const sessionEvents = /^\/v1\/sessions\/([^/]+)\/events$/.exec(url.pathname);
    if (method === "GET" && sessionEvents) {
      const sessionId = decodeURIComponent(sessionEvents[1]!);
      if (!(await options.handler.mayReveal(sessionId))) throw new LanError(404, "NOT_FOUND");
      requireDevice(device);
      return events(device, request, response, sessionId);
    }
    const rawKey = request.headers["idempotency-key"];
    const key = typeof rawKey === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(rawKey) ? rawKey : null;
    const contentType = request.headers["content-type"] ?? "";
    const multipart = method === "POST" && isLanMultipartContentType(contentType);
    if (multipart) {
      if (!/^\/v1\/sessions\/[^/]+\/turns$/.test(url.pathname)) throw new LanError(415, "UNSUPPORTED_MEDIA_TYPE");
      if (!key || !UPLOAD_MESSAGE_ID.test(key)) throw new LanError(400, "INVALID_ARGUMENT");
      if (uploadsInFlight >= MAX_CONCURRENT_UPLOADS) throw new LanError(429, "UPLOAD_BUSY");
      uploadsInFlight++;
    }
    try {
      const upload = multipart ? await readLanAttachmentPrompt(request, contentType) : null;
      const body = upload?.body ?? (method === "POST" ? await readBody(request) : {});
      requireDevice(device);
      const lanRequest: LanRequest = {
        method, path: url.pathname, query: url.searchParams, body, deviceId: device.id,
        ...(upload ? { files: upload.files } : {}),
        requireActive() {
          requireDevice(device);
          if (response.destroyed) throw new LanError(409, "UPLOAD_CANCELED");
        },
        canApproveTools() {
          requireDevice(device);
          return mayApprove(device.roles) && !response.destroyed;
        },
      };
      const result = method === "POST" && key
        ? idempotentMutation(device, lanRequest, key, upload?.fingerprint)
        : options.handler.handle(lanRequest, null);
      const value = await result;
      requireDevice(device);
      sendJson(response, 200, value);
    } finally {
      if (multipart) uploadsInFlight--;
    }
  }

  function idempotentMutation(device: Device, request: LanRequest, key: string, uploadFingerprint?: string) {
    const cacheKey = `${request.path}:${key}`;
    const remembered = device.idempotent.get(cacheKey);
    const fingerprint = uploadFingerprint !== undefined
      ? `upload:${uploadFingerprint}`
      : `json:${createHash("sha256").update(JSON.stringify(request.body)).digest("base64url")}`;
    if (remembered) {
      if (remembered.fingerprint !== fingerprint) throw new LanError(409, "CONFLICT");
      return remembered.result;
    }
    const result = options.handler.handle(request, key);
    device.idempotent.set(cacheKey, { fingerprint, result });
    result.catch(() => {
      if (device.idempotent.get(cacheKey)?.result === result) device.idempotent.delete(cacheKey);
    });
    while (device.idempotent.size > MAX_IDEMPOTENT) {
      const oldest = device.idempotent.keys().next().value;
      if (oldest === undefined) break;
      device.idempotent.delete(oldest);
    }
    return result;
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
      const asset = options.assets.get(url.pathname === "/" ? "/index.html" : url.pathname);
      if (asset) {
        response.writeHead(200, {
          "Content-Type": asset.type,
          "Cache-Control": "no-cache",
          "Content-Security-Policy": csp(`${login ? "wss" : "ws"}://${request.headers.host}`),
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        response.end(asset.body);
        return;
      }
    }
    if (login && (url.pathname === "/session" || url.pathname === "/v1/me")) response.setHeader("X-PI-WebUI-Auth", "password");
    if (url.pathname === (login ? "/login" : "/pair") && request.method === "POST") return enroll(request, response);
    // Older pages poll this route after pairing. It only checks the live cookie now.
    if (url.pathname === "/pair/status" && request.method === "GET") {
      if (!deviceFor(request)) throw new LanError(401, "UNAUTHORIZED");
      return sendJson(response, 200, { state: "paired" });
    }
    if (url.pathname === "/session" || url.pathname === "/logout" || url.pathname.startsWith("/v1/")) return api(request, response, url);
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
          const bound = isLanMultipartContentType(request.headers["content-type"] ?? "") ? MAX_MULTIPART_BYTES : MAX_BODY;
          // Node discards a bounded unread body after the response. Closing
          // first can turn a valid 401/403 into EPIPE for a client still writing.
          const canDrain = request.complete || (Number.isSafeInteger(length) && length >= 0 && length <= bound);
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
      unsubscribe = options.handler.subscribe((change) => void broadcast(change));
      heartbeat = setInterval(() => {
        pruneExpired();
        for (const device of devices.values()) for (const stream of device.streams) stream.write(": ping\n\n");
      }, HEARTBEAT_MS);
      heartbeat.unref?.();
      return { address, port: boundPort };
    },

    /** Close the listener and discard runtime state; the service owns durable intent. */
    async stop(): Promise<void> {
      const current = server;
      server = null;
      unsubscribe?.();
      unsubscribe = null;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      for (const device of devices.values()) {
        closeStreams(device);
        closeRacp(device, false);
      }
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

    issueAppPairing(): void {
      if (login) throw new LanError(403, "FORBIDDEN");
      if (!server || !options.racp) throw new LanError(409, "NOT_RUNNING");
      let identity: ReturnType<RacpEdge["appIdentity"]>;
      try {
        identity = options.racp.appIdentity();
      } catch {
        throw new LanError(500, "APP_KEY_UNAVAILABLE");
      }
      const pairingToken = newPairingToken();
      const expiresAt = now() + CODE_TTL_MS;
      const uri = formatPairingUri({
        endpoints: [`ws://${host}${RACP_WS_PATH}`], ...identity, pairingToken, expiresAt: new Date(expiresAt).toISOString(),
      });
      appPairing = { uri, tokenHash: hashToken(pairingToken), expiresAt };
      changed();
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
      const device = liveDevice({
        id: randomUUID(), label: label.slice(0, LABEL_MAX), lastActiveAt, tokenHash: hashToken(token),
        expiresAt: lastActiveAt + APP_TTL_MS, kind: "app", roles: [...roles],
      });
      // Save before the code is spent, without an async gap.
      saveDevices([...devices.values(), device]);
      appPairing = null;
      devices.set(device.id, device);
      changed();
      return { deviceId: lanSubject(device.id), token };
    },

    /** The Host key changes: forget every app that trusted the old one. */
    resetApps(): void {
      const removed = [...devices.values()].filter(({ kind }) => kind === "app");
      saveDevices([...devices.values()].filter(({ kind }) => kind !== "app"));
      appPairing = null;
      for (const device of removed) {
        devices.delete(device.id);
        closeRacp(device, true);
      }
      options.racp?.rotateAppKey();
      changed();
    },

    devices(): LanDevice[] {
      pruneExpired();
      return [...devices.values()].map(({ id, label, lastActiveAt, kind, roles }) => ({ id, label, lastActiveAt, kind, roles: [...roles] }));
    },

    changePassword(verifier: PasswordVerifier) {
      if (!login) throw new LanError(403, "FORBIDDEN");
      login = createPublicLogin(verifier, now);
      for (const device of devices.values()) {
        closeStreams(device);
        closeRacp(device, true);
      }
      devices.clear();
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
      void broadcast({});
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
