import assert from "node:assert/strict";
import test from "node:test";
import { createLiveInput } from "../src/theme-preview/live-input.ts";

const space = { code: "Space", key: " " };

test("design mode intercepts Space on non-text targets and pans until release", () => {
  const input = createLiveInput();
  assert.equal(input.keyDown(space, false), "space");
  assert.equal(input.pointerDown(0), "pan");
  assert.equal(input.panning, true);
  input.pointerUp();
  assert.equal(input.panning, false);
  assert.equal(input.interceptsPointer, true);
});

test("design mode leaves Space alone on text targets", () => {
  const input = createLiveInput();
  assert.equal(input.keyDown(space, true), null);
  assert.equal(input.pointerDown(0), "block");
  assert.equal(input.panning, false);
});

test("interact mode lets native Space reach controls and never pans", () => {
  const input = createLiveInput();
  input.setMode("interact");
  assert.equal(input.keyDown(space, false), null);
  assert.equal(input.interceptsPointer, false);
  assert.equal(input.pointerDown(0), "pass");
  assert.equal(input.panning, false);
});

test("switching modes clears held Space and any active pan", () => {
  const input = createLiveInput();
  assert.equal(input.keyDown(space, false), "space");
  assert.equal(input.pointerDown(0), "pan");
  input.setMode("interact");
  assert.equal(input.panning, false);
  assert.equal(input.pointerDown(0), "pass");
  input.setMode("design");
  assert.equal(input.keyDown(space, false), "space");
  input.keyUp(space);
  input.setMode("interact");
  assert.equal(input.pointerDown(0), "pass");
  assert.equal(input.panning, false);
});

test("blur and pointer release clear held Space and pan state", () => {
  const input = createLiveInput();
  assert.equal(input.keyDown(space, false), "space");
  assert.equal(input.pointerDown(0), "pan");
  input.blur();
  assert.equal(input.panning, false);
  assert.equal(input.pointerDown(0), "block");
  assert.equal(input.keyDown(space, false), "space");
  assert.equal(input.pointerDown(0), "pan");
  input.pointerUp();
  assert.equal(input.panning, false);
});
