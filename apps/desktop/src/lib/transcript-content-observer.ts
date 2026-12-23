import {
  shouldMountTranscriptContent,
  TRANSCRIPT_CONTENT_ENTER_SCREENS,
  TRANSCRIPT_CONTENT_EXIT_SCREENS,
} from "./transcript-content-window";

/** A content shell as its component exposes it. */
export interface TranscriptContentShell {
  /** Whether the committed DOM holds the rendered content. */
  committed(): boolean;
  /** Requests a state; called only when the decision differs from the last one. */
  update(mounted: boolean, height: number): void;
}

/**
 * `content-visibility` skips the contents of an offscreen row, and skipped
 * content reports no position at all. The row box itself is always laid out,
 * so its intersection bounds every shell inside it, and a shell's own report
 * refines that bound whenever the shell has a box — one long turn is a single
 * row, and most of its prose can lie far outside the buffer.
 */
const TRANSCRIPT_ROW = ".message-row";
const SEARCH_TARGET = ".transcript-search-target";
/** Upper bound on how long a never-measured shell waits for an idle period. */
const IDLE_TIMEOUT_MS = 2000;

type Buffer = "inEntry" | "inExit";

interface Shell {
  readonly element: HTMLElement;
  /** The enclosing transcript row, or the shell itself outside one. */
  readonly row: HTMLElement;
  readonly shell: TranscriptContentShell;
  /** The last state requested from, or committed by, the component. */
  mounted: boolean;
  width: number | null;
  measuredHeight: number | null;
  measuredWidth: number | null;
}

interface Target {
  /** From the latest report: inside the entry buffer; null without a position. */
  inEntry: boolean | null;
  /** From the latest report: inside the exit buffer; null without a position. */
  inExit: boolean | null;
  readonly shells: Set<Shell>;
}

const margin = (screens: number) => `${screens * 100}% 0px`;

function toggle<T>(set: Set<T>, value: T, member: boolean) {
  if (member) set.add(value);
  else set.delete(value);
}

/**
 * Release decisions for one transcript viewport.
 *
 * Intersection and resize reports come from layout the engine already did for
 * the frame, so scrolling, typing, and selection changes read no geometry. A
 * shell is read directly once, in idle time, only when it lies outside the
 * buffer without ever having been laid out.
 */
class TranscriptContentObserver {
  private readonly viewport: HTMLElement;
  private readonly shells = new Map<Element, Shell>();
  private readonly targets = new Map<Element, Target>();
  private readonly entryObserver: IntersectionObserver;
  private readonly exitObserver: IntersectionObserver;
  private readonly resize: ResizeObserver;
  /** Shells to decide in the next frame. */
  private readonly dirty = new Set<Shell>();
  /** Mounted outside the buffer only because the reader holds them. */
  private readonly held = new Set<Shell>();
  /** Mounted outside the buffer and never laid out, so never measured. */
  private readonly unmeasured = new Set<Shell>();
  /** A non-collapsed selection touches this viewport. */
  private selecting = false;
  /** Reports arrived while the viewport had no layout and were discarded. */
  private stale = false;
  private frame: number | null = null;
  private idle: number | null = null;

  constructor(viewport: HTMLElement) {
    this.viewport = viewport;
    this.entryObserver = new IntersectionObserver(this.intersect("inEntry"),
      { root: viewport, rootMargin: margin(TRANSCRIPT_CONTENT_ENTER_SCREENS) });
    this.exitObserver = new IntersectionObserver(this.intersect("inExit"),
      { root: viewport, rootMargin: margin(TRANSCRIPT_CONTENT_EXIT_SCREENS) });
    this.resize = new ResizeObserver(this.measure);
    viewport.addEventListener("scroll", this.release, { passive: true });
    viewport.addEventListener("focusout", this.release);
    // Dispatched at the row whose content changed; capturing does not rely on it bubbling.
    viewport.addEventListener("contentvisibilityautostatechange", this.reveal, { capture: true });
    viewport.ownerDocument.addEventListener("selectionchange", this.select);
  }

  add(element: HTMLElement, shell: TranscriptContentShell): () => void {
    const row = element.closest<HTMLElement>(TRANSCRIPT_ROW);
    const record: Shell = {
      element, shell, mounted: shell.committed(),
      row: row && this.viewport.contains(row) ? row : element,
      width: null, measuredHeight: null, measuredWidth: null,
    };
    this.shells.set(element, record);
    // The shell's own first report decides it, against whatever its row said.
    this.watch(element, record);
    if (record.row !== element) this.watch(record.row, record);
    this.resize.observe(element);
    return () => this.remove(record);
  }

