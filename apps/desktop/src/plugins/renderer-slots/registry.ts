/**
 * The renderer-side slot registry (`docs/plugin-plan/slot-contract.html`).
 *
 * A plugin's renderer entry registers components through `pi.slots.register`;
 * this store owns the resulting catalog. It is React-free so logic tests can
 * drive it directly; the React glue lives in `use-slots.tsx`.
 *
 * Additive slots stack in registration order and never clash. Keyed slots
 * (`toolCard` by the plugin's qualified tool name, `blockRenderer` by its
 * language tag, `composerTrigger` by its symbol) refuse a second claim of a
 * key with `PLUGIN_SLOT_DUPLICATE`: the first registration keeps it.
 * `composerTrigger` registers no component, so its entries are kept apart
 * from the component entries outlets render. Every registration comes back as a
 * disposer; the loader holds the disposers of one load and runs them all when
 * the plugin unloads.
 */
import {
  PLUGIN_SLOT_POSITIONS,
  blockRendererLanguageKey,
  composerTriggerKey,
  pluginToolName,
  slotRegistrationRefusal,
  type PluginComponentSlot,
  type PluginComposerTrigger,
  type PluginComposerTriggerRegistration,
  type PluginDisposer,
  type PluginSlotPosition,
  type PluginSlotRegistration,
  type PluginSlotOptions,
  type PluginSlotHandle,
  type PluginRendererSlot,
} from "@pi-desktop/plugin-sdk";
import { PluginRendererError } from "../renderer-error";
import { SlotDemand } from "./demand";

export type SlotEntry = PluginSlotOptions & {
  readonly id: string;
  readonly pluginId: string;
  readonly slot: PluginComponentSlot;
  /**
   * The plugin's function component. Its type admits no call: outlets render
   * it through `slotElement`, as an element that owns its hooks.
   */
  readonly component?: (props: never) => unknown;
  readonly load?: () => Promise<(props: never) => unknown>;
  readonly sequence: number;
  /** Sides a positioned slot occupies, in canonical order; empty otherwise. */
  readonly sides: readonly PluginSlotPosition[];
  /**
   * Keyed slots only: the qualified agent-facing tool name
   * (`pluginToolName`) for `toolCard`, the normalized language tag for
   * `blockRenderer`. Outlets look entries up by what the transcript carries.
   */
  readonly key?: string;
  /** `toolCard` only: the bare tool name the card registered for. */
  readonly toolName?: string;
};

/** A `composerTrigger` registration: the symbol it owns and its provider. */
export type TriggerEntry = {
  readonly id: string;
  readonly sequence: number;
  readonly pluginId: string;
  readonly trigger: PluginComposerTrigger;
  readonly items: PluginComposerTriggerRegistration["items"];
};

export type SlotRegistrySnapshot = {
  /** Bumped on every mutation; the `useSyncExternalStore` change signal. */
  readonly version: number;
  /** Registration order across plugins is the presentation order. */
  readonly entries: readonly SlotEntry[];
  /** At most one per symbol. */
  readonly triggers: readonly TriggerEntry[];
};

type ComponentRegistration = Exclude<PluginSlotRegistration, PluginComposerTriggerRegistration>;

function sidesOf(registration: ComponentRegistration): readonly PluginSlotPosition[] {
  switch (registration.slot) {
    case "userAction":
    case "assistantAction":
    case "composerControl": {
      const wanted: readonly PluginSlotPosition[] =
        registration.positions ?? PLUGIN_SLOT_POSITIONS;
      return PLUGIN_SLOT_POSITIONS.filter((side) => wanted.includes(side));
    }
    default:
      return [];
  }
}

function keyOf(
  pluginId: string,
  registration: ComponentRegistration,
): Pick<SlotEntry, "key" | "toolName"> {
  if (registration.slot === "toolCard") {
    return {
      key: pluginToolName(pluginId, registration.toolName),
      toolName: registration.toolName,
    };
  }
  if (registration.slot === "blockRenderer") {
    return { key: blockRendererLanguageKey(registration.language) };
  }
  return {};
}

const EMPTY: SlotEntry[] = [];
const ALL = "*";
const channel = (slot: PluginRendererSlot, key?: string) => key === undefined ? slot : `${slot}:${key}`;

