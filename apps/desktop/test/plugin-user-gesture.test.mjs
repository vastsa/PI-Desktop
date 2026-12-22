import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  PLUGIN_USER_GESTURE_MS,
  hasFreshPluginUserGesture,
  resetPluginUserGestures,
  trackPluginUserGesture,
} = await import("../electron/main/plugin-user-gesture.ts");

/** Minimal stand-in for the WebContents surface the tracker observes. */
function fakeContents(id) {
  const listeners = new Map();
  return {
    id,
    on(type, handler) {
      listeners.set(type, handler);
    },
    once(type, handler) {
      listeners.set(type, handler);
    },
    emit(type, ...args) {
      listeners.get(type)?.(...args);
    },
  };
}

test.beforeEach(() => resetPluginUserGestures());

test("a real input event on a plugin surface counts as a user gesture for a short window", () => {
  const contents = fakeContents(41);
  trackPluginUserGesture(contents);
  assert.equal(hasFreshPluginUserGesture(41), false);
  contents.emit("input-event", {}, { type: "mouseDown" });
  const now = Date.now();
  assert.equal(hasFreshPluginUserGesture(41, now), true);
  assert.equal(hasFreshPluginUserGesture(41, now + PLUGIN_USER_GESTURE_MS), true);
  assert.equal(hasFreshPluginUserGesture(41, now + PLUGIN_USER_GESTURE_MS + 1), false);
  // Observations belong to one surface, never to another sender.
  assert.equal(hasFreshPluginUserGesture(42, now), false);
  assert.equal(hasFreshPluginUserGesture(undefined, now), false);
});

test("non-activation input does not count and a destroyed surface forgets its gesture", () => {
  const contents = fakeContents(43);
  trackPluginUserGesture(contents);
  contents.emit("input-event", {}, { type: "mouseMove" });
  assert.equal(hasFreshPluginUserGesture(43), false);
  contents.emit("input-event", {}, { type: "keyDown" });
  assert.equal(hasFreshPluginUserGesture(43), true);
  contents.emit("destroyed");
  assert.equal(hasFreshPluginUserGesture(43), false);
});

test("panel windows and docked views both report real input to the panel bridge", () => {
  const panel = readFileSync(
    new URL("../electron/main/plugin-panel-host.ts", import.meta.url),
    "utf8",
  );
  const views = readFileSync(
    new URL("../electron/main/plugin-view-host.ts", import.meta.url),
    "utf8",
  );
  assert.match(panel, /trackPluginUserGesture\(win\.webContents\)/);
  assert.match(panel, /hasFreshPluginUserGesture\(event\.sender\.id\)/);
  assert.match(panel, /userGesture: true/);
  assert.match(views, /trackPluginUserGesture\(view\.webContents\)/);
});
