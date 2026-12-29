import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { observeTranscriptContent } = await import("../src/lib/transcript-content-observer.ts");

/*
 * The observer only sees the browser through IntersectionObserver,
 * ResizeObserver, frames, idle callbacks, and DOM events, so each is replaced
 * by a controllable stand-in. Reports are delivered the way the engine would
 * deliver them after laying out a frame.
 */
function environment(t) {
  const saved = {};
  for (const name of ["Element", "IntersectionObserver", "ResizeObserver", "requestAnimationFrame",
    "cancelAnimationFrame", "requestIdleCallback", "cancelIdleCallback"]) saved[name] = globalThis[name];
  t.after(() => Object.assign(globalThis, saved));
  const frames = new Map();
  const idles = new Map();
  const intersections = [];
  const resizes = [];
  let sequence = 0;
  let reads = 0;
  globalThis.requestAnimationFrame = (callback) => { frames.set(++sequence, callback); return sequence; };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);
  globalThis.requestIdleCallback = (callback, options) => {
    assert(options?.timeout > 0, "idle work must not wait forever behind a busy page");
    idles.set(++sequence, callback); return sequence;
  };
  globalThis.cancelIdleCallback = (id) => idles.delete(id);
  globalThis.Element = class {};
  globalThis.IntersectionObserver = class {
    observed = new Set(); observations = 0;
    constructor(callback, options) { this.callback = callback; this.options = options; intersections.push(this); }
    observe(target) { this.observed.add(target); this.observations++; }
    unobserve(target) { this.observed.delete(target); }
    disconnect() { this.observed.clear(); }
  };
  globalThis.ResizeObserver = class {
    observed = new Set();
    constructor(callback) { this.callback = callback; resizes.push(this); }
    observe(target) { this.observed.add(target); }
    unobserve(target) { this.observed.delete(target); }
    disconnect() { this.observed.clear(); }
  };

  const collapsed = { isCollapsed: true, rangeCount: 0, containsNode: () => false };
  const document = Object.assign(new EventTarget(), { activeElement: null, selection: collapsed });
  document.getSelection = () => document.selection;
  const viewport = Object.assign(new EventTarget(), { ownerDocument: document, visible: true, height: 600 });
  viewport.checkVisibility = () => viewport.visible;
  // Dispatch at a node inside the viewport reaches the viewport's listeners
  // while capturing, and while bubbling only when the event bubbles.
  const listening = [];
  const capturing = (options) => options === true || Boolean(options?.capture);
  const { addEventListener, removeEventListener } = viewport;
  viewport.addEventListener = (type, listener, options) => {
    listening.push({ type, listener, capture: capturing(options) });
    addEventListener.call(viewport, type, listener, options);
  };
  viewport.removeEventListener = (type, listener, options) => {
    const index = listening.findIndex((entry) =>
      entry.type === type && entry.listener === listener && entry.capture === capturing(options));
    if (index >= 0) listening.splice(index, 1);
    removeEventListener.call(viewport, type, listener, options);
  };
  const dispatchWithin = (target, event) => {
    Object.defineProperty(event, "target", { value: target });
    for (const { type, listener, capture } of [...listening]) {
      if (type === event.type && (capture || event.bubbles)) listener(event);
    }
  };
  viewport.contains = (node) => node?.viewport === viewport;
  const row = () => Object.assign(new Element(), {
    viewport, contains(node) { return node === this || node?.row === this; },
  });
  function shell(parentRow = row()) {
    const element = {
      viewport, ownerDocument: document, isConnected: true, searchTarget: false, row: parentRow,
      closest(selector) {
        if (selector === ".thread-scroll") return viewport;
        if (selector === ".message-row") return parentRow;
        if (selector === ".transcript-search-target") return this.searchTarget ? parentRow ?? this : null;
        return null;
      },
      contains(node) { return node === this || node?.parent === this; },
      getBoundingClientRect() { reads++; return { width: 800, height: 240 }; },
    };
    const state = { committed: true, updates: [] };
    element.target = parentRow ?? element;
    element.state = state;
    element.stop = observeTranscriptContent(element, {
      committed: () => state.committed,
      // The stand-in commits synchronously, as React would before the next report.
      update: (mounted, height) => { state.updates.push([mounted, height]); state.committed = mounted; },
    });
    return element;
  }
  const observers = () => { const [entry, exit] = intersections.slice(-2); return { entry, exit }; };
  /** `box: false` is how the engine reports content it skipped: no target, and no root either. */
  const entry = (target, isIntersecting, { height = viewport.height, box = true } = {}) => ({
    target, isIntersecting, rootBounds: { height: box ? height : 0 },
    boundingClientRect: box ? { width: 800, height: 240 } : { width: 0, height: 0 },
  });
  const report = (observer, target, isIntersecting, options) => observer.callback([entry(target, isIntersecting, options)]);
  /**
   * Content inside `container` stops (or starts) being skipped by
   * `content-visibility`. The engine dispatches at the container; this one does
   * not bubble, so only a capturing viewport listener can receive it.
   */
  const reveal = (container, skipped = false) =>
    dispatchWithin(container, Object.assign(new Event("contentvisibilityautostatechange"), { skipped }));
  const resize = (target, inlineSize, blockSize) =>
    resizes.at(-1).callback([{ target, borderBoxSize: [{ inlineSize, blockSize }] }]);
  const flushFrames = () => { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach((callback) => callback()); };
  const flushIdle = (timeRemaining = () => 50) => {
    const callbacks = [...idles.values()]; idles.clear();
    callbacks.forEach((callback) => callback({ didTimeout: false, timeRemaining }));
  };
  return {
    document, viewport, row, shell, observers, entry, report, reveal, resize, flushFrames, flushIdle,
    frames, idles, intersections, resizes, collapsed, reads: () => reads, listeners: () => listening.length,
  };
}

