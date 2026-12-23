// Run with node --expose-gc after building @pi-desktop/racp and its dependencies.
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { harness, OWNER_TOKEN } from "../packages/racp/dist/test-harness.js";

assert.ok(global.gc, "Run with node --expose-gc");
const { host, connect } = await harness();
const sessionId = "s1";
const initial = await connect(OWNER_TOKEN);
const { snapshot } = await initial.client.request("session/attach", { sessionId });
await initial.client.close();

function complete(index) {
  host.ingest({
    sessionId, turnId: "rt_1", ts: Date.now(),
    event: { type: "tool_end", toolCallId: "tool-" + index, result: "x".repeat(2 * host.limits.maxFrameBytes) },
  });
}

// Sample the retained log before reconnecting, without a subscriber or transport buffers.
global.gc();
const before = process.memoryUsage().heapUsed;
for (let index = 0; index < 8; index++) complete(index);
global.gc();
const retained = process.memoryUsage().heapUsed - before;

const { client, events } = await connect(OWNER_TOKEN);
try {
  const { replayComplete } = await client.request("events/subscribe", { scope: "session", sessionId, after: snapshot.cursor });
  assert.equal(replayComplete, true);
  await setImmediate();
  assert.equal(events.length, 8);
  for (const [index, event] of events.entries()) {
    assert.equal(event.sequence, index + 1);
    assert.equal(event.payload.itemId, "tool-" + index);
    assert.equal(event.payload.truncated, true);
    assert.equal(event.payload.preview.length, 2_000);
  }
  // Sliced previews pin at least 16 MiB here. Allow ample overhead for the eight small envelopes.
  assert.ok(retained < 4 * 1024 * 1024, `Replay retained ${retained} bytes after GC`);
  console.log(`Replayed 8 truncated items, retained heap delta ${retained} bytes`);
} finally {
  await client.close();
  host.dispose();
}
