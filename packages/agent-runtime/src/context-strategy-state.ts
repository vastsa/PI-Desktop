import type { ContextStrategyContext } from "@pi-desktop/plugin-sdk";
import type { RuntimeHost } from "./host-client.js";
import { estimateText } from "./context-plan.js";

type Snapshot = { history: string; revision: string; values: Record<string, string> };
export type StagedStrategyState = Omit<Snapshot, "values"> & {
  pluginId: string; strategyId: string; values?: Snapshot["values"];
};

export async function strategyContext(
  host: RuntimeHost, owner: { sessionId: string; pluginId: string; strategyId: string }, signal: AbortSignal,
) {
  signal.throwIfAborted();
  const snapshot = await host.call<Snapshot>("contextStrategy.read", owner);
  signal.throwIfAborted();
  let dirty = false;
  let pageCount = 0;
  let sealed = false;
  function check() {
    signal.throwIfAborted();
    if (sealed) throw new Error("Context strategy operation has ended");
  }
  function read(key: string) {
    check();
    if (typeof key !== "string" || !key || Buffer.byteLength(key) > 128) throw new Error("Invalid context state key");
    return snapshot.values;
  }
  const context: ContextStrategyContext = {
    signal, estimate: estimateText,
    state: {
      async get(key) {
        const values = read(key);
        return Object.hasOwn(values, key) ? values[key] : undefined;
      },
      async set(key, value) {
        const values = read(key);
        if (value === undefined) delete values[key];
        else {
          if (typeof value !== "string" || Buffer.byteLength(value) > 256 * 1024) throw new Error("Invalid context state value");
          Object.defineProperty(values, key, { value, writable: true, enumerable: true, configurable: true });
        }
        dirty = true;
        if (Object.keys(values).length > 128 || Buffer.byteLength(JSON.stringify(values)) > 256 * 1024) {
          throw new Error("Context state quota exceeded");
        }
      },
    },
    history: {
      async read(beforeItemId) {
        check();
        if (++pageCount > 8 || (beforeItemId !== undefined && typeof beforeItemId !== "string")) {
          throw new Error("Invalid context history page");
        }
        const page = await host.call<Awaited<ReturnType<ContextStrategyContext["history"]["read"]>>>(
          "contextStrategy.history", { ...owner, beforeItemId },
        );
        check();
        return page;
      },
    },
  };
  return {
    context,
    stage(): StagedStrategyState {
      check();
      sealed = true;
      return {
        pluginId: owner.pluginId, strategyId: owner.strategyId,
        history: snapshot.history, revision: snapshot.revision,
        ...(dirty ? { values: snapshot.values } : {}),
      };
    },
  };
}