/** A shell that has been laid out inside the viewport: measured, it and its row in range. */
function measured(env, parentRow) {
  const element = env.shell(parentRow);
  const { entry, exit } = env.observers();
  env.resize(element, 800, 240);
  for (const target of new Set([element.target, element])) {
    env.report(entry, target, true);
    env.report(exit, target, true);
  }
  return element;
}

test("a viewport shares one pair of buffers, observes each shell and row once, and releases all of it", (t) => {
  const env = environment(t);
  const sharedRow = env.row();
  const first = env.shell(sharedRow);
  const second = env.shell(sharedRow);
  const standalone = env.shell(null);
  assert.equal(env.intersections.length, 2);
  assert.equal(env.resizes.length, 1);
  const { entry, exit } = env.observers();
  assert.deepEqual(entry.options, { root: env.viewport, rootMargin: "300% 0px" });
  assert.deepEqual(exit.options, { root: env.viewport, rootMargin: "500% 0px" });
  assert.deepEqual([...entry.observed], [first, sharedRow, second, standalone]);
  assert.deepEqual([...exit.observed], [first, sharedRow, second, standalone]);
  assert.equal(env.resizes[0].observed.size, 3);

  first.stop();
  assert.deepEqual([...exit.observed], [sharedRow, second, standalone], "a row stays observed while it owns a shell");
  second.stop();
  standalone.stop();
  assert.equal(entry.observed.size + exit.observed.size + env.resizes[0].observed.size, 0);
  assert.equal(env.listeners(), 0, "a released viewport kept a listener");
  env.viewport.dispatchEvent(new Event("scroll"));
  env.document.dispatchEvent(new Event("selectionchange"));
  assert.equal(env.frames.size, 0, "a released viewport still listened");
  env.shell().stop();
  assert.equal(env.intersections.length, 4, "a disposed viewport was reused");
});