  private watch(node: HTMLElement, record: Shell) {
    let target = this.targets.get(node);
    if (!target) {
      target = { inEntry: null, inExit: null, shells: new Set() };
      this.targets.set(node, target);
      this.entryObserver.observe(node);
      this.exitObserver.observe(node);
    }
    target.shells.add(record);
  }

  private unwatch(node: HTMLElement, record: Shell) {
    const target = this.targets.get(node);
    if (!target) return;
    target.shells.delete(record);
    if (target.shells.size !== 0) return;
    this.targets.delete(node);
    this.entryObserver.unobserve(node);
    this.exitObserver.unobserve(node);
  }

  private remove(record: Shell) {
    this.shells.delete(record.element);
    this.dirty.delete(record);
    this.held.delete(record);
    this.unmeasured.delete(record);
    this.resize.unobserve(record.element);
    this.unwatch(record.element, record);
    this.unwatch(record.row, record);
    if (this.shells.size !== 0) return;
    this.entryObserver.disconnect();
    this.exitObserver.disconnect();
    this.resize.disconnect();
    this.viewport.removeEventListener("scroll", this.release);
    this.viewport.removeEventListener("focusout", this.release);
    this.viewport.removeEventListener("contentvisibilityautostatechange", this.reveal, { capture: true });
    this.viewport.ownerDocument.removeEventListener("selectionchange", this.select);
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    if (this.idle !== null) cancelIdleCallback(this.idle);
    observers.delete(this.viewport);
  }

  private intersect(buffer: Buffer): IntersectionObserverCallback {
    return (entries) => {
      // A hidden pane, or a viewport without height, says nothing about distance.
      // Skipped targets report an empty root as well, so read it from a placed one.
      const placed = entries.find((entry) => entry.boundingClientRect.height > 0);
      const collapsed = placed !== undefined && !(placed.rootBounds && placed.rootBounds.height > 0);
      if (collapsed || this.hidden()) {
        this.stale = true;
        return;
      }
      if (this.stale) this.reobserve();
      for (const entry of entries) {
        const target = this.targets.get(entry.target);
        if (!target) continue;
        // Skipped content and boxless elements report an empty rectangle, not a distance.
        const { width, height } = entry.boundingClientRect;
        target[buffer] = width > 0 && height > 0 ? entry.isIntersecting : null;
        for (const record of target.shells) this.decide(record);
      }
    };
  }

  /**
   * A hidden pane neither releases nor restores content, whatever focus,
   * selection, or size changes reach it meanwhile. Showing it produces
   * reports, and those request every position again and decide every shell.
   */
  private hidden(): boolean {
    if (this.viewport.checkVisibility()) return false;
    this.stale = true;
    return true;
  }

  /** Reports only cover changes, so discarded ones are requested again in full. */
  private reobserve() {
    this.stale = false;
    for (const target of this.targets.keys()) this.observeAgain(target);
  }

  private observeAgain(target: Element) {
    for (const observer of [this.entryObserver, this.exitObserver]) {
      observer.unobserve(target);
      observer.observe(target);
    }
  }

  /**
   * Content that stops being skipped is laid out without reporting the shells
   * that stay on the same side of the buffer, so their positions are requested.
   */
  private readonly reveal = (event: Event) => {
    // `ContentVisibilityAutoStateChangeEvent.skipped`; the event map does not list it.
    const container = event.target;
    if (!("skipped" in event) || event.skipped !== false || !(container instanceof Element)) return;
    for (const record of this.shells.values()) {
      const target = this.targets.get(record.element);
      if (!target || (target.inEntry !== null && target.inExit !== null)) continue;
      if (container.contains(record.element)) this.observeAgain(record.element);
    }
  };

  /** The row bounds its shells; a shell's own position refines the bound when it has one. */
  private range(record: Shell, buffer: Buffer): boolean | null {
    if (this.targets.get(record.row)?.[buffer] === false) return false;
    return this.targets.get(record.element)?.[buffer] ?? null;
  }

