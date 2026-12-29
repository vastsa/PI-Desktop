import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { noisePrologue, respondNoise, type NoiseChannel, type NoiseKeyPair } from "@pi-desktop/racp-client";
import { RACP_NOISE_SUBPROTOCOL } from "@pi-desktop/shared/racp";
import { WebSocket, WebSocketServer } from "ws";

import type { ConnectionAuth } from "./auth.js";
import type { RacpServer } from "./server.js";
import { refuseUpgrade, watchHeartbeat, type WsBindingOptions } from "./ws-binding.js";

const MAX_AUTH_BYTES = 4_096;
const MAX_RECORD_BYTES = 65_535;

export type NoiseAcceptorOptions = {
  server: RacpServer;
  hostId: string;
  key: NoiseKeyPair;
  /** Resolves a device or pairing token received inside the channel. */
  authenticate(token: string): Promise<ConnectionAuth | null>;
  log: WsBindingOptions["log"];
  handshakeTimeoutMs?: number;
  /** Unauthenticated sockets at once; they never use the client allowance. */
  maxPending?: number;
  heartbeatMs?: number;
};

/** Whether an upgrade asks for the encrypted native subprotocol. */
export function offersNoise(request: IncomingMessage): boolean {
  return (request.headers["sec-websocket-protocol"] ?? "").split(",").some((name) => name.trim() === RACP_NOISE_SUBPROTOCOL);
}

/**
 * Serves installed apps on networks without certificates (ADR
 * racp-native-secure-channel). The Host proves its key first, then the client
 * sends its token as the first encrypted frame.
 */
export function createNoiseAcceptor(options: NoiseAcceptorOptions) {
  const prologue = noisePrologue(RACP_NOISE_SUBPROTOCOL, options.hostId);
  const maxPending = options.maxPending ?? 32;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_RECORD_BYTES,
    handleProtocols: (protocols) => (protocols.has(RACP_NOISE_SUBPROTOCOL) ? RACP_NOISE_SUBPROTOCOL : false),
  });
  const sockets = new Set<WebSocket>();
  const pending = new Map<WebSocket, string>();

  function serve(ws: WebSocket, peer: string): void {
    sockets.add(ws);
    pending.set(ws, peer);
    let channel: NoiseChannel | null = null;
    let authenticating = false;
    let receive: ((frame: string, byteLength: number) => void) | null = null;
    const deadline = setTimeout(() => ws.terminate(), options.handshakeTimeoutMs ?? 10_000);
    deadline.unref?.();
    const settle = () => { clearTimeout(deadline); pending.delete(ws); };
    const refuse = (reason: string) => {
      settle();
      options.log("warn", "racp noise connection refused", { reason, peer });
      ws.close(1008, "REMOTE_AUTH_FAILED");
    };
    ws.once("close", () => { settle(); sockets.delete(ws); });
    ws.on("error", () => ws.terminate());

    const authenticated = (auth: ConnectionAuth) => {
      settle();
      const live = channel!;
      const send = (frame: string) => { for (const record of live.seal(frame)) ws.send(record); };
      send("{}");
      const connection = options.server.accept(auth, {
        send,
        close: (code, reason) => ws.close(code, reason),
        bufferedBytes: () => ws.bufferedAmount,
        onMessage: (handler) => { receive = handler; },
        onClose: (handler) => { ws.once("close", handler); },
      });
      if (connection) watchHeartbeat(ws, options.heartbeatMs);
    };

    ws.on("message", (data, isBinary) => {
      if (!isBinary || !Buffer.isBuffer(data)) return ws.close(1003, "binary records only");
      if (!channel) {
        try {
          const answer = respondNoise(data, options.key, { prologue });
          channel = answer.channel;
          ws.send(answer.reply);
        } catch {
          refuse("handshake");
        }
        return;
      }
      let frame: string | null;
      try {
        frame = channel.open(data, receive ? options.server.limits.maxFrameBytes * 2 : MAX_AUTH_BYTES);
      } catch {
        return receive ? ws.close(1002, "invalid record") : refuse("record");
      }
      if (frame === null) return;
      if (receive) return receive(frame, Buffer.byteLength(frame, "utf8"));
      if (authenticating) return refuse("early frame");
      authenticating = true;
      let token: unknown;
      try {
        ({ token } = JSON.parse(frame) as { token?: unknown });
      } catch {
        return refuse("credential");
      }
      if (typeof token !== "string") return refuse("credential");
      void options.authenticate(token).then((auth) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (auth) authenticated(auth);
        else refuse("credential");
      }, (error: unknown) => {
        options.log("error", "racp noise authentication failed", { error: String(error) });
        ws.terminate();
      });
    });
  }

  return {
    accept(request: IncomingMessage, socket: Duplex, head: Buffer): void {
      const peer = request.socket.remoteAddress ?? "";
      const fromPeer = [...pending.values()].filter((address) => address === peer).length;
      // One address cannot use up every handshake slot.
      if (pending.size >= maxPending || fromPeer >= Math.ceil(maxPending / 4)) return refuseUpgrade(socket, 503, "Service Unavailable");
      wss.handleUpgrade(request, socket, head, (ws) => serve(ws, peer));
    },
    close(): void {
      for (const ws of sockets) ws.terminate();
      wss.close();
    },
  };
}