test("content is released past the exit buffer and restored inside the entry buffer", (t) => {
  const env = environment(t);
  const element = measured(env);
  const { entry, exit } = env.observers();
  env.report(entry, element, false);
  assert.deepEqual(element.state.updates, [], "mounted content left between the two buffers");
  env.report(exit, element, false);
  assert.deepEqual(element.state.updates, [[false, 240]]);
  env.report(exit, element, true);
  assert.deepEqual(element.state.updates, [[false, 240]], "released content returned outside the entry buffer");
  env.report(entry, element, true);
  assert.deepEqual(element.state.updates, [[false, 240], [true, 240]]);
  assert.equal(env.reads(), 0, "routine reports read layout");
  assert.equal(env.idles.size, 0);
});

test("one long row releases its distant prose while its visible prose stays", (t) => {
  const env = environment(t);
  const turn = env.row();
  const near = measured(env, turn);
  const far = measured(env, turn);
  const { entry, exit } = env.observers();
  env.report(entry, far, false);
  env.report(exit, far, false);
  assert.deepEqual(far.state.updates, [[false, 240]], "prose far inside a visible row was kept");
  assert.deepEqual(near.state.updates, []);
  // The row bounds every shell in it, whatever a shell reported last.
  env.report(exit, turn, false);
  assert.deepEqual(near.state.updates, [[false, 240]]);
  env.report(entry, turn, true);
  assert.deepEqual(far.state.updates, [[false, 240]], "the row brought back prose its own report placed outside");
  assert.deepEqual(near.state.updates, [[false, 240], [true, 240]]);
});

test("skipped content keeps its state until it is laid out again, then reports in full", (t) => {
  const env = environment(t);
  const turn = env.row();
  const element = measured(env, turn);
  const { entry, exit } = env.observers();
  const observations = () => entry.observations + exit.observations;
  const before = observations();
  env.reveal(turn);
  assert.equal(observations(), before, "content with a known position was observed again");

  env.report(entry, element, false, { box: false });
  env.report(exit, element, false, { box: false });
  assert.deepEqual(element.state.updates, [], "skipped content was read as distant");
  env.reveal(turn, true);
  env.reveal(env.row());
  assert.equal(observations(), before, "unrelated visibility changes requested reports");
  env.reveal(turn);
  assert.equal(observations(), before + 2);
  env.report(exit, element, false);
  assert.deepEqual(element.state.updates, [[false, 240]]);

  const other = measured(env);
  env.report(exit, other, false, { box: false });
  env.report(exit, other.target, false);
  assert.deepEqual(other.state.updates, [[false, 240]], "a distant row kept skipped content");
  assert.equal(env.reads(), 0);
});

test("a skipped shell leading a batch does not discard the reports after it", (t) => {
  const env = environment(t);
  const skipped = measured(env);
  const moved = measured(env);
  const { exit } = env.observers();
  exit.callback([env.entry(skipped, false, { box: false }), env.entry(moved.target, false)]);
  assert.deepEqual(moved.state.updates, [[false, 240]], "a skipped entry's empty root hid the batch");
  assert.deepEqual(skipped.state.updates, []);
  assert.equal(exit.observations, 4, "the batch was mistaken for a collapsed viewport");
});

test("content that was never laid out is measured once in idle time, then released", (t) => {
  const env = environment(t);
  const element = env.shell();
  const { entry, exit } = env.observers();
  env.report(entry, element.target, false);
  env.report(exit, element.target, false);
  assert.deepEqual(element.state.updates, [], "unmeasured content became a placeholder");
  assert.equal(env.reads(), 0);
  env.flushIdle();
  assert.equal(env.reads(), 1);
  assert.deepEqual(element.state.updates, [[false, 240]]);
  env.flushIdle();
  assert.equal(env.reads(), 1, "a measured shell was read again");

  // A width change keeps the released placeholder until the content returns.
  env.resize(element, 700, 240);
  assert.deepEqual(element.state.updates, [[false, 240]], "a width change re-rendered released content");
  env.report(entry, element.target, true);
  env.report(entry, element, true);
  assert.deepEqual(element.state.updates.at(-1), [true, 240], "returned content was not rendered at the new width");
  env.resize(element, 700, 310);
  assert.deepEqual(element.state.updates.at(-1), [false, 310], "content measured at the new width was not released");
});