  private readonly measure = (entries: ResizeObserverEntry[]) => {
    // Sizes are the engine's own layout and are kept even while hidden, because
    // an unchanged size is never reported again; only the decision waits.
    const deciding = !this.hidden();
    for (const entry of entries) {
      const record = this.shells.get(entry.target);
      const [size] = entry.borderBoxSize;
      // A shell without a box (display: none) has no width to compare against.
      if (!record || !size || size.inlineSize <= 0) continue;
      this.record(record, size.inlineSize, size.blockSize);
      if (deciding) this.decide(record);
    }
  };

  private record(record: Shell, width: number, height: number) {
    record.width = width;
    if (!record.shell.committed() || height <= 0) return;
    record.measuredHeight = height;
    record.measuredWidth = width;
  }

  private decide(record: Shell) {
    this.dirty.delete(record);
    if (!record.element.isConnected) return;
    const { mounted } = record;
    const inRange = this.range(record, mounted ? "inExit" : "inEntry");
    const reader = this.protects(record.element);
    const next = shouldMountTranscriptContent({
      inRange, mounted, protected: reader, width: record.width,
      measuredHeight: record.measuredHeight, measuredWidth: record.measuredWidth,
    });
    // Kept or rendered outside the exit buffer: someone must decide it again later.
    const retained = next && this.range(record, "inExit") === false;
    toggle(this.held, record, retained && reader);
    toggle(this.unmeasured, record, retained && !reader && record.measuredHeight === null);
    if (this.unmeasured.size !== 0) this.scheduleIdle();
    if (next === mounted) return;
    record.mounted = next;
    record.shell.update(next, record.measuredHeight ?? 0);
  }

  private protects(element: HTMLElement): boolean {
    const document = element.ownerDocument;
    const selection = document.getSelection();
    return element.contains(document.activeElement) ||
      Boolean(selection && !selection.isCollapsed && selection.containsNode(element, true)) ||
      element.closest(SEARCH_TARGET) !== null;
  }

  /** Focus left, or a search target cleared before the reader moved on. */
  private readonly release = () => {
    if (this.held.size === 0) return;
    for (const record of this.held) this.dirty.add(record);
    this.schedule();
  };

  private readonly select = () => {
    const selection = this.viewport.ownerDocument.getSelection();
    this.selecting = Boolean(selection && !selection.isCollapsed && selection.rangeCount > 0 &&
      selection.getRangeAt(0).intersectsNode(this.viewport));
    if (this.selecting) this.schedule();
    this.release();
  };

  private schedule() {
    // A hidden pane keeps its content as it is; showing it produces reports again.
    if (this.hidden()) return;
    if (this.frame === null) this.frame = requestAnimationFrame(this.reconcile);
  }

  private readonly reconcile = () => {
    this.frame = null;
    if (this.hidden()) return;
    // A selection extended across released content renders it, so copying keeps its text.
    if (this.selecting) for (const record of this.shells.values()) if (!record.mounted) this.dirty.add(record);
    for (const record of [...this.dirty]) this.decide(record);
  };

  private scheduleIdle() {
    if (this.idle === null) this.idle = requestIdleCallback(this.measureUnmeasured, { timeout: IDLE_TIMEOUT_MS });
  }

  private readonly measureUnmeasured = (deadline: IdleDeadline) => {
    this.idle = null;
    if (this.hidden()) {
      // Showing the viewport produces reports, and those decide these shells again.
      this.unmeasured.clear();
      return;
    }
    let first = true;
    for (const record of [...this.unmeasured]) {
      if (!first && deadline.timeRemaining() <= 0) break;
      first = false;
      this.unmeasured.delete(record);
      if (!record.element.isConnected || !record.mounted) continue;
      const rect = record.element.getBoundingClientRect();
      // Nothing measurable yet: the next report for this shell decides again.
      if (rect.width <= 0 || rect.height <= 0) continue;
      this.record(record, rect.width, rect.height);
      this.decide(record);
    }
    if (this.unmeasured.size !== 0) this.scheduleIdle();
  };
}

const observers = new WeakMap<HTMLElement, TranscriptContentObserver>();

export function observeTranscriptContent(element: HTMLElement, shell: TranscriptContentShell): () => void {
  const viewport = element.closest<HTMLElement>(".thread-scroll");
  if (!viewport) return () => {};
  let observer = observers.get(viewport);
  if (!observer) {
    observer = new TranscriptContentObserver(viewport);
    observers.set(viewport, observer);
  }
  return observer.add(element, shell);
}
