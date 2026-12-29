/**
 * Test preload for `plugin-host-process.mjs`.
 *
 * `node:child_process.fork` has no Electron `process.parentPort`, and the
 * host's heartbeat only runs when that port exists. Expose a stand-in port
 * that bridges the host protocol over the regular Node IPC channel:
 * host->parent frames arrive wrapped as `{ __fakeParentPort: message }`, and
 * raw parent->host messages are delivered to the fake port's message
 * listeners as `{ data: message }`.
 */
const listeners = [];

Object.defineProperty(process, "parentPort", {
  configurable: true,
  value: {
    postMessage(message) {
      process.send?.({ __fakeParentPort: message });
    },
    on(event, handler) {
      if (event === "message") listeners.push(handler);
    },
  },
});

process.on("message", (message) => {
  for (const handler of listeners) handler({ data: message });
});
