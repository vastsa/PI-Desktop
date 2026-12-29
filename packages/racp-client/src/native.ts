import { RACP_DEFAULT_LIMITS, RACP_NOISE_SUBPROTOCOL, RacpError } from "@pi-desktop/shared/racp";
import { base64urlnopad } from "./base64.js";
import { RacpClient, type ClientTransport, type ClientTransportFactory } from "./client.js";
import { NoiseInitiator, noisePrologue, type NoiseChannel } from "./noise.js";

const PAIRING_PREFIX = "aiuo://pair#";

/** What a pairing QR code carries. The token is single-use and short-lived. */
export type NativePairing = {
  endpoints: string[];
  hostId: string;
  /** base64url X25519 public key. */
  hostPublicKey: string;
  pairingToken: string;
  expiresAt: string;
};

export function formatPairingUri(pairing: NativePairing): string {
  return PAIRING_PREFIX + base64urlnopad.encode(new TextEncoder().encode(JSON.stringify({ v: 1, ...pairing })));
}

/** Returns `null` for anything that is not a pairing code this client understands. */
export function parsePairingUri(uri: string): NativePairing | null {
  if (!uri.startsWith(PAIRING_PREFIX)) return null;
  try {
    const value = JSON.parse(new TextDecoder().decode(base64urlnopad.decode(uri.slice(PAIRING_PREFIX.length)))) as Record<string, unknown>;
    const { endpoints, hostId, hostPublicKey, pairingToken, expiresAt } = value;
    if (value.v !== 1 || !Array.isArray(endpoints) || endpoints.length === 0 || !endpoints.every((url) => typeof url === "string" && /^wss?:\/\//.test(url)) ||
        typeof hostId !== "string" || typeof hostPublicKey !== "string" || base64urlnopad.decode(hostPublicKey).length !== 32 ||
        typeof pairingToken !== "string" || typeof expiresAt !== "string") return null;
    return { endpoints: endpoints as string[], hostId, hostPublicKey, pairingToken, expiresAt };
  } catch {
    return null;
  }
}

export type NoiseTransportOptions = {
  url: string;
  hostId: string;
  hostPublicKey: string;
  /** Device or pairing token, sent only inside the encrypted channel. */
  token: string;
  connectTimeoutMs?: number;
  WebSocket?: typeof WebSocket;
};

const toBytes = (data: unknown): Uint8Array | null =>
  data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;

/**
 * Encrypted transport for installed apps. A wrong Host key fails the
 * connection for good: there is no plaintext fallback, and the user must pair
 * again (ADR racp-native-secure-channel).
 */
export function noiseTransport(options: NoiseTransportOptions): ClientTransportFactory {
  return () => new Promise<ClientTransport>((resolve, reject) => {
    const socket = new (options.WebSocket ?? WebSocket)(options.url, [RACP_NOISE_SUBPROTOCOL]);
    socket.binaryType = "arraybuffer";
    const initiator = new NoiseInitiator(base64urlnopad.decode(options.hostPublicKey), {
      prologue: noisePrologue(RACP_NOISE_SUBPROTOCOL, options.hostId),
    });
    let channel: NoiseChannel | null = null;
    let onFrame: ((frame: string) => void) | null = null;
    let onClose: ((info: { code: number; reason: string }) => void) | null = null;
    const fail = (error: RacpError) => {
      clearTimeout(timer);
      reject(error);
      socket.close();
    };
    const unreachable = () => fail(new RacpError("REMOTE_CONNECTION_FAILED", "the connection could not be opened", { retriable: true }));
    const timer = setTimeout(unreachable, options.connectTimeoutMs ?? 10_000);
    const send = (frame: string) => { for (const record of channel!.seal(frame)) socket.send(record as Uint8Array<ArrayBuffer>); };
    socket.onopen = () => socket.send(initiator.start() as Uint8Array<ArrayBuffer>);
    socket.onerror = () => { if (!onFrame) unreachable(); };
    socket.onclose = ({ code, reason }) => {
      if (onFrame) return onClose?.({ code, reason });
      if (code === 1008) return fail(new RacpError("REMOTE_AUTH_FAILED", "the Host refused this device", { retriable: false }));
      unreachable();
    };
    socket.onmessage = (event) => {
      const record = toBytes(event.data);
      if (!record) return socket.close(1003, "binary records only");
      if (!channel) {
        try {
          ({ channel } = initiator.finish(record));
        } catch {
          return fail(new RacpError("HOST_AUTH_FAILED", "the Host identity changed; pair again", { retriable: false }));
        }
        return send(JSON.stringify({ token: options.token }));
      }
      let frame: string | null;
      try {
        frame = channel.open(record, RACP_DEFAULT_LIMITS.maxFrameBytes * 2);
      } catch {
        // Tampering or loss inside the channel cannot be repaired.
        return socket.close(1002, "invalid record");
      }
      if (frame === null) return;
      if (onFrame) return onFrame(frame);
      // The first frame only confirms that the Host accepted the token.
      clearTimeout(timer);
      onFrame = () => undefined;
      resolve({
        send,
        close: (code, reason) => socket.close(code, reason),
        onMessage: (handler) => { onFrame = handler; },
        onClose: (handler) => { onClose = handler; },
        onError: () => undefined,
      });
    };
  });
}

export type PairedNativeDevice = { url: string; hostId: string; hostPublicKey: string; deviceId: string; deviceToken: string };

/** Spend a pairing code on the first endpoint that answers. Store the result in secure storage. */
export async function pairNativeDevice(
  pairing: NativePairing, options: { label: string; client: { name: string; version: string }; WebSocket?: typeof WebSocket },
): Promise<PairedNativeDevice> {
  let failure: unknown = new RacpError("REMOTE_CONNECTION_FAILED", "no endpoint answered");
  for (const url of pairing.endpoints) {
    const { hostId, hostPublicKey } = pairing;
    const client = new RacpClient({
      transport: noiseTransport({ url, hostId, hostPublicKey, token: pairing.pairingToken, ...(options.WebSocket ? { WebSocket: options.WebSocket } : {}) }),
      client: options.client,
    });
    try {
      await client.connect();
      const { deviceId, deviceToken } = await client.call("connection/pair", { deviceLabel: options.label });
      return { url, hostId, hostPublicKey, deviceId, deviceToken };
    } catch (error) {
      failure = error;
      // A refusal is final; only an unreachable address is worth another try.
      if (!(error instanceof RacpError) || !error.retriable) throw error;
    } finally {
      await client.close();
    }
  }
  throw failure;
}
