import assert from "node:assert/strict";
import test from "node:test";
import { attachRendererHealthPort } from "../electron/shared/renderer-health.ts";
import { createRendererStallMonitor, PROBE_INTERVAL_MS } from "../electron/main/renderer-stall-monitor.ts";

function fixture() {
  let now = 0;
  const probes = [];
  const prompts = [];
  const errors = [];
  const state = { foreground: true, current: true, resets: 0 };
  const monitor = createRendererStallMonitor({
    canRecover: () => state.current,
    isForeground: () => state.foreground,
    probe: id => probes.push(id),
    confirm: (reason, elapsedMs, signal) => {
      const answer = Promise.withResolvers();
      prompts.push({ reason, elapsedMs, signal, ...answer });
      return answer.promise;
    },
    recover: () => state.resets++,
    onError: stage => errors.push(stage),
  });
  const advance = (ms) => {
    for (let elapsed = 0; elapsed < ms; elapsed += PROBE_INTERVAL_MS) monitor.tick(now += PROBE_INTERVAL_MS);
  };
  const jump = ms => monitor.tick(now += ms);
  const reply = (phase, id = probes.at(-1)) => monitor.reply({ id, phase });
  advance(PROBE_INTERVAL_MS);
  return { state, probes, prompts, errors, monitor, advance, jump, reply };
}

test("a blocked renderer gets one outstanding probe and a safe native choice before recovery", async () => {
  const f = fixture();
  f.advance(8_000);
  assert.equal(f.prompts.length, 0);
  f.advance(2_000);
  const [prompt] = f.prompts;
  assert.equal(prompt.reason, "event-loop");
  assert.equal(prompt.elapsedMs, 10_000);
  f.advance(30_000);
  f.monitor.request();
  assert.equal(f.prompts.length, 1);
  assert.equal(f.probes.length, 1);
  assert.equal(f.state.resets, 0);
  // A native sheet may take focus from the window until it closes.
  f.state.foreground = false;
  f.monitor.blur();
  prompt.resolve(true);
  await prompt.promise;
  assert.equal(f.state.resets, 1);
  f.state.foreground = true;
  f.advance(90_000);
  assert.equal(f.prompts.length, 1, "no second recovery while waiting for renderer exit");
});

test("distinguishes missing animation frames and withdraws an obsolete dialog on recovery", async () => {
  const f = fixture();
  f.reply("alive");
  f.advance(10_000);
  const [prompt] = f.prompts;
  assert.equal(prompt.reason, "animation-frame");
  f.reply("frame", 0);
  f.reply("unknown");
  f.monitor.reply(null);
  assert.equal(prompt.signal.aborted, false);
  f.reply("frame");
  assert.ok(prompt.signal.aborted);
  prompt.resolve(true);
  await prompt.promise;
  assert.equal(f.state.resets, 0);
});

test("background time, an occluded document, suspend and brief stalls do not count", () => {
  const f = fixture();
  f.advance(8_000);
  f.monitor.blur();
  f.state.foreground = false;
  f.advance(60_000);
  f.state.foreground = true;
  f.advance(8_000);
  f.jump(300_000);
  f.advance(8_000);
  f.reply("hidden");
  f.advance(8_000);
  f.reply("frame");
  assert.equal(f.prompts.length, 0);
  f.advance(12_000);
  assert.equal(f.prompts.length, 1);
});

test("wait is non-destructive, rate limited, and does not disable manual tray recovery", async () => {
  const f = fixture();
  f.advance(10_000);
  f.prompts[0].resolve(false);
  await f.prompts[0].promise;
  f.advance(30_000);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.state.resets, 0);
  f.monitor.request();
  const manual = f.prompts[1];
  assert.equal(manual.reason, "tray");
  f.reply("frame"); // frame scheduling alone cannot prove pixels reached the display
  manual.resolve(true);
  await manual.promise;
  assert.equal(f.state.resets, 1);
});

test("navigation, replacement, shutdown and dialog errors never terminate a new renderer", async () => {
  for (const action of ["dispose", "replace", "failure"]) {
    const f = fixture();
    f.advance(10_000);
    const [prompt] = f.prompts;
    if (action === "dispose") f.monitor.dispose();
    if (action === "replace") f.state.current = false;
    if (action === "failure") {
      prompt.reject(new Error("native dialog failed"));
      await prompt.promise.catch(() => {});
      assert.deepEqual(f.errors, ["confirm"]);
    } else {
      prompt.resolve(true);
      await prompt.promise;
      f.monitor.request();
      f.advance(90_000);
      assert.equal(f.prompts.length, 1);
    }
    assert.equal(f.state.resets, 0);
  }
});

test("preload answers only valid probes, reports occlusion and releases the port on navigation", () => {
  const page = new EventTarget();
  page.document = Object.assign(new EventTarget(), { hidden: false });
  let frame;
  page.requestAnimationFrame = callback => { frame = callback; return 1; };
  page.cancelAnimationFrame = () => { frame = undefined; };
  const replies = [];
  const port = { postMessage: data => replies.push(data), close: () => replies.push("closed") };
  attachRendererHealthPort(port, page);
  port.onmessage({ data: "bad" });
  port.onmessage({ data: 1 });
  frame();
  port.onmessage({ data: 2 });
  page.document.hidden = true;
  page.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(frame, undefined);
  port.onmessage({ data: 3 });
  page.document.hidden = false;
  port.onmessage({ data: 4 });
  page.dispatchEvent(new Event("pagehide"));
  assert.equal(frame, undefined);
  assert.deepEqual(replies, [
    { id: 1, phase: "alive" }, { id: 1, phase: "frame" },
    { id: 2, phase: "alive" }, { id: 2, phase: "hidden" },
    { id: 3, phase: "hidden" }, { id: 4, phase: "alive" }, "closed",
  ]);
});
