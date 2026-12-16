/**
 * React glue over the slot registry: subscriptions, the per-registration
 * error boundary that realizes 出错隔离 (a throwing component collapses only
 * its own region), and the mount element plugin styles are scoped to.
 */
import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  type FunctionComponent,
  type ReactElement,
  type ReactNode,
  createContext,
  createElement,
  useContext,
  useSyncExternalStore,
} from "react";
import type { PluginComponentSlot, PluginSlotMessage, PluginSlotPosition } from "@pi-desktop/plugin-sdk";
import { slotRegistry, type SlotEntry } from "./registry";
import { PaneVisibility, VisibleSlot } from "./visibility";
import { demandKey } from "./demand";

const lazyComponents = new WeakMap<NonNullable<SlotEntry["load"]>, ReturnType<typeof lazy<FunctionComponent>>>();
const EMPTY: SlotEntry[] = [];
const idle = () => () => {};
const entryExtras = createContext<SlotEntry[] | null>(null);
const actionSides = () => ({ left: createContext<SlotEntry[] | null>(null), right: createContext<SlotEntry[] | null>(null) });
const actionSlots = { userAction: actionSides(), assistantAction: actionSides() };
const hasMessageSlots = {
  userAction: createContext<boolean | null>(null),
  assistantAction: createContext<boolean | null>(null),
  entryExtra: createContext<boolean | null>(null),
};
const keyedSlots = { toolCard: createContext(true), blockRenderer: createContext(true) };
const DemandContext = createContext<ReadonlyMap<string, () => void> | null | undefined>(undefined);

export function useHasMessageEntries(slot: keyof typeof hasMessageSlots) {
  return useContext(hasMessageSlots[slot]) ?? slotRegistry.entriesFor(slot).length > 0;
}

export function useActionEntries(slot: keyof typeof actionSlots, side: PluginSlotPosition) {
  return useContext(actionSlots[slot][side]) ?? slotRegistry.entriesForSide(slot, side);
}

export function useEntryExtras() {
  return useContext(entryExtras) ?? slotRegistry.entriesFor("entryExtra");
}

