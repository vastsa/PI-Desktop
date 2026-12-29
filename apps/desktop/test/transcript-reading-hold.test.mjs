import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

// The react alias routes the hook's "react" import to the minimal runtime, so
// the reading hold runs under `node --test` with its real hub and listeners.
register(new URL("./helpers/react-alias-hooks.mjs", import.meta.url));
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

/** A node that can contain others, like the transcript's DOM tree. */
class FakeNode {
  constructor(parent = null) {
    this.parent = parent;
  }

  contains(node) {
    for (let current = node; current; current = current.parent) {
      if (current === this) return true;
    }
    return false;
  }
}

const listeners = new Map();
const listen = (type, listener) => {
  listeners.set(type, [...(listeners.get(type) ?? []), listener]);
};
const collapsed = { isCollapsed: true, anchorNode: null, focusNode: null };
let selection = collapsed;
let positionReads = 0;
let activeElement = null;
globalThis.document = {
  get activeElement() {
    positionReads++;
    return activeElement;
  },
  addEventListener: listen,
};
globalThis.window = { addEventListener: listen, getSelection: () => selection };
const fire = (type, times = 1) => {
  for (let index = 0; index < times; index++) {
    for (const listener of listeners.get(type) ?? []) listener();
  }
};

const { useReadingHold } = await import("../src/features/chat/transcript/reading-hold.ts");
const stub = await import("./helpers/react-hook-stub.mjs");

/** One disclosure row: a title toggle beside a body holding a button and prose. */
function mountRow() {
  const row = new FakeNode();
  const title = new FakeNode(row);
  const body = new FakeNode(row);
  const inner = new FakeNode(body);
  const prose = new FakeNode(body);
  const bodyRef = { current: body };
  const hook = () => useReadingHold(bodyRef);
  const view = { hold: stub.__mount(hook) };
  const render = () => {
    view.hold = stub.__render(hook);
    return view.hold;
  };
  return { title, inner, prose, view, render };
}

const outside = new FakeNode();

test.beforeEach(() => {
  activeElement = outside;
  selection = collapsed;
});
test.afterEach(() => stub.__unmount());

test("typing outside a row never queues a reading update on it", () => {
  // #2988: the hub syncs every mounted row on each focus, selection and pointer
  // event. Dispatching an unchanged value still queues an update on the hook
  // until the row renders again, and rows in hidden panes or settled turns can
  // go hours without rendering - one session held 376k of them.
  const { render } = mountRow();
  fire("selectionchange", 500);
  fire("focusin", 20);
  fire("pointerup", 20);
  assert.equal(stub.__dispatches(), 0);
  assert.equal(render().reading, false);
});

test("entering and leaving the body each update the hold exactly once", () => {
  const { inner, render } = mountRow();
  activeElement = inner;
  fire("focusin");
  fire("selectionchange", 50);
  assert.equal(stub.__dispatches(), 1);
  assert.equal(render().reading, true);

  activeElement = outside;
  fire("focusin");
  fire("selectionchange", 50);
  assert.equal(stub.__dispatches(), 2);
  assert.equal(render().reading, false);
});

test("a text selection inside the body holds the level until it collapses", () => {
  const { prose, render } = mountRow();
  selection = { isCollapsed: false, anchorNode: prose, focusNode: outside };
  fire("selectionchange");
  assert.equal(render().reading, true);

  selection = { isCollapsed: true, anchorNode: prose, focusNode: prose };
  fire("selectionchange");
  assert.equal(render().reading, false);
  assert.equal(stub.__dispatches(), 2);
});

test("focus on the title toggle does not count as reading the level", () => {
  // The title stays outside the body, so focusing it before a click completes
  // cannot force the level open.
  const { title, render } = mountRow();
  activeElement = title;
  fire("focusin");
  assert.equal(render().reading, false);
  assert.equal(stub.__dispatches(), 0);
});

test("a hold taken at completion is released by the next event outside the body", () => {
  const { view, render } = mountRow();
  view.hold.holdReading();
  assert.equal(stub.__dispatches(), 1);
  assert.equal(render().reading, true);

  fire("pointerup");
  assert.equal(render().reading, false);
  assert.equal(stub.__dispatches(), 2);
});

test("a completion replayed after a discarded render takes the hold again", () => {
  // Completion holds during render. React can discard that render and replay
  // it from the committed state, so the replay must dispatch again even though
  // the discarded pass already recorded the hold.
  const { view, render } = mountRow();
  view.hold.holdReading();
  view.hold.holdReading();
  assert.equal(stub.__dispatches(), 2);
  assert.equal(render().reading, true);

  // The hold still releases with the next event outside the body.
  fire("pointerup");
  assert.equal(render().reading, false);
});

test("a direct claim reads the DOM without waiting for a document event", () => {
  const { inner, view, render } = mountRow();
  activeElement = inner;
  assert.equal(view.hold.ownsReading(), true);
  view.hold.claimReading();
  assert.equal(render().reading, true);
  view.hold.claimReading();
  assert.equal(stub.__dispatches(), 1);
});

test("a transcript of many rows reads the position once per event and queues nothing", () => {
  // Every row stays mounted; each keystroke used to read focus and selection
  // once per row and queue one update on each of them.
  const rows = Array.from({ length: 200 }, () => mountRow());
  positionReads = 0;
  fire("selectionchange", 10);
  assert.equal(positionReads, 10);
  assert.equal(stub.__dispatches(), 0);

  // Only the row the reader enters changes.
  activeElement = rows[120].inner;
  fire("focusin");
  fire("selectionchange", 10);
  assert.equal(stub.__dispatches(), 1);
});

test("an unmounted row stops receiving reading syncs", () => {
  const { inner } = mountRow();
  stub.__unmount();
  activeElement = inner;
  positionReads = 0;
  fire("focusin");
  // With no level registered, the event does not read the position at all.
  assert.equal(positionReads, 0);
  assert.equal(stub.__dispatches(), 0);
});

test("unmounting one row drops its sync while the remaining rows keep sharing events", () => {
  const remaining = mountRow();
  const leaving = mountRow();
  stub.__unmountLast();

  // Focus into the body of the row that left: the hub still serves the row
  // that remains, but the row that left must not be synced anymore.
  activeElement = leaving.inner;
  positionReads = 0;
  fire("focusin");
  assert.equal(positionReads, 1);
  assert.equal(stub.__dispatches(), 0);

  // The remaining row still takes the hold it should.
  activeElement = remaining.inner;
  fire("focusin");
  assert.equal(stub.__dispatches(), 1);
  assert.equal(remaining.render().reading, true);
});
