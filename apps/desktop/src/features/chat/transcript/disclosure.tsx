import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useDisclosureAnchorNotifier } from "../../../lib/disclosure-anchor-context";
import { transcriptDisclosureChoices, type TranscriptDisclosureChoice } from "../../../lib/transcript-reading-position";
import { ScopeContext, type DisclosureScopeValue } from "./disclosure-scope";
import { useReadingHold } from "./reading-hold";

type Choice = TranscriptDisclosureChoice;

/** Only explicit choices are retained; untouched nodes derive their defaults. */
class DisclosureChoices {
  private choices: Map<string, Choice>;
  private listeners = new Map<string, Set<() => void>>();

  constructor(choices = new Map<string, Choice>()) {
    this.choices = choices;
  }

  get = (key: string) => this.choices.get(key);
  set(key: string, choice: Choice) {
    const previous = this.choices.get(key);
    if (previous?.open === choice.open && previous.revealRequest === choice.revealRequest) return;
    this.choices.set(key, choice);
    this.listeners.get(key)?.forEach((listener) => listener());
  }

  subscribe(key: string, listener: () => void) {
    const listeners = this.listeners.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }
}

const ChoicesContext = createContext<DisclosureChoices | null>(null);

/*
 * A level's own visibility is a second gate beside the stored choice, so a
 * collapsed parent closes everything it reveals without erasing - or even
 * overriding - a child's explicit choice. Reopening the parent restores the
 * rows the user had opened, which is what a nested disclosure should do.
 */
export type { DisclosureScopeValue } from "./disclosure-scope";

/** Explicit choices survive pane eviction, but never persist to the host. */
export function TranscriptDisclosureProvider({ children, sessionId, delegationId }: {
  children: ReactNode;
  sessionId?: string;
  delegationId?: string;
}) {
  const [choices] = useState(() => new DisclosureChoices(
    sessionId ? transcriptDisclosureChoices(sessionId, delegationId) : undefined,
  ));
  return <ChoicesContext.Provider value={choices}>{children}</ChoicesContext.Provider>;
}

export function disclosureKey(kind: string, ...ids: string[]) {
  return JSON.stringify([kind, ...ids]);
}

export function useAutomaticDisclosure(
  automaticOpen: boolean,
  revealRequest?: number,
  identity?: string,
) {
  const sharedChoices = useContext(ChoicesContext);
  const [localChoices] = useState(() => new DisclosureChoices());
  const choices = sharedChoices ?? localChoices;
  const fallbackId = useId();
  const key = identity ?? fallbackId;
  const subscribe = useCallback((listener: () => void) => choices.subscribe(key, listener), [choices, key]);
  const snapshot = useCallback(() => choices.get(key), [choices, key]);
  const choice = useSyncExternalStore(subscribe, snapshot, snapshot);
  const scope = useContext(ScopeContext);

  const titleRef = useRef<HTMLButtonElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const notifyAnchor = useDisclosureAnchorNotifier();

  /*
   * Reading protection is transient state, never a disclosure choice.
   * Recording those moments as choices is what used to disable automatic
   * folding for the rest of the pane's life.
   */
  const { reading, ownsReading, claimReading, holdReading } = useReadingHold(bodyRef);

  // A pending reveal outranks even an explicit close, during render: closed
  // levels do not mount their content, and the transcript search looks for its
  // row in the same commit that carries the request.
  const pendingReveal = revealRequest !== undefined && choice?.revealRequest !== revealRequest;
  const derivedOpen = pendingReveal || automaticOpen;
  // An explicit choice is authoritative. Without one, a reader inside the level
  // defers an automatic close without changing what the default would be.
  const requestedOpen = pendingReveal || (choice ? choice.open : (derivedOpen || reading));
  const open = requestedOpen && scope.visible;

  const currentOpen = useRef(open);
  currentOpen.current = open;

  // The claim goes to the level that owns this one, not to the root: reading a
  // row inside a process disclosure has to keep that process open too.
  const claim = useCallback(() => {
    claimReading();
    scope.claim();
  }, [claimReading, scope.claim]);

  // A revealed path stays open: the reader asked for that content, and closing
  // the search must not take it away again.
  const reveal = useCallback(() => {
    if (!choices.get(key)) choices.set(key, { open: true });
    scope.reveal();
  }, [choices, key, scope.reveal]);

  useLayoutEffect(() => {
    if (revealRequest === undefined || choices.get(key)?.revealRequest === revealRequest) return;
    choices.set(key, { open: true, revealRequest });
    scope.reveal();
  }, [choices, key, scope.reveal, revealRequest]);

  // Completion must not hide keyboard focus or an active text selection. The
  // reader can arrive without the pointer/focus events above (find in page,
  // restored selection), so the transition checks the DOM itself. The check
  // runs during render, before the commit drops the content: an automatic
  // close unmounts what it hides, so a post-commit check would already have
  // lost the focused node.
  const previousDerived = useRef(derivedOpen);
  if (!choice && previousDerived.current && !derivedOpen && !reading && ownsReading()) {
    holdReading();
  }
  useLayoutEffect(() => {
    previousDerived.current = derivedOpen;
  }, [derivedOpen]);

  const setManualOpen = useCallback((next: boolean) => {
    scope.claim();
    notifyAnchor?.(titleRef.current);
    if (!next && bodyRef.current?.contains(document.activeElement)) {
      titleRef.current?.focus({ preventScroll: true });
    }
    choices.set(key, { ...choices.get(key), open: next });
  }, [choices, key, notifyAnchor, scope.claim]);
  const toggle = useCallback(() => setManualOpen(!currentOpen.current), [setManualOpen]);
  const collapse = useCallback(() => setManualOpen(false), [setManualOpen]);

  return {
    open,
    toggle,
    collapse,
    claim,
    reveal,
    titleRef,
    bodyRef,
    // Kept for callers that read the parent's visibility directly; the scope
    // itself already folded it into `open`.
    parentVisible: scope.visible,
    // Pointer and keyboard interaction re-check the reading hold before a
    // streaming update can apply an automatic close.
    bodyEvents: { onPointerDownCapture: claim, onFocusCapture: claim },
  };
}

/**
 * Reveal a level's contents to the disclosures nested inside it.
 *
 * The scope states both who owns this level's reveals and whether they are
 * currently shown, so a nested level needs no knowledge of its ancestors: a
 * collapsed whole-turn process closes every group under it, while each group
 * keeps the choice the user made for it.
 */
export function DisclosureScope({
  disclosure,
  open = disclosure.open,
  children,
}: {
  disclosure: ReturnType<typeof useAutomaticDisclosure>;
  open?: boolean;
  children: ReactNode;
}) {
  const value = useMemo<DisclosureScopeValue>(() => ({
    claim: disclosure.claim,
    reveal: disclosure.reveal,
    visible: open,
  }), [disclosure.claim, disclosure.reveal, open]);
  return <ScopeContext.Provider value={value}>{children}</ScopeContext.Provider>;
}
