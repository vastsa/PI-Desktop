/**
 * Who this Host is to its devices: a stable id, and the static key installed
 * apps learn from the pairing QR code (ADR racp-native-secure-channel).
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateNoiseKeyPair, noisePublicKey, type NoiseKeyPair } from "@pi-desktop/racp-client";
import type { EncryptionPort } from "../remote/remote-host-registry";

/** `sealed` tells an OS-encrypted key from one that only file permissions protect. */
type SavedKey = { sealed: boolean; secret: string };
type Saved = { version: 1; hostId: string; appKey?: SavedKey };

const isSavedKey = (value: unknown): value is SavedKey =>
  !!value && typeof value === "object" && typeof (value as SavedKey).sealed === "boolean" && typeof (value as SavedKey).secret === "string";

export function createHostIdentity(dataDir: string, encryption?: EncryptionPort) {
  const path = join(dataDir, "racp-host.json");
  let saved: Saved | null = null;
  let key: NoiseKeyPair | null = null;

  function write(next: Saved): void {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.tmp`, JSON.stringify(next), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
    saved = next;
  }

  function load(): Saved {
    if (saved) return saved;
    try {
      const { hostId, appKey } = JSON.parse(readFileSync(path, "utf8")) as Partial<Saved>;
      if (typeof hostId === "string" && /^host_[0-9a-f-]{36}$/.test(hostId)) {
        return (saved = { version: 1, hostId, ...(isSavedKey(appKey) ? { appKey } : {}) });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    write({ version: 1, hostId: `host_${randomUUID()}` });
    return saved!;
  }

  function createKey(): NoiseKeyPair {
    const next = generateNoiseKeyPair();
    const secret = Buffer.from(next.secretKey).toString("base64");
    const sealed = encryption?.isAvailable() === true;
    write({ ...load(), appKey: { sealed, secret: sealed ? encryption!.encryptString(secret).toString("base64") : secret } });
    return (key = next);
  }

  /** `null` before an app was ever paired. Throws when the OS cannot decrypt the key; it is never replaced silently. */
  function appKey(): NoiseKeyPair | null {
    if (key) return key;
    const stored = load().appKey;
    if (!stored) return null;
    const secret = stored.sealed ? encryption!.decryptString(Buffer.from(stored.secret, "base64")) : stored.secret;
    const secretKey = new Uint8Array(Buffer.from(secret, "base64"));
    return (key = { secretKey, publicKey: noisePublicKey(secretKey) });
  }

  return {
    hostId: () => load().hostId,
    appKey,
    ensureAppKey: () => appKey() ?? createKey(),
    rotateAppKey: createKey,
  };
}
