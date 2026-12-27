import assert from "node:assert/strict";
import test from "node:test";
import {
  createUpwardWheelIntent,
  isUpwardWheel,
  UPWARD_WHEEL_INTENT_FRAMES,
} from "../src/lib/upward-wheel-intent.ts";

const wheel = (overrides = {}) => ({
  type: "wheel", deltaX: 0, deltaY: -120, ctrlKey: false, shiftKey: false,
  defaultPrevented: false, ...overrides,
});

function setup() {
  const frames = new Map();
  let next = 1;
  const intent = createUpwardWheelIntent(
    (callback) => { frames.set(next, callback); return next++; },
    (handle) => frames.delete(handle),
  );
  const renderFrame = () => {
    const due = [...frames.values()];
    frames.clear();
    for (const callback of due) callback();
  };
  return { intent, frames, renderFrame };
}

test("only a vertical upward wheel with room above carries intent", () => {
  assert.equal(isUpwardWheel(wheel(), 500), true);
  assert.equal(isUpwardWheel(wheel(), 0), false);
  for (const overrides of [
    { deltaY: 120 }, { deltaY: 0 }, { deltaX: -200 },
    { ctrlKey: true }, { shiftKey: true }, { defaultPrevented: true },
  ]) assert.equal(isUpwardWheel(wheel(overrides), 500), false, JSON.stringify(overrides));
});

test("an upward wheel is claimed once by the upward movement it caused", () => {
  const { intent, frames } = setup();
  intent.note(wheel(), 500);
  assert.equal(intent.consume(500, 500), false);
  assert.equal(intent.consume(500, 620), false);
  assert.equal(intent.consume(500, 380), true);
  assert.equal(intent.consume(380, 300), false);
  assert.equal(frames.size, 0);
});

test("movement without a wheel is never claimed", () => {
  assert.equal(setup().intent.consume(500, 380), false);
});

test("an unclaimed wheel expires after a bounded number of rendered frames", () => {
  const { intent, frames, renderFrame } = setup();
  intent.note(wheel(), 500);
  for (let i = 1; i < UPWARD_WHEEL_INTENT_FRAMES; i += 1) renderFrame();
  assert.equal(frames.size, 1);
  renderFrame();
  assert.equal(frames.size, 0);
  assert.equal(intent.consume(500, 380), false);
});

test("later opposing input and an explicit clear retire the wheel", () => {
  const { intent, frames } = setup();
  for (const retire of [
    () => intent.note(wheel({ deltaY: 120 }), 500),
    () => intent.note({ type: "pointerdown" }, 500),
    () => intent.clear(),
  ]) {
    intent.note(wheel(), 500);
    retire();
    assert.equal(frames.size, 0);
    assert.equal(intent.consume(500, 380), false);
  }
});
