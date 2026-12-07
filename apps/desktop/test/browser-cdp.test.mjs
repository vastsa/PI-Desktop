import { readMainSourceSync } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { resolve } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
// The real class against a mocked debugger transport: attach readiness is a
// sequencing property, so it is exercised without a web page or Electron.
const { BrowserCdp } = await import("../electron/main/browser-cdp.ts");

const cdpSource = readFileSync(
  resolve("electron/main/browser-cdp.ts"),
  "utf8",
);
const hostSource = readFileSync(
  resolve("electron/main/browser-host.ts"),
  "utf8",
);

function clampGuestBounds(view, hole) {
  const x = Math.max(view.x, view.x + hole.x);
  const y = Math.max(view.y, view.y + hole.y);
  const right = Math.min(view.x + view.width, view.x + hole.x + hole.width);
  const bottom = Math.min(view.y + view.height, view.y + hole.y + hole.height);
  const width = Math.floor(right - x);
  const height = Math.floor(bottom - y);
  if (width < 1 || height < 1) return null;
  return { x: Math.floor(x), y: Math.floor(y), width, height };
}

function flattenAxTree(nodes) {
  const byId = new Map();
  for (const node of nodes) {
    if (typeof node.nodeId === "string") byId.set(node.nodeId, node);
  }
  const childIds = new Set();
  for (const node of nodes) {
    for (const id of node.childIds ?? []) childIds.add(id);
  }
  const roots = nodes.filter(
    (node) => typeof node.nodeId === "string" && !childIds.has(node.nodeId),
  );
  const uids = new Map();
  const lines = [];
  let next = 1;
  const walk = (node, depth) => {
    if (!node.ignored) {
      const role = node.role?.value?.trim() || "Generic";
      const name = node.name?.value?.trim() ?? "";
      const uid = `e${next}`;
      next += 1;
      if (typeof node.backendDOMNodeId === "number") uids.set(uid, node.backendDOMNodeId);
      const label = name ? `${role} ${JSON.stringify(name)}` : role;
      lines.push(`${"  ".repeat(depth)}- ${uid} ${label}`);
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) walk(child, node.ignored ? depth : depth + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  return { tree: lines.join("\n") || "(empty)", uids };
}

test("CDP allowlist denies cookies, storage, and target methods", () => {
  assert.match(cdpSource, /Page\.captureScreenshot/);
  assert.match(cdpSource, /Accessibility\.getFullAXTree/);
  assert.doesNotMatch(cdpSource, /Network\.getAllCookies/);
  assert.doesNotMatch(cdpSource, /Network\.setCookie/);
  assert.doesNotMatch(cdpSource, /Storage\./);
  assert.doesNotMatch(cdpSource, /"Target\./);
  assert.doesNotMatch(cdpSource, /Fetch\./);
  assert.doesNotMatch(cdpSource, /Page\.navigate/);
  assert.match(cdpSource, /CDP method not allowed/);
});

test("guest bounds are clamped to the plugin view rect", () => {
  assert.match(hostSource, /export function clampGuestBounds/);
  const view = { x: 400, y: 40, width: 360, height: 600 };
  const hole = { x: 0, y: 36, width: 360, height: 564 };
  assert.deepEqual(clampGuestBounds(view, hole), {
    x: 400,
    y: 76,
    width: 360,
    height: 564,
  });
  assert.equal(
    clampGuestBounds(view, { x: -80, y: -10, width: 900, height: 20 })?.x,
    400,
  );
  assert.equal(clampGuestBounds(view, { x: 0, y: 700, width: 10, height: 10 }), null);
});

test("snapshot uids are stable eN handles mapped to backend nodes", () => {
  assert.match(cdpSource, /unknown or stale uid/);
  const { tree, uids } = flattenAxTree([
    {
      nodeId: "1",
      role: { value: "WebArea" },
      childIds: ["2"],
    },
    {
      nodeId: "2",
      role: { value: "button" },
      name: { value: "Submit" },
      backendDOMNodeId: 42,
    },
  ]);
  assert.match(tree, /- e1 WebArea/);
  assert.match(tree, /- e2 button "Submit"/);
  assert.equal(uids.get("e2"), 42);
});

const runtimeSource = readFileSync(
  resolve("electron/main/plugin-runtime.ts"),
  "utf8",
);
const mainSource = readMainSourceSync();

test("browser.reveal is admitted by the plugin host API allowlist", () => {
  const allowlist = runtimeSource.match(/const HOST_API_ALLOWLIST = new Set\(\[([\s\S]*?)\]\);/)?.[1] ?? "";
  assert.match(allowlist, /"browser\.reveal"/);
  assert.match(runtimeSource, /this\.services\.browser\.reveal\(this\.browserSessionId\(pluginId\)\)/);
});

test("in-flight tool.execute session survives the child host-api round trip", () => {
  assert.match(runtimeSource, /private readonly toolInvocations = new PluginToolInvocations/);
  assert.match(runtimeSource, /reveal: async \(\) => \{[\s\S]*browserSessionId\(pluginId\)/);
  assert.match(runtimeSource, /toolInvocations\.begin\(target/);
  assert.match(runtimeSource, /invocationId: invocation\.id/);
  assert.match(runtimeSource, /this\.browserSessionId\(pluginId\)/);
});

test("legacy renderer browser IPC cannot place an unclamped guest", () => {
  const bounds = mainSource.slice(mainSource.indexOf("IPC.invoke.browserSetBounds"));
  const body = bounds.slice(0, bounds.indexOf("\n  handle("));
  assert.doesNotMatch(body, /browserPane\.setBounds/);
  assert.match(body, /Plugin chrome owns the clamped hole/);
  const visible = mainSource.slice(mainSource.indexOf("IPC.invoke.browserSetVisible"));
  const visibleBody = visible.slice(0, visible.indexOf("\n  handle("));
  assert.match(visibleBody, /plugins\.getLoaded\(BROWSER_PLUGIN_ID\)/);
  assert.doesNotMatch(visibleBody, /browserPane\.setVisible/);
});

test("a console read answers only once the guest is attached", () => {
  // A read returns the captured buffer, and nothing is captured before the
  // console domains are enabled, so it has to wait for the attach.
  assert.match(hostSource, /await page\.cdp\.attach\(wc\);\s*return \{ messages: page\.cdp\.console\(limit\) \}/);
});

/** A guest whose debugger records every command; a test can hold or reject one. */
function mockedGuest() {
  const commands = [];
  const behaviors = new Map();
  let attached = false;
  const transport = {
    attach() {
      attached = true;
    },
    detach() {
      attached = false;
    },
    isAttached() {
      return attached;
    },
    on() {},
    off() {},
    sendCommand(method, params) {
      commands.push({ method, params });
      const behavior = behaviors.get(method);
      return behavior ? behavior() : Promise.resolve({});
    },
  };
  return {
    wc: { id: 7, isDestroyed: () => false, debugger: transport },
    commands,
    sent: (method) => commands.filter((command) => command.method === method).length,
    onCommand(method, behavior) {
      behaviors.set(method, behavior);
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Yield to the event loop until the predicate holds. */
async function until(predicate) {
  for (let i = 0; i < 500 && !predicate(); i += 1) {
    await new Promise((settle) => setImmediate(settle));
  }
  assert.ok(predicate(), "condition not reached");
}

test("a caller waits for the attach to finish before it uses the guest", async () => {
  const guest = mockedGuest();
  const focus = deferred();
  guest.onCommand("Emulation.setFocusEmulationEnabled", () => focus.promise);
  const cdp = new BrowserCdp();

  const first = cdp.attach(guest.wc);
  await until(() => guest.sent("Emulation.setFocusEmulationEnabled") === 1);
  // Input and a second attach arrive while the first one is still waiting
  // for focus emulation.
  const second = cdp.attach(guest.wc);
  const input = cdp.send(guest.wc, "Input.insertText", { text: "x" });
  let settled = 0;
  for (const pending of [first, second, input]) {
    pending.then(() => {
      settled += 1;
    });
  }
  await new Promise((settle) => setTimeout(settle, 25));
  assert.equal(settled, 0, "every caller waits for the attach");
  assert.equal(guest.sent("Runtime.enable"), 1, "one attach is shared");
  assert.equal(guest.sent("Input.insertText"), 0, "no input is issued before focus emulation is ready");

  focus.resolve({});
  await Promise.all([first, second, input]);
  assert.equal(guest.sent("Input.insertText"), 1);
  assert.ok(
    guest.commands.findIndex((command) => command.method === "Input.insertText") >
      guest.commands.findIndex((command) => command.method === "Emulation.setFocusEmulationEnabled"),
  );
});

test("a rejected enable rejects the caller and the next call attaches again", async () => {
  const guest = mockedGuest();
  let attempts = 0;
  guest.onCommand("Console.enable", () => {
    attempts += 1;
    return attempts === 1 ? Promise.reject(new Error("target closed while handling command")) : Promise.resolve({});
  });
  const cdp = new BrowserCdp();

  await assert.rejects(cdp.attach(guest.wc), /target closed/);
  assert.equal(cdp.isAttached(guest.wc), false, "a half-enabled attachment is not left behind");
  assert.equal(guest.wc.debugger.isAttached(), false, "its debugger is detached");
  assert.equal(guest.sent("Emulation.setFocusEmulationEnabled"), 0, "focus emulation is not assumed after a failed enable");

  // The next call attaches again and runs every enable before its own command.
  await cdp.send(guest.wc, "Input.insertText", { text: "x" });
  assert.equal(attempts, 2);
  const methods = guest.commands.map((command) => command.method);
  assert.deepEqual(methods, [
    "Runtime.enable", "Console.enable",
    "Runtime.enable", "Console.enable", "Page.enable", "DOM.enable", "Accessibility.enable",
    "Emulation.setFocusEmulationEnabled", "Input.insertText",
  ]);
});

test("a retired attach sends nothing further and rejects its caller", async () => {
  const guest = mockedGuest();
  const retiredRuntime = deferred();
  const ownRuntime = deferred();
  let runtimeEnables = 0;
  guest.onCommand("Runtime.enable", () => {
    runtimeEnables += 1;
    return runtimeEnables === 1 ? retiredRuntime.promise : ownRuntime.promise;
  });
  const cdp = new BrowserCdp();
  const retired = cdp.attach(guest.wc).catch((error) => error);
  await until(() => guest.sent("Runtime.enable") === 1);
  cdp.detach(guest.wc);
  const own = cdp.attach(guest.wc);
  await until(() => guest.sent("Runtime.enable") === 2);

  // The retired attach's first command comes back while the replacement is
  // still waiting for its own.
  retiredRuntime.resolve({});
  const error = await retired;
  assert.match(error.message, /attachment was replaced/);
  assert.deepEqual(
    guest.commands.map((command) => command.method),
    ["Runtime.enable", "Runtime.enable"],
    "a retired attach sends nothing to the replacement",
  );

  ownRuntime.resolve({});
  await own;
  assert.equal(cdp.isAttached(guest.wc), true);
  assert.equal(guest.sent("Emulation.setFocusEmulationEnabled"), 1);
});

test("a caller that resumes after its attach was retired rejects", async () => {
  const guest = mockedGuest();
  const focus = deferred();
  guest.onCommand("Emulation.setFocusEmulationEnabled", () => focus.promise);
  const cdp = new BrowserCdp();
  const first = cdp.attach(guest.wc).catch((error) => error);
  const joined = cdp.attach(guest.wc).catch((error) => error);
  await until(() => guest.sent("Emulation.setFocusEmulationEnabled") === 1);
  // The last enable comes back, and the attachment is retired in the same
  // turn, before either caller resumes on it.
  const retire = focus.promise.then(() => cdp.detach(guest.wc));
  focus.resolve({});
  await retire;
  for (const error of await Promise.all([first, joined])) {
    assert.match(error.message, /attachment was replaced/);
  }
  assert.equal(cdp.isAttached(guest.wc), false);
});
