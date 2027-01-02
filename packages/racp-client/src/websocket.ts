import { RACP_WS_SUBPROTOCOL, RacpError } from "@pi-desktop/shared/racp";

import type { ClientTransport, ClientTransportFactory } from "./client.js";

export type WebSocketTransportOptions = {
  url: string;
  connectTimeoutMs?: number;
  /** Defaults to the platform `WebSocket` of browsers and React Native. */
  WebSocket?: typeof WebSocket;
};

/**
 * Transport over the platform `WebSocket`. That API cannot set headers, so the
 * credential is the browser's cookie; Node clients use the header profile in
 * `@pi-desktop/racp`.
 */
export function webSocketTransport(options: WebSocketTransportOptions): ClientTransportFactory {
  return () => new Promise<ClientTransport>((resolve, reject) => {
    const socket = new (options.WebSocket ?? WebSocket)(options.url, [RACP_WS_SUBPROTOCOL]);
    const fail = () => {
      clearTimeout(timer);
      // A refused upgrade is indistinguishable from a network failure here.
      reject(new RacpError("REMOTE_CONNECTION_FAILED", "the WebSocket could not be opened", { retriable: true }));
      socket.close();
    };
    const timer = setTimeout(fail, options.connectTimeoutMs ?? 10_000);
    socket.onerror = fail;
    socket.onclose = fail;
    socket.onopen = () => {
      clearTimeout(timer);
      resolve({
        send: (frame) => socket.send(frame),
        close: (code, reason) => socket.close(code, reason),
        onMessage: (handler) => {
          socket.onmessage = (event) => { if (typeof event.data === "string") handler(event.data); };
        },
        onClose: (handler) => { socket.onclose = (event) => handler({ code: event.code, reason: event.reason }); },
        onError: (handler) => { socket.onerror = () => handler(new Error("WebSocket error")); },
      });
    };
  });
}
