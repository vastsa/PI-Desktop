import type { RuntimeHost } from "../host-client.js";
import { waitForOperation } from "./operation.js";

export type SessionStorage = {
  get(key: string): Promise<unknown | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
};

type StorageOptions = {
  sessionId: string;
  extensionId: string;
  host: Pick<RuntimeHost, "call">;
  signal: AbortSignal;
};

// Snapshot plain JSON before crossing the RPC boundary. Charge every occurrence,
// including shared subtrees, so a compact in-memory graph cannot expand without bound.
function snapshot(value: unknown): unknown {
  let remaining = 256 * 1024;
  function charge(bytes: number) {
    remaining -= bytes;
    if (remaining < 0) throw new RangeError("Extension session storage quota exceeded");
  }
  function copy(item: unknown, depth: number): unknown {
    if (item === null || typeof item === "boolean" || typeof item === "string" ||
      (typeof item === "number" && Number.isFinite(item))) {
      if (typeof item === "string" && item.length > remaining) throw new RangeError("Storage value too large");
      charge(Buffer.byteLength(JSON.stringify(item)));
      return item;
    }
    if (depth === 32 || typeof item !== "object") throw new TypeError("Expected JSON up to 32 levels deep");
    if (Array.isArray(item)) {
      charge(2 + Math.max(0, item.length - 1));
      if (Object.keys(item).length !== item.length) throw new TypeError("Expected dense JSON array");
      return Array.from(item, (entry: unknown) => copy(entry, depth + 1));
    }
    const prototype: unknown = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError("Expected plain JSON object");
    const result: Record<string, unknown> = Object.create(null);
    const keys = Object.keys(item);
    charge(2 + Math.max(0, keys.length - 1));
    for (const key of keys) {
      charge(Buffer.byteLength(JSON.stringify(key)) + 1);
      result[key] = copy((item as Record<string, unknown>)[key], depth + 1);
    }
    return result;
  }
  return copy(value, 0);
}

export function createSessionStorage({ sessionId, extensionId, host, signal }: StorageOptions): SessionStorage {
  async function call(op: "get" | "set" | "delete", key: string, value?: unknown) {
    signal.throwIfAborted();
    if (typeof key !== "string" || !key.trim() || Buffer.byteLength(key) > 128 || /\p{Cc}/u.test(key)) {
      throw new TypeError("Invalid session storage key");
    }
    const payload = op === "set" ? { value: snapshot(value) } : {};
    signal.throwIfAborted();
    const work = host.call<{ value?: unknown }>("session.extensionStorage", {
      sessionId, extensionId, op, key, ...payload,
    });
    return waitForOperation(work, signal);
  }

  return {
    async get(key) { return (await call("get", key)).value; },
    async set(key, value) { await call("set", key, value); },
    async delete(key) { await call("delete", key); },
  };
}
