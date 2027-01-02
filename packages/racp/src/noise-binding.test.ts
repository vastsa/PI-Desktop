import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { NoiseInitiator, base64urlnopad, generateNoiseKeyPair, noisePrologue, noiseTransport } from "@pi-desktop/racp-client";
import { RACP_NOISE_SUBPROTOCOL } from "@pi-desktop/shared/racp";
import { afterEach, expect, it } from "vitest";
import { WebSocket } from "ws";

import { createNoiseAcceptor, type NoiseAcceptorOptions } from "./noise-binding.js";
import { OWNER_TOKEN, harness } from "./test-harness.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

async function listen(options: Partial<NoiseAcceptorOptions> = {}) {
  const h = await harness();
  const key = generateNoiseKeyPair();
  const acceptor = createNoiseAcceptor({
    server: h.server, hostId: "host_test", key, log: () => undefined,
    authenticate: (token) => h.authenticator.authenticate({ authorization: `Bearer ${token}`, urlHasToken: false, connectionId: "c" }),
    ...options,
  });
  const http = createServer().on("upgrade", acceptor.accept).listen(0, "127.0.0.1");
  await once(http, "listening");
  cleanups.push(() => { acceptor.close(); http.close(); });
  const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const open = async () => {
    const socket = new WebSocket(url, [RACP_NOISE_SUBPROTOCOL]);
    socket.on("error", () => undefined);
    await once(socket, "open");
    return socket;
  };
  const connect = (token: string) => noiseTransport({
    url, hostId: "host_test", hostPublicKey: base64urlnopad.encode(key.publicKey), token, WebSocket: WebSocket as never,
  })();
  return { h, key, url, open, connect };
}

const closeCode = async (socket: WebSocket) => (await once(socket, "close"))[0] as number;

it("limits unauthenticated handshakes by count and time without using client slots", async () => {
  const { h, url, open, connect } = await listen({ maxPending: 8, handshakeTimeoutMs: 100 });
  const idle = [await open(), await open()];
  const refused = new WebSocket(url, [RACP_NOISE_SUBPROTOCOL]);
  refused.on("error", () => undefined);
  const [, response] = await once(refused, "unexpected-response");
  expect(response.statusCode).toBe(503);
  expect(h.server.connectionCount()).toBe(0);
  await Promise.all(idle.map((socket) => once(socket, "close")));
  const transport = await connect(OWNER_TOKEN);
  expect(h.server.connectionCount()).toBe(1);
  transport.close();
});

it("closes on a bad handshake, a replayed one, a plaintext frame and a wrong token", async () => {
  const { h, key, open, connect } = await listen();
  const garbage = await open();
  garbage.send(Buffer.alloc(48));
  expect(await closeCode(garbage)).toBe(1008);

  // A recorded first message opens a new channel that its sender cannot use.
  const recorded = new NoiseInitiator(key.publicKey, { prologue: noisePrologue(RACP_NOISE_SUBPROTOCOL, "host_test") }).start();
  const replay = await open();
  replay.send(recorded);
  await once(replay, "message");
  replay.send(Buffer.alloc(64));
  expect(await closeCode(replay)).toBe(1008);

  const text = await open();
  text.send("{}");
  expect(await closeCode(text)).toBe(1003);

  await expect(connect("pdt1.wrong")).rejects.toMatchObject({ code: "REMOTE_AUTH_FAILED", retriable: false });
  expect(h.server.connectionCount()).toBe(0);
});
