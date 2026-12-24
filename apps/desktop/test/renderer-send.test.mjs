import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sendToLiveRenderer } from "../electron/main/renderer-send.ts";

function createWindow(overrides = {}) {
  const sent = [];
  const window = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      isCrashed: () => false,
      mainFrame: { isDestroyed: () => false },
      send: (channel, payload) => sent.push({ channel, payload }),
      ...overrides.webContents,
    },
    ...overrides.window,
  };
  return { window, sent };
}

describe("sendToLiveRenderer", () => {
  it("sends and returns true when window, webContents, and mainFrame are live", () => {
    const { window, sent } = createWindow();
    assert.equal(sendToLiveRenderer(window, "agent:event", { ok: true }), true);
    assert.deepEqual(sent, [{ channel: "agent:event", payload: { ok: true } }]);
  });

  it("skips sending when window or webContents is unavailable, destroyed, or crashed", () => {
    assert.equal(sendToLiveRenderer(null, "agent:event", {}), false);
    assert.equal(sendToLiveRenderer(undefined, "agent:event", {}), false);

    const destroyedWindow = createWindow({ window: { isDestroyed: () => true } });
    assert.equal(sendToLiveRenderer(destroyedWindow.window, "agent:event", {}), false);
    assert.equal(destroyedWindow.sent.length, 0);

    const destroyedContents = createWindow({ webContents: { isDestroyed: () => true } });
    assert.equal(sendToLiveRenderer(destroyedContents.window, "agent:event", {}), false);
    assert.equal(destroyedContents.sent.length, 0);

    const crashedContents = createWindow({ webContents: { isCrashed: () => true } });
    assert.equal(sendToLiveRenderer(crashedContents.window, "agent:event", {}), false);
    assert.equal(crashedContents.sent.length, 0);
  });

  it("skips sending when mainFrame is null, destroyed, or throws on access", () => {
    const nullFrame = createWindow({ webContents: { mainFrame: null } });
    assert.equal(sendToLiveRenderer(nullFrame.window, "agent:event", {}), false);
    assert.equal(nullFrame.sent.length, 0);

    const destroyedFrame = createWindow({
      webContents: { mainFrame: { isDestroyed: () => true } },
    });
    assert.equal(sendToLiveRenderer(destroyedFrame.window, "agent:event", {}), false);
    assert.equal(destroyedFrame.sent.length, 0);

    const throwingGetter = createWindow();
    Object.defineProperty(throwingGetter.window.webContents, "mainFrame", {
      get() {
        throw new Error("Render frame was disposed");
      },
    });
    assert.equal(sendToLiveRenderer(throwingGetter.window, "agent:event", {}), false);
    assert.equal(throwingGetter.sent.length, 0);
  });

  it("returns false when send throws during a teardown race", () => {
    const throwingSend = createWindow({
      webContents: {
        send: () => {
          throw new Error("Render frame was disposed");
        },
      },
    });
    assert.equal(sendToLiveRenderer(throwingSend.window, "agent:event", {}), false);
  });
});
