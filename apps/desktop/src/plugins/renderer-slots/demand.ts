import { pluginToolName } from "@pi-desktop/plugin-sdk";
import type { PluginRendererDescriptor } from "@pi-desktop/shared";

type Event = NonNullable<PluginRendererDescriptor["activateOn"]>[number];
type WaitingRenderer = {
  pluginId: string;
  descriptor: PluginRendererDescriptor;
  start: () => Promise<unknown>;
};

export class SlotDemand {
  private readonly listeners = new Set<() => void>();
  private snapshot = new Map<string, () => void>();
  private waiting: WaitingRenderer[] = [];

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): ReadonlyMap<string, () => void> => this.snapshot;

  stats() {
    return { demandListeners: this.listeners.size, waitingRenderers: this.waiting.length, demandKeys: this.snapshot.size };
  }

  withdraw(pluginId: string) {
    if (this.waiting.some((item) => item.pluginId === pluginId)) {
      this.sync(this.waiting.filter((item) => item.pluginId !== pluginId));
    }
  }

  sync(waiting: WaitingRenderer[]) {
    if (waiting.length === this.waiting.length && waiting.every((item, index) => {
      const prior = this.waiting[index];
      return prior.pluginId === item.pluginId && prior.descriptor.generation === item.descriptor.generation &&
        prior.descriptor.entry === item.descriptor.entry;
    })) return;
    this.waiting = waiting;
    const next = new Map<string, () => void>();
    for (const renderer of waiting) {
      let started = false;
      const activate = () => {
        if (started || next !== this.snapshot) return;
        started = true;
        void renderer.start().finally(() => {
          if (this.waiting.includes(renderer)) this.withdraw(renderer.pluginId);
        });
      };
      for (const event of renderer.descriptor.activateOn ?? []) {
        const key = event.slot === "toolCard" ? pluginToolName(renderer.pluginId, event.key) : event.key;
        const name = demandKey(event.slot, key);
        if (!next.has(name)) next.set(name, activate);
      }
    }
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  }
}

export function demandKey(slot: Event["slot"], key: string) {
  return `${slot}:${key}`;
}
