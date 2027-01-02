import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { WebSocket } from "ws";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { bindRacpWebSocket } = await import("@pi-desktop/racp");
const { harness, OWNER_TOKEN } = await import("@pi-desktop/racp/test-harness");
const { connect } = await import("../webui/racp.ts");

const until = async (check, label) => {
  for (let i = 0; i < 300; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
};

test("a page opened before the Host is up connects by itself, and returning to it reconnects", { timeout: 15_000 }, async (t) => {
  const h = await harness();
  const bind = (port) => bindRacpWebSocket({ server: h.server, authenticator: h.authenticator, port, log: () => undefined });
  let binding = await bind(0);
  const { port } = binding.address;
  await binding.close();

  const saved = {};
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const view = new EventTarget();
  const globals = {
    document: page, window: view, location: { origin: `http://127.0.0.1:${port}` },
    // The browser's cookie, as the credential this listener reads.
    WebSocket: class extends WebSocket {
      constructor(url, protocols) { super(url, protocols, { headers: { Authorization: `Bearer ${OWNER_TOKEN}` } }); }
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  const states = [];
  let changes = 0;
  const link = connect({ onState: (state) => states.push(state), onChange: () => { changes += 1; } });
  t.after(async () => {
    await link.close();
    await binding.close();
    for (const [name, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  });

  await assert.rejects(link.open());
  binding = await bind(port);
  view.dispatchEvent(new Event("online"));
  await until(() => states.at(-1) === "connected" && changes > 0, "first connection");
  assert.equal((await link.call("session/list", {})).sessions.length, 1);
  // The Host stream was opened too, although the first attempt never got that far.
  const before = changes;
  h.host.publishSessionChange("session.changed", h.sessions.get("s1"));
  await until(() => changes > before, "Host event");

  await binding.close();
  await until(() => states.at(-1) === "reconnecting", "loss");
  binding = await bind(port);
  page.dispatchEvent(new Event("visibilitychange"));
  await until(() => states.at(-1) === "connected", "return");

  await link.close();
  const settled = states.length;
  view.dispatchEvent(new Event("online"));
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(states.length, settled);
});
