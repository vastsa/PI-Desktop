import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { installDeferredBoundsRefit } from "../electron/main/window-bounds-defer.ts";

// Deterministic stand-in for the timer API the installer injects, so the
// settle timing is asserted exactly instead of slept through.
function fakeScheduler() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout(callback, delayMs) {
      const id = nextId++;
      pending.set(id, { callback, dueAt: now + delayMs });
      return id;
    },
    clearTimeout(timer) {
      pending.delete(timer);
    },
    tick(ms) {
      now += ms;
      for (const [id, entry] of [...pending]) {
        if (entry.dueAt <= now) {
          pending.delete(id);
          entry.callback();
        }
      }
    },
  };
}

function fixture(settleMs = 220) {
  const window = new EventEmitter();
  let refits = 0;
  const timers = fakeScheduler();
  installDeferredBoundsRefit(
    window,
    () => {
      refits += 1;
    },
    settleMs,
    timers,
  );
  return { window, timers, refitCount: () => refits };
}

test("a drag-to-restore never refits mid-gesture; it lands once the window settles", () => {
  const f = fixture();
  f.window.emit("unmaximize");
  // The pointer is still moving the window: each move pushes the refit back.
  f.timers.tick(200);
  f.window.emit("move");
  f.timers.tick(200);
  f.window.emit("move");
  assert.equal(f.refitCount(), 0, "must not refit while the drag is still moving");
  // Pointer released; the settle window finally elapses.
  f.timers.tick(219);
  assert.equal(f.refitCount(), 0);
  f.timers.tick(1);
  assert.equal(f.refitCount(), 1, "refit lands after the drag goes quiet");
  // A later drag does not re-trigger an already-settled refit.
  f.window.emit("move");
  f.timers.tick(1000);
  assert.equal(f.refitCount(), 1, "moves after settling do not re-refit");
});

test("a non-drag unmaximize still refits after one settle window", () => {
  const f = fixture();
  f.window.emit("unmaximize");
  f.timers.tick(219);
  assert.equal(f.refitCount(), 0);
  f.timers.tick(1);
  assert.equal(f.refitCount(), 1, "the #544 work-area clamp is preserved");
});

test("closing the window drops a pending refit and removes its listeners", () => {
  const f = fixture();
  f.window.emit("unmaximize");
  f.window.emit("closed");
  f.timers.tick(5000);
  assert.equal(f.refitCount(), 0, "a disposed refit never fires");
  assert.equal(f.window.listenerCount("unmaximize"), 0);
  assert.equal(f.window.listenerCount("move"), 0);
  assert.equal(f.window.listenerCount("closed"), 0);
});