test("idle measurement yields to the page and resumes in a later idle period", (t) => {
  const env = environment(t);
  const elements = [env.shell(), env.shell(), env.shell()];
  const { entry, exit } = env.observers();
  for (const element of elements) {
    env.report(entry, element.target, false);
    env.report(exit, element.target, false);
  }
  env.flushIdle(() => 0);
  assert.equal(env.reads(), 1, "an exhausted idle period kept reading");
  env.flushIdle();
  assert.equal(env.reads(), 3);
  assert(elements.every((element) => element.state.updates.length === 1));
});

test("a hidden or collapsed viewport neither evicts nor trusts its reports", (t) => {
  const env = environment(t);
  const element = measured(env);
  const { entry, exit } = env.observers();
  env.viewport.visible = false;
  env.report(exit, element.target, false);
  env.report(entry, element.target, false);
  env.viewport.visible = true;
  env.report(exit, element.target, false, { height: 0 });
  assert.deepEqual(element.state.updates, []);

  const observations = exit.observations;
  env.report(entry, element.target, true);
  assert.equal(exit.observations, observations + 2, "discarded reports for the shell and its row were not requested again");
  env.report(exit, element.target, false);
  assert.deepEqual(element.state.updates, [[false, 240]]);
});

test("a hidden viewport defers focus, selection, and size changes until it is shown", (t) => {
  const env = environment(t);
  const held = measured(env);
  const selected = measured(env);
  const { entry, exit } = env.observers();
  env.document.activeElement = { parent: held };
  for (const element of [held, selected]) {
    env.report(entry, element.target, false);
    env.report(exit, element.target, false);
  }
  assert.deepEqual(held.state.updates, [], "focused content was released");
  assert.deepEqual(selected.state.updates, [[false, 240]]);

  env.viewport.visible = false;
  env.document.activeElement = null;
  env.viewport.dispatchEvent(new Event("focusout"));
  env.document.selection = {
    isCollapsed: false, rangeCount: 1,
    getRangeAt: () => ({ intersectsNode: (node) => node === env.viewport }),
    containsNode: (node) => node === selected,
  };
  env.document.dispatchEvent(new Event("selectionchange"));
  env.resize(held, 700, 310);
  env.resize(selected, 700, 240);
  env.flushFrames();
  env.flushIdle();
  assert.deepEqual(held.state.updates, [], "a hidden pane released content when focus left");
  assert.deepEqual(selected.state.updates, [[false, 240]], "a hidden pane restored selected or resized content");

  // Showing the pane produces reports; every position is requested again and decided.
  env.viewport.visible = true;
  const observations = exit.observations;
  env.report(entry, held.target, false);
  assert.equal(exit.observations, observations + 4, "positions discarded while hidden were not requested again");
  env.report(exit, held.target, false);
  env.report(entry, selected.target, false);
  env.report(exit, selected.target, false);
  assert.deepEqual(held.state.updates, [[false, 310]], "the size laid out while hidden was not kept");
  assert.deepEqual(selected.state.updates, [[false, 240], [true, 240]], "a selection made while hidden was not rendered");
  assert.equal(env.reads(), 0);
});

test("a hidden viewport schedules no frame while it holds protected prose", (t) => {
  const env = environment(t);
  const held = measured(env);
  const { exit } = env.observers();
  env.document.activeElement = { parent: held };
  env.report(exit, held.target, false);
  env.report(exit, held, false);
  assert.deepEqual(held.state.updates, [], "focused content was released");

  env.viewport.visible = false;
  env.document.activeElement = null;
  env.document.selection = {
    isCollapsed: false, rangeCount: 1,
    getRangeAt: () => ({ intersectsNode: (node) => node === env.viewport }),
    containsNode: (node) => node === held,
  };
  for (let index = 0; index < 300; index++) env.document.dispatchEvent(new Event("selectionchange"));
  env.viewport.dispatchEvent(new Event("focusout"));
  assert.equal(env.frames.size, 0, "a hidden viewport scheduled a frame");
  assert.deepEqual(held.state.updates, [], "a hidden viewport changed rendered prose");
});

