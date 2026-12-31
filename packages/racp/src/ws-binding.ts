import type { IncomingMessage } from "node:http";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";

import { RACP_WS_PATH, RACP_WS_SUBPROTOCOL } from "@pi-desktop/shared";
import { WebSocket, WebSocketServer } from "ws";

import { isLoopbackAddress, type ConnectionAuth, type DeviceTokenAuthenticator } from "./auth.js";
import type { ClientTransport, ClientTransportFactory, NoiseKeyPair } from "@pi-desktop/racp-client";
import { createNoiseAcceptor, offersNoise } from "./noise-binding.js";
import type { RacpServer, ServerConnectionTransport } from "./server.js";

export type WsBindingOptions = {
  server: RacpServer;
  authenticator: DeviceTokenAuthenticator;
  /** A non-loopback bind needs `noise`; its peers may use nothing else (security §5.1). */
  host?: string;
  /** Serves the encrypted subprotocol with this Host key. */
  noise?: { hostId: string; key: NoiseKeyPair };
  port: number;
  log: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
  heartbeatMs?: number;
};

export type WsBinding = {
  address: { host: string; port: number };
  close(): Promise<void>;
};

function wsTransport(socket: WebSocket): ServerConnectionTransport {
  return {
    send: (frame) => socket.send(frame),
    close: (code, reason) => socket.close(code, reason),
    bufferedBytes: () => socket.bufferedAmount,
    onMessage: (handler) => {
      socket.on("message", (data, isBinary) => {
        if (isBinary) {
          socket.close(1003, "binary frames are not accepted");
          return;
        }
        const text = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.concat(data as Buffer[]).toString("utf8");
        handler(text, Buffer.byteLength(text, "utf8"));
      });
    },
    onClose: (handler) => {
      socket.once("close", handler);
      socket.once("error", () => handler());
    },
  };
}

/** Silent intervals before a peer is dropped; on a slow link a pong queues behind data. */
const MISSED_HEARTBEATS = 2;

/** Drop a peer that stops answering pings (spec §11.1). Any frame proves it alive. */
export function watchHeartbeat(ws: WebSocket, intervalMs = 30_000): void {
  let missed = 0;
  const alive = () => { missed = 0; };
  ws.on("pong", alive);
  ws.on("message", alive);
  const heartbeat = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (missed >= MISSED_HEARTBEATS) return ws.terminate();
    missed += 1;
    ws.ping();
  }, intervalMs);
  heartbeat.unref?.();
  ws.once("close", () => clearInterval(heartbeat));
}

/**
 * Completes authenticated upgrades and serves them. Listeners decide who may
 * connect; this owns the subprotocol, the heartbeat and socket teardown.
 */
export function createRacpSocketAcceptor(options: {
  server: RacpServer; log: WsBindingOptions["log"]; heartbeatMs?: number;
  /** Compress larger frames for clients on a wireless or public link. */
  compress?: boolean;
}) {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: options.compress ? { threshold: 1024 } : false,
    // Bounds what is buffered before the server can answer `PAYLOAD_TOO_LARGE`.
    maxPayload: options.server.limits.maxFrameBytes * 2,
    handleProtocols: (protocols) => (protocols.has(RACP_WS_SUBPROTOCOL) ? RACP_WS_SUBPROTOCOL : false),
  });
  const sockets = new Set<WebSocket>();
  return {
    accept(request: IncomingMessage, socket: Duplex, head: Buffer, auth: ConnectionAuth): void {
      wss.handleUpgrade(request, socket, head, (ws) => {
        sockets.add(ws);
        ws.once("close", () => sockets.delete(ws));
        if (!options.server.accept(auth, wsTransport(ws))) return;
        watchHeartbeat(ws, options.heartbeatMs);
      });
    },
    close(): void {
      for (const ws of sockets) ws.terminate();
      wss.close();
    },
  };
}

/** Refuse an upgrade before any protocol data. */
export function refuseUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

/** Whether a URL tries to carry a credential, which is never accepted (security §3.1). */
export function urlCarriesCredential(url: URL): boolean {
  return [...url.searchParams.keys()].some((key) => /token|auth/i.test(key));
}

/**
 * Bind the RACP server to a loopback WebSocket listener (spec §11.1). The
 * upgrade request carries the bearer credential; a token in the URL, a
 * non-loopback peer, a wrong path, or a missing subprotocol is refused
 * before any RPC runs.
 */
