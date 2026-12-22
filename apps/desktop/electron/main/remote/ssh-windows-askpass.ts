import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { resolve } from "node:path";
import { resolveHostBinary } from "../host-binary.js";
import type { SshAskpassMaterial } from "./ssh-askpass.js";

export async function createWindowsAskpass(password: string): Promise<SshAskpassMaterial> {
  const helper = resolve(resolveHostBinary());
  const pipe = `\\\\.\\pipe\\pi-desktop-askpass-${randomBytes(16).toString("hex")}`;
  const token = randomBytes(32).toString("hex");
  const proof = Buffer.from(token, "ascii");
  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5_000, () => socket.destroy());
    const authenticate = () => {
      const received: Buffer | null = socket.read(proof.length);
      if (!received) return;
      socket.off("readable", authenticate);
      if (received.length !== proof.length || !timingSafeEqual(received, proof)) {
        socket.destroy();
        return;
      }
      socket.end(`${password}\n`);
    };
    socket.on("readable", authenticate);
  });
  server.maxConnections = 16;
  server.listen(pipe);
  await once(server, "listening");
  server.unref();
  return {
    env: {
      SSH_ASKPASS: helper,
      SSH_ASKPASS_REQUIRE: "force",
      DISPLAY: process.env.DISPLAY || ":0",
      PI_DESKTOP_SSH_ASKPASS_PIPE: pipe,
      PI_DESKTOP_SSH_ASKPASS_TOKEN: token,
    },
    async dispose() {
      if (!server.listening) return;
      const closed = once(server, "close");
      server.close();
      for (const socket of clients) socket.destroy();
      await closed;
    },
  };
}