test("a width change while hidden keeps far prose released once shown", (t) => {
  const env = environment(t);
  const element = measured(env);
  const { entry, exit } = env.observers();
  for (const target of new Set([element.target, element])) {
    env.report(entry, target, false);
    env.report(exit, target, false);
  }
  assert.deepEqual(element.state.updates, [[false, 240]]);

  env.viewport.visible = false;
  env.resize(element, 700, 240);
  env.flushFrames();
  env.viewport.visible = true;
  for (const target of new Set([element.target, element])) {
    env.report(entry, target, false);
    env.report(exit, target, false);
  }
  assert.deepEqual(element.state.updates, [[false, 240]], "a hidden width change restored far prose");

  // It renders at the new width once it enters the entry buffer, then releases again.
  for (const target of new Set([element.target, element])) env.report(entry, target, true);
  assert.deepEqual(element.state.updates.at(-1), [true, 240]);
  env.resize(element, 700, 310);
  for (const target of new Set([element.target, element])) env.report(exit, target, false);
  assert.deepEqual(element.state.updates.at(-1), [false, 310]);
});

test("reader-held content stays until released, and unrelated typing wakes nothing", (t) => {
  const env = environment(t);
  const element = measured(env);
  const { exit } = env.observers();

  for (let index = 0; index < 300; index++) env.document.dispatchEvent(new Event("selectionchange"));
  env.viewport.dispatchEvent(new Event("scroll"));
  assert.equal(env.frames.size, 0, "a collapsed selection outside the transcript scheduled work");

  env.document.activeElement = { parent: element };
  env.report(exit, element.target, false);
  assert.deepEqual(element.state.updates, [], "focused content was released");
  env.document.activeElement = null;
  env.viewport.dispatchEvent(new Event("focusout"));
  env.flushFrames();
  assert.deepEqual(element.state.updates, [[false, 240]]);

  env.document.selection = {
    isCollapsed: false, rangeCount: 1,
    getRangeAt: () => ({ intersectsNode: (node) => node === env.viewport }),
    containsNode: (node) => node === element,
  };
  env.document.dispatchEvent(new Event("selectionchange"));
  env.flushFrames();
  assert.deepEqual(element.state.updates.at(-1), [true, 240], "selected placeholder was not rendered");
  env.document.selection = env.collapsed;
  env.document.dispatchEvent(new Event("selectionchange"));
  env.flushFrames();
  assert.deepEqual(element.state.updates.at(-1), [false, 240]);

  element.searchTarget = true;
  env.report(env.observers().entry, element.target, true);
  env.report(exit, element.target, true);
  env.report(exit, element.target, false);
  assert.deepEqual(element.state.updates.at(-1), [true, 240], "a search target was released");
  element.searchTarget = false;
  env.viewport.dispatchEvent(new Event("scroll"));
  env.flushFrames();
  assert.deepEqual(element.state.updates.at(-1), [false, 240]);
  assert.equal(env.reads(), 0);
});

test("a shell joining a row that already reported is decided by its own first report", (t) => {
  const env = environment(t);
  const sharedRow = env.row();
  measured(env, sharedRow);
  const { entry, exit } = env.observers();
  env.report(entry, sharedRow, false);
  env.report(exit, sharedRow, false);
  const late = env.shell(sharedRow);
  assert(exit.observed.has(late), "a new shell was not observed");
  // The engine reports every newly observed target, laid out or not.
  env.report(exit, late, false, { box: false });
  env.flushIdle();
  assert.deepEqual(late.state.updates, [[false, 240]]);
});

test("content outside a transcript does not allocate viewport resources", () => {
  const stop = observeTranscriptContent({ closest: () => null }, {
    committed: () => true, update: () => assert.fail("unexpected update"),
  });
  stop();
});