function deferredComponent(load: (signal: AbortSignal) => Promise<NonNullable<SlotEntry["component"]>>) {
  const controller = new AbortController();
  let work: ReturnType<typeof load> | undefined;
  return {
    cancel: () => controller.abort(),
    resolve: () => work ??= Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return load(controller.signal);
    }).then((component) => {
      controller.signal.throwIfAborted();
      if (typeof component !== "function") throw new TypeError("slot loader must return a component");
      return component;
    }),
  };
}

export class SlotRegistry {
  readonly demand = new SlotDemand();
  private readonly components = new Map<string, SlotEntry>();
  private readonly keyed = new Map<string, SlotEntry>();
  private readonly triggers = new Map<PluginComposerTrigger, TriggerEntry>();
  private readonly groups = new Map<string, Map<string, SlotEntry>>();
  private readonly lists = new Map<string, SlotEntry[]>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly dirty = new Set<string>();
  private depth = 0;
  private version = 0;
  private snapshot?: SlotRegistrySnapshot;
  private triggerList: TriggerEntry[] = [];
  private lastId = 0;

  subscribe = (listener: () => void) => this.listen(ALL, listener);
  subscribeTriggers = (listener: () => void) => this.listen("composerTrigger", listener);
  getTriggers = () => this.triggerList;

  subscribeSlot(slot: PluginRendererSlot, listener: () => void, key?: string): PluginDisposer {
    return this.listen(channel(slot, key), listener);
  }

  private listen(name: string, listener: () => void): PluginDisposer {
    const group = this.listeners.get(name) ?? new Set();
    this.listeners.set(name, group);
    group.add(listener);
    return () => {
      if (group.delete(listener) && !group.size) this.listeners.delete(name);
    };
  }

  getSnapshot = (): SlotRegistrySnapshot => this.snapshot ??= {
    version: this.version, entries: [...this.components.values()], triggers: this.triggerList,
  };

  stats() {
    return {
      ...this.demand.stats(),
      registrations: this.components.size + this.triggers.size,
      listeners: [...this.listeners.values()].reduce((count, group) => count + group.size, 0),
      channels: this.listeners.size,
    };
  }

  batch<Result>(work: () => Result): Result {
    this.depth++;
    try {
      return work();
    } finally {
      this.depth--;
      if (!this.depth) this.flush();
    }
  }

  private flush(): void {
    const pending = new Set<() => void>();
    for (const name of this.dirty) {
      this.listeners.get(name)?.forEach((listener) => pending.add(listener));
    }
    this.dirty.clear();
    for (const notify of pending) notify();
  }

  private changed(name: string): void {
    this.version++;
    this.snapshot = undefined;
    this.dirty.add(ALL);
    this.dirty.add(name);
    if (!this.depth) this.flush();
  }

  private write(entry: SlotEntry, remove = false): void {
    const { id, slot, sides, key } = entry;
    if (remove) this.components.delete(id);
    else this.components.set(id, entry);
    if (key !== undefined) {
      const name = channel(slot, key);
      if (remove) this.keyed.delete(name);
      else this.keyed.set(name, entry);
      this.dirty.add(name);
    }
    for (const name of [slot, ...sides.map((side) => channel(slot, side))]) {
      const group = this.groups.get(name) ?? new Map();
      if (remove) group.delete(id);
      else group.set(id, entry);
      if (group.size) this.groups.set(name, group);
      else this.groups.delete(name);
      this.lists.delete(name);
      this.dirty.add(name);
    }
    this.changed(slot);
  }

  private list(name: string): SlotEntry[] {
    const cached = this.lists.get(name);
    if (cached) return cached;
    const group = this.groups.get(name);
    if (!group) return EMPTY;
    const entries = [...group.values()].sort((left, right) =>
      (left.order ?? 0) - (right.order ?? 0) || left.sequence - right.sequence);
    this.lists.set(name, entries);
    return entries;
  }

  private duplicate(slot: string, key: string, holder: { pluginId: string }): PluginRendererError {
    return new PluginRendererError("PLUGIN_SLOT_DUPLICATE", `${slot} ${JSON.stringify(key)} is already registered by ${holder.pluginId}`);
  }