export async function bindRacpWebSocket(options: WsBindingOptions): Promise<WsBinding> {
  const host = options.host ?? "127.0.0.1";
  if (!isLoopbackAddress(host) && !options.noise) {
    throw Object.assign(new Error("a non-loopback bind needs the encrypted channel"), {
      errorCode: "INVALID_ARGUMENT",
    });
  }
  const http: Server = createServer((_request, response) => {
    response.statusCode = 426;
    response.setHeader("Upgrade", "websocket");
    response.end("RACP-WS endpoint");
  });
  const acceptor = createRacpSocketAcceptor(options);
  const encrypted = options.noise && createNoiseAcceptor({
    ...options.noise, server: options.server, log: options.log, heartbeatMs: options.heartbeatMs,
    authenticate: (token) => options.authenticator.authenticate({ authorization: `Bearer ${token}`, urlHasToken: false, connectionId: "pending" }),
  });

  http.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const reject = (status: number, reason: string) => {
        options.log("warn", "racp upgrade refused", { reason, peer: request.socket.remoteAddress });
        refuseUpgrade(socket, status, reason);
      };
      if (url.pathname !== RACP_WS_PATH) return reject(404, "Not Found");
      if (encrypted && offersNoise(request)) {
        if (urlCarriesCredential(url) || request.headers.authorization !== undefined) return reject(403, "Forbidden");
        return encrypted.accept(request, socket, head);
      }
      if (!isLoopbackAddress(request.socket.remoteAddress)) return reject(403, "Forbidden");
      const urlHasToken = urlCarriesCredential(url);
      const auth = await options.authenticator.authenticate({
        authorization: request.headers.authorization,
        urlHasToken,
        connectionId: "pending",
      });
      if (!auth) return reject(401, "Unauthorized");
      acceptor.accept(request, socket, head, auth);
    })().catch((error) => {
      options.log("error", "racp upgrade failed", { error: String(error) });
      socket.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(options.port, host, () => {
      http.off("error", reject);
      resolve();
    });
  });
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : options.port;
  options.log("info", "racp listening", { host, port });
  return {
    address: { host, port },
    close: async () => {
      acceptor.close();
      encrypted?.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

export type WsClientOptions = {
  url: string;
  token: string;
  connectTimeoutMs?: number;
};

/** A `ws`-backed client transport for the header profile. */
export function wsClientTransport(options: WsClientOptions): ClientTransportFactory {
  return () =>
    new Promise<ClientTransport>((resolve, reject) => {
      const url = new URL(options.url);
      if (url.protocol !== "ws:" && url.protocol !== "wss:") {
        reject(Object.assign(new Error("RACP endpoint must be ws:// or wss://"), { errorCode: "REMOTE_CONNECTION_FAILED" }));
        return;
      }
      if (url.protocol === "ws:" && !isLoopbackAddress(url.hostname) && url.hostname !== "localhost") {
        reject(Object.assign(new Error("plain ws:// is accepted only on loopback"), { errorCode: "REMOTE_CONNECTION_FAILED" }));
        return;
      }
      const socket = new WebSocket(url, [RACP_WS_SUBPROTOCOL], {
        headers: { Authorization: `Bearer ${options.token}` },
        handshakeTimeout: options.connectTimeoutMs ?? 10_000,
      });
      let settled = false;
      socket.once("open", () => {
        settled = true;
        resolve({
          send: (frame) => socket.send(frame),
          close: (code, reason) => socket.close(code ?? 1000, reason),
          onMessage: (handler) => {
            socket.on("message", (data, isBinary) => {
              if (isBinary) return;
              handler(typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.concat(data as Buffer[]).toString("utf8"));
            });
          },
          onClose: (handler) => socket.once("close", (code, reason) => handler({ code, reason: reason.toString() })),
          onError: (handler) => socket.on("error", handler),
        });
      });
      socket.once("error", (error) => {
        if (settled) return;
        settled = true;
        reject(Object.assign(new Error(error.message), { errorCode: "REMOTE_CONNECTION_FAILED" }));
      });
      socket.once("unexpected-response", (_request, response) => {
        if (settled) return;
        settled = true;
        const code = response.statusCode === 401 || response.statusCode === 403 ? "REMOTE_AUTH_FAILED" : "REMOTE_CONNECTION_FAILED";
        reject(Object.assign(new Error(`upgrade refused: ${response.statusCode}`), { errorCode: code }));
        socket.terminate();
      });
    });
}