export function matchedEntries(entries: SlotEntry[], message: PluginSlotMessage, sessionId: string, hasAttachments: boolean) {
  let hasCode: boolean | undefined;
  return entries.filter((entry) => {
    const when = entry.when;
    if (!when) return true;
    if (when.messageId !== undefined && when.messageId !== message.id) return false;
    if (when.sessionId !== undefined && when.sessionId !== sessionId) return false;
    if (when.hasAttachments !== undefined && when.hasAttachments !== hasAttachments) return false;
    if (when.hasCode !== undefined) {
      hasCode ??= /^ {0,3}(?:`{3,}|~{3,})/m.test(message.content);
      if (when.hasCode !== hasCode) return false;
    }
    return true;
  });
}

/**
 * A registration's component as a React element with its slot's props. It is
 * an element, never a direct call, so the component's hooks belong to it.
 */
export function slotElement<Props extends object>(entry: SlotEntry, props: Props): ReactElement {
  if (entry.load) {
    const load = entry.load;
    let component = lazyComponents.get(load);
    if (!component) {
      component = lazy(async () => ({ default: await load() as FunctionComponent }));
      lazyComponents.set(load, component);
    }
    return createElement(component, props);
  }
  return createElement(entry.component as FunctionComponent<Props>, props);
}

export function useSlotEntries(
  slot: PluginComponentSlot,
  side?: PluginSlotPosition,
): SlotEntry[] {
  const subscribe = useCallback((listener: () => void) => slotRegistry.subscribeSlot(slot, listener, side), [slot, side]);
  const read = () => side ? slotRegistry.entriesForSide(slot, side) : slotRegistry.entriesFor(slot);
  return useSyncExternalStore(subscribe, read, read);
}

export function useSlotEntryForKey(
  slot: keyof typeof keyedSlots,
  key: string | undefined,
): SlotEntry | undefined {
  const active = useContext(keyedSlots[slot]) && key;
  const provided = useContext(DemandContext);
  const standalone = provided === undefined;
  const subscribe = useCallback((listener: () => void) => {
    const off = slotRegistry.subscribeSlot(slot, listener, key);
    if (!standalone) return off;
    const offDemand = slotRegistry.demand.subscribe(listener);
    return () => { off(); offDemand(); };
  }, [slot, key, standalone]);
  const read = () => {
    if (!key) return;
    const entry = active ? slotRegistry.entryForKey(slot, key) : undefined;
    const demand = standalone ? slotRegistry.demand.getSnapshot() : provided;
    return entry ?? (demand?.size ? demand.get(demandKey(slot, key)) : undefined);
  };
  const match = useSyncExternalStore(active ? subscribe : idle, read, read);
  const activate = typeof match === "function" ? match : undefined;
  useEffect(() => { activate?.(); }, [activate]);
  return typeof match === "function" ? undefined : match;
}

/**
 * The element a registration's component renders into. `data-pi-plugin` is
 * what `pi.ui.injectStyle` scopes the plugin's sheets to, so host chrome
 * around a slot (toggles, menus) stays outside of it.
 */
export function SlotMount({
  entry,
  children,
}: {
  entry: SlotEntry;
  children: ReactNode;
}) {
  return (
    <div className="pi-plugin-slot" data-pi-plugin={entry.pluginId} data-pi-slot={entry.slot}>
      {children}
    </div>
  );
}

/** A registration's component in its mount, inside its own error boundary. */
export function SlotBoundary({
  entry,
  children,
  fallback,
}: {
  entry: SlotEntry;
  children: ReactNode;
  /** Rendered instead when the component throws; nothing by default. */
  fallback?: ReactNode;
}) {
  return (
    <SlotErrorBoundary entry={entry} fallback={fallback}>
      <SlotMount entry={entry}>{children}</SlotMount>
    </SlotErrorBoundary>
  );
}

type BoundaryProps = { entry: SlotEntry; fallback?: ReactNode; children: ReactNode };

type BoundaryState = { failed: boolean };

/**
 * Catches what one registration's subtree throws while rendering and renders
 * `fallback` in its place from then on; outlets key it by `entry.id`, so a new
 * registration starts over.
 */
export class SlotErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    const { pluginId, slot } = this.props.entry;
    // Isolated by design; the console line is the diagnosability surface.
    console.warn(`[plugin-slot] ${pluginId} ${slot} component failed`, error);
  }

  render(): ReactNode {
    const { entry, fallback, children } = this.props;
    if (this.state.failed) return fallback ?? null;
    const region = entry.load ? <Suspense fallback={fallback ?? null}>{children}</Suspense> : children;
    return entry.visibility === "visible" ? <VisibleSlot>{region}</VisibleSlot> : region;
  }
}

/**
 * Session identity for slot props. The transcript knows the session a
 * message belongs to; slot hosts pass it down through this context so the
 * props skeleton (`message/messageId/sessionId`) stays uniform.
 */
const SlotSessionContext = createContext<string>("");

function MessageSlots({ slot, entries, children }: {
  slot: keyof typeof hasMessageSlots;
  entries: SlotEntry[];
  children: ReactNode;
}) {
  const Presence = hasMessageSlots[slot];
  const active = entries.length > 0;
  if (slot === "entryExtra") {
    return <Presence.Provider value={active}><entryExtras.Provider value={entries}>{children}</entryExtras.Provider></Presence.Provider>;
  }
  const { left: Left, right: Right } = actionSlots[slot];
  return (
    <Presence.Provider value={active}>
      <Left.Provider value={active ? slotRegistry.entriesForSide(slot, "left") : EMPTY}>
        <Right.Provider value={active ? slotRegistry.entriesForSide(slot, "right") : EMPTY}>{children}</Right.Provider>
      </Left.Provider>
    </Presence.Provider>
  );
}

export function SlotSessionProvider({
  sessionId,
  visible = true,
  children,
}: {
  sessionId: string;
  visible?: boolean;
  children: ReactNode;
}) {
  const local = !sessionId.startsWith("remote:");
  const { demand } = slotRegistry;
  const waiting = useSyncExternalStore(demand.subscribe, demand.getSnapshot, demand.getSnapshot);
  const users = useSlotEntries("userAction");
  const assistants = useSlotEntries("assistantAction");
  const extras = useSlotEntries("entryExtra");
  const tools = useSlotEntries("toolCard");
  const blocks = useSlotEntries("blockRenderer");
  return (
    <SlotSessionContext.Provider value={sessionId}>
      <PaneVisibility.Provider value={visible}>
        <MessageSlots slot="userAction" entries={local ? users : EMPTY}>
          <MessageSlots slot="assistantAction" entries={local ? assistants : EMPTY}>
            <MessageSlots slot="entryExtra" entries={local ? extras : EMPTY}>
              <keyedSlots.toolCard.Provider value={local && tools.length > 0}>
                <keyedSlots.blockRenderer.Provider value={local && blocks.length > 0}>
                  <DemandContext.Provider value={local && visible ? waiting : null}>{children}</DemandContext.Provider>
                </keyedSlots.blockRenderer.Provider>
              </keyedSlots.toolCard.Provider>
            </MessageSlots>
          </MessageSlots>
        </MessageSlots>
      </PaneVisibility.Provider>
    </SlotSessionContext.Provider>
  );
}

export function useSlotSessionId(): string {
  return useContext(SlotSessionContext);
}