  /**
   * Accept one registration of `pluginId` or throw a `PluginRendererError`
   * with a `PluginSlotErrorCode`. `ownTools` is the plugin's bare
   * `contributes.agentTools[].name` list. The disposer removes exactly this
   * registration; calling it again does nothing.
   */
  register(pluginId: string, registration: unknown, ownTools: readonly string[]): PluginSlotHandle {
    const refusal = slotRegistrationRefusal(pluginId, registration, ownTools);
    if (refusal) throw new PluginRendererError(refusal.code, refusal.message);
    const accepted = registration as PluginSlotRegistration;
    const sequence = ++this.lastId;
    const id = accepted.id ? `${pluginId}:${accepted.id}` : `slot-${sequence}`;
    if (this.components.has(id) || this.triggerList.some((entry) => entry.id === id)) {
      throw this.duplicate(accepted.slot, id, { pluginId });
    }
    if (accepted.slot === "composerTrigger") return this.registerTrigger(pluginId, accepted, id);
    const keyed = keyOf(pluginId, accepted);
    if (keyed.key !== undefined) {
      const holder = this.entryForKey(accepted.slot, keyed.key);
      if (holder) throw this.duplicate(accepted.slot, keyed.key, holder);
    }
    const lazy = "load" in accepted && accepted.load !== undefined ? deferredComponent(accepted.load) : undefined;
    let entry: SlotEntry = {
      id, sequence,
      pluginId,
      slot: accepted.slot,
      component: accepted.component as SlotEntry["component"],
      load: lazy?.resolve,
      order: accepted.order,
      when: accepted.when && { ...accepted.when },
      visibility: accepted.visibility,
      sides: sidesOf(accepted),
      ...keyed,
    };
    this.write(entry);
    const dispose = () => {
      if (this.components.get(id) !== entry) return;
      this.write(entry, true);
      lazy?.cancel();
    };
    return Object.assign(dispose, {
      update: (options: PluginSlotOptions) => {
        if (this.components.get(id) !== entry) throw new PluginRendererError("PLUGIN_UNLOADED", "registration ended");
        const next = { ...entry, ...options };
        const problem = slotRegistrationRefusal(pluginId, { ...accepted, order: next.order, when: next.when, visibility: next.visibility }, ownTools);
        if (problem) throw new PluginRendererError(problem.code, problem.message);
        entry = { ...entry, order: next.order, when: next.when && { ...next.when }, visibility: next.visibility };
        this.write(entry);
      },
    });
  }

  private registerTrigger(
    pluginId: string,
    registration: PluginComposerTriggerRegistration,
    id: string,
  ): PluginSlotHandle {
    // The refusal check has already accepted the symbol.
    const trigger = composerTriggerKey(registration.trigger) as PluginComposerTrigger;
    const holder = this.triggerFor(trigger);
    if (holder) throw this.duplicate(registration.slot, trigger, holder);
    const entry: TriggerEntry = {
      id,
      sequence: this.lastId,
      pluginId,
      trigger,
      items: registration.items,
    };
    this.triggers.set(trigger, entry);
    this.triggerList = [...this.triggers.values()];
    this.changed("composerTrigger");
    return Object.assign(() => {
      if (this.triggers.get(trigger) !== entry) return;
      this.triggers.delete(trigger);
      this.triggerList = [...this.triggers.values()];
      this.changed("composerTrigger");
    }, { update: () => { throw new PluginRendererError("PLUGIN_SLOT_INVALID_KEY", "trigger options are fixed"); } });
  }

  /** Every registration of a slot, in registration order. */
  entriesFor(slot: PluginComponentSlot): SlotEntry[] {
    return this.list(slot);
  }

  /** A positioned slot's registrations on one side, in registration order. */
  entriesForSide(slot: PluginComponentSlot, side: PluginSlotPosition): SlotEntry[] {
    return this.list(channel(slot, side));
  }

  /** The one registration holding a key: a tool's card, a language's renderer. */
  entryForKey(slot: PluginComponentSlot, key: string): SlotEntry | undefined {
    return this.keyed.get(channel(slot, key));
  }

  /** The plugin owning a composer symbol, if any. */
  triggerFor(trigger: PluginComposerTrigger): TriggerEntry | undefined {
    return this.triggers.get(trigger);
  }
}

/** The app-wide registry the loader registers into and outlets read from. */
export const slotRegistry = new SlotRegistry();
