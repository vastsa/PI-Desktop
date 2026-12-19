export type RevealSnapshot = {
  fileKeys: readonly string[];
  pluginKeys: ReadonlyMap<string, readonly string[]>;
  fileRevision: string;
  hintedGroups: readonly { pluginId: string; id: string }[];
};

export const WORK_PANEL_AUTO_COLLAPSE_PANE_WIDTH = 860;
const COMPOSER_TYPING_IDLE_MS = 2000;

let lastComposerInputAt = 0;
let composerListenerRefs = 0;

function onComposerInput(event: Event): void {
  const target = event.target as HTMLElement | null;
  if (target?.closest?.("[data-composer-dock]")) {
    lastComposerInputAt = Date.now();
  }
}

/** Track recent typing inside the chat composer so post-Enter idle focus does
 * not permanently consume the one-shot automatic reveal. */
export function watchComposerTypingActivity(doc: Document): () => void {
  if (composerListenerRefs === 0) {
    doc.addEventListener("input", onComposerInput, true);
  }
  composerListenerRefs++;
  return () => {
    composerListenerRefs = Math.max(0, composerListenerRefs - 1);
    if (composerListenerRefs === 0) {
      doc.removeEventListener("input", onComposerInput, true);
    }
  };
}

/** Test hook to control idle composer typing timestamp deterministically. */
export function setLastComposerInputAtForTest(timestamp: number): void {
  lastComposerInputAt = timestamp;
}

/** A submitted prompt clears the editor programmatically, so no native input
 * event records the change. Treat the emptied composer as idle so the post-submit
 * auto reveal is not consumed as if the user were still typing. */
export function forgetComposerTypingActivity(): void {
  lastComposerInputAt = 0;
}

export const cardGroupKey = (pluginId: string, id: string) => JSON.stringify([pluginId, id]);

export function hasNewContext(previous: RevealSnapshot, next: RevealSnapshot): boolean {
  if (next.fileRevision !== previous.fileRevision && next.fileKeys.some(key => !previous.fileKeys.includes(key))) return true;
  return next.hintedGroups.some(({ pluginId, id }) => {
    const key = cardGroupKey(pluginId, id);
    const previousItems = previous.pluginKeys.get(key) ?? [];
    return next.pluginKeys.get(key)?.some(item => !previousItems.includes(item));
  });
}

function isActivelyFocusedEditor(doc: Document, now = Date.now()): boolean {
  const active = doc.activeElement as HTMLElement | null;
  if (!active) return false;
  const editor = active.closest('input, textarea, [contenteditable="true"], [role="textbox"]') as HTMLElement | null;
  if (!editor) return false;
  // Allow auto-reveal when focus merely stayed in an empty, idle chat composer
  // after submitting a prompt; actively typing or any non-empty draft suppresses it.
  if (editor.closest("[data-composer-dock]")) {
    const text =
      editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement
        ? editor.value
        : editor.textContent ?? "";
    if (text.trim().length === 0 && now - lastComposerInputAt >= COMPOSER_TYPING_IDLE_MS) {
      return false;
    }
  }
  return true;
}

export type AutoRevealLayoutContext = {
  pane?: HTMLElement | null;
  workPanelOpen?: boolean;
  activeWorkPanelTabId?: string | null;
  now?: number;
};

export function canAutoRevealContext(doc: Document, layout?: AutoRevealLayoutContext): boolean {
  if (doc.hidden || !doc.hasFocus()) return false;
  if (isActivelyFocusedEditor(doc, layout?.now)) return false;
  if (doc.querySelector('[aria-modal="true"]:not([hidden]), dialog[open]')) return false;
  if (layout?.workPanelOpen) {
    if (layout.activeWorkPanelTabId === "review") return false;
    const width = layout.pane?.clientWidth ?? 0;
    if (width > 0 && width < WORK_PANEL_AUTO_COLLAPSE_PANE_WIDTH) return false;
  }
  return true;
}

export function shouldAutoCollapseForWorkPanel(pane: HTMLElement | null): boolean {
  const width = pane?.clientWidth ?? 0;
  return width > 0 && width < WORK_PANEL_AUTO_COLLAPSE_PANE_WIDTH;
}

export type DeferredWorkPanelCollapseOptions = {
  pane: HTMLElement | null;
  isWorkPanelOpen: () => boolean;
  onCollapse: () => void;
  requestFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
};

/**
 * Defers the narrow-pane WorkPanel width check until after React commits and
 * layout settles so `.main-pane` reports its post-open width rather than its
 * pre-open width. Aborts cleanly if cancelled or if the panel closed meanwhile.
 */
export function scheduleWorkPanelAutoCollapse({
  pane,
  isWorkPanelOpen,
  onCollapse,
  requestFrame,
  cancelFrame,
}: DeferredWorkPanelCollapseOptions): () => void {
  const raf = requestFrame ?? ((cb) => window.requestAnimationFrame(cb));
  const caf = cancelFrame ?? ((id) => window.cancelAnimationFrame(id));
  let cancelled = false;
  let innerId: number | null = null;
  const outerId = raf(() => {
    if (cancelled) return;
    innerId = raf(() => {
      if (cancelled) return;
      if (!isWorkPanelOpen()) return;
      if (shouldAutoCollapseForWorkPanel(pane)) {
        onCollapse();
      }
    });
  });
  return () => {
    cancelled = true;
    caf(outerId);
    if (innerId !== null) caf(innerId);
  };
}

/** A user's manual close must outlive the toggle. The header remounts on every
 * session switch, which resets its in-component reveal bookkeeping, so keep the
 * per-session choice in module scope or the next content change auto-reopens
 * the card the user just hid. */
const manuallyClosed = new Set<string>();
/** Preserves an explicitly open card across transient WorkPanel maximize toggles. */
const maximizedOpen = new Set<string>();

export const rememberManualClose = (sessionId: string) => { manuallyClosed.add(sessionId); };

export const forgetManualClose = (sessionId: string) => { manuallyClosed.delete(sessionId); };

export const hasManualClose = (sessionId: string) => manuallyClosed.has(sessionId);

export const rememberMaximizedOpen = (sessionId: string) => { maximizedOpen.add(sessionId); };

export const consumeMaximizedOpen = (sessionId: string): boolean => {
  if (!maximizedOpen.has(sessionId)) return false;
  maximizedOpen.delete(sessionId);
  return true;
};

/** A maximize-driven unmount records ownership for the moment the Work panel is
 * restored. Switching sessions or leaving chat invalidates every pending record
 * so a later return never resurrects a surface its old owner already left. */
export const forgetMaximizedOpens = () => { maximizedOpen.clear(); };

export const forgetSessionContextVisibility = (sessionId: string) => {
  manuallyClosed.delete(sessionId);
  maximizedOpen.delete(sessionId);
};
