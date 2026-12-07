import { readMainSourceSync } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { resolve } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
// The real class against a mocked debugger transport: escalation is a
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

test("passive attach keeps the interactive domains off until escalation", () => {
  const attachBlock = cdpSource.match(
    /async attach\(wc: WebContents, options: \{ interactive\?: boolean \} = \{\}\): Promise<void> \{[\s\S]*?\n  \}/,
  )?.[0] ?? "";
  assert.ok(attachBlock.length > 0, "tiered attach not found");
  // The attachment is shared: a later same-guest caller joins the passive
  // setup instead of returning while it is pending, and a caller only resumes
  // on the attachment it waited for.
  assert.match(attachBlock, /const joined = this\.isAttached\(wc\) \? this\.passiveSetup : undefined/);
  assert.match(attachBlock, /if \(joined\) \{[\s\S]*?await this\.settle\(joined, \(\) => this\.passiveSetup === joined\)/);
  assert.match(attachBlock, /await this\.settle\(passive, \(\) => this\.passiveSetup === passive\)/);
  // The unconditional (passive) tier enables only Page + Accessibility.
  const passive = cdpSource.match(
    /private async runPassiveSetup\(wc: WebContents, current: \(\) => boolean\): Promise<void> \{[\s\S]*?\n  \}/,
  )?.[0] ?? "";
  assert.ok(passive.length > 0, "passive setup not found");
  assert.match(passive, /ownedCommand\(wc, current, "Page\.enable"\)/);
  assert.match(passive, /ownedCommand\(wc, current, "Accessibility\.enable"\)/);
  assert.doesNotMatch(passive, /Runtime\.|Console\.|DOM\.|setFocusEmulationEnabled/);
  assert.doesNotMatch(attachBlock, /Runtime\.enable|Console\.enable|DOM\.enable|setFocusEmulationEnabled/);
  // The interactive domains live behind the escalation, one-way.
  const escalation = cdpSource.match(
    /private async escalate\(wc: WebContents\): Promise<void> \{[\s\S]*?\n  \}/,
  )?.[0] ?? "";
  assert.ok(escalation.length > 0, "interactive escalation not found");
  assert.match(escalation, /if \(this\.interactive\) return;/);
  assert.match(escalation, /await this\.settle\(setup, \(\) => this\.interactiveSetup === setup\)/);
  const setup = cdpSource.match(
    /private async runInteractiveSetup\(wc: WebContents, current: \(\) => boolean\): Promise<void> \{[\s\S]*?\n  \}/,
  )?.[0] ?? "";
  assert.match(setup, /ownedCommand\(wc, current, "Runtime\.enable"\)/);
  assert.match(setup, /ownedCommand\(wc, current, "Console\.enable"\)/);
  assert.match(setup, /ownedCommand\(wc, current, "DOM\.enable"\)/);
  assert.match(setup, /ownedCommand\(wc, current, "Emulation\.setFocusEmulationEnabled", \{ enabled: true \}\)/);
  // A setup checks after every command that it still owns the attachment: a
  // retired one sends nothing further and rejects its callers.
  const owned = cdpSource.match(/private async ownedCommand\([\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(owned, /await wc\.debugger\.sendCommand\(method, params\);\s*if \(!current\(\)\) throw attachmentReplaced\(\);/);
  assert.match(cdpSource, /await setup\.done;\s*if \(!owns\(\)\) throw attachmentReplaced\(\);/);
  // A rejected passive command tears the attachment down so nothing half-
  // enabled is left behind, and a detach retires the pending setups.
  assert.match(cdpSource, /done\.catch\(\(\) => \{[^}]*if \(current\(\)\) this\.detach\(wc\);/);
  const detachBlock = cdpSource.match(/  detach\(wc\?: WebContents\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(detachBlock, /this\.passiveSetup = null/);
  assert.match(detachBlock, /this\.interactiveSetup = null/);
});

test("read-only operations attach passively; page-driving operations escalate", () => {
  const snapshotBlock = cdpSource.match(/async snapshot\(wc: WebContents\): Promise<SnapshotResult> \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(snapshotBlock, /await this\.attach\(wc\);/);
  const screenshotBlock = cdpSource.match(/async screenshot\([\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(screenshotBlock, /await this\.attach\(wc\);/);
  for (const method of ["click", "fill", "evaluate"]) {
    const block = cdpSource.match(new RegExp(`async ${method}\\([\\s\\S]*?\\n  \\}`))?.[0] ?? "";
    assert.ok(block.length > 0, `${method} block not found`);
    assert.match(block, /attach\(wc, \{ interactive: true \}\)/, `${method} must escalate`);
  }
  // The generic passthrough infers the tier from the method prefix.
  assert.match(cdpSource, /interactive: methodIsInteractive\(method\)/);
  assert.match(cdpSource, /const INTERACTIVE_CDP_PREFIXES = \["Runtime\.", "Console\.", "DOM\.", "Input\.", "Emulation\."\]/);
  // Reading the console needs message capture, so it escalates too, and it
  // waits for the escalation instead of answering an empty buffer.
  assert.match(hostSource, /await page\.cdp\.attach\(wc, \{ interactive: true \}\);\s*return \{ messages: page\.cdp\.console\(limit\) \}/);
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
    wc: {
      id: 7,
      isDestroyed: () => false,
      getURL: () => "https://example.test/",
      getTitle: () => "Example",
      debugger: transport,
    },
    commands,
    sent: (method) => commands.filter((command) => command.method === method).length,
    at: (method) => commands.findIndex((command) => command.method === method),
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

test("concurrent callers share one passive setup and wait for both domains", async () => {
  const guest = mockedGuest();
  const accessibility = deferred();
  guest.onCommand("Accessibility.enable", () => accessibility.promise);
  const cdp = new BrowserCdp();

  const first = cdp.attach(guest.wc);
  await until(() => guest.sent("Accessibility.enable") === 1);
  // A snapshot and a second attach arrive while Page.enable is acknowledged
  // but Accessibility.enable is still pending.
  const snapshot = cdp.snapshot(guest.wc);
  const second = cdp.attach(guest.wc);
  let settled = 0;
  for (const pending of [first, snapshot, second]) {
    pending.then(() => {
      settled += 1;
    });
  }
  await new Promise((settle) => setTimeout(settle, 25));
  assert.equal(settled, 0, "every caller waits for the passive setup");
  assert.equal(guest.sent("Page.enable"), 1, "one setup is shared");
  assert.equal(
    guest.sent("Accessibility.getFullAXTree"),
    0,
    "no read is issued before the domain is enabled",
  );

  accessibility.resolve({});
  await Promise.all([first, snapshot, second]);
  assert.equal(guest.sent("Accessibility.getFullAXTree"), 1);
  assert.ok(guest.at("Accessibility.getFullAXTree") > guest.at("Accessibility.enable"));
  // The attachment is ready now: a later read does not run the setup again.
  await cdp.attach(guest.wc);
  assert.equal(guest.sent("Page.enable"), 1);
});

test("a rejected passive enable rejects its callers and leaves nothing half-enabled", async () => {
  const guest = mockedGuest();
  let attempts = 0;
  const failing = deferred();
  guest.onCommand("Accessibility.enable", () => {
    attempts += 1;
    return attempts === 1 ? failing.promise : Promise.resolve({});
  });
  const cdp = new BrowserCdp();
  const first = cdp.attach(guest.wc);
  await until(() => guest.sent("Accessibility.enable") === 1);
  // Two more callers join the attachment while its passive setup is pending;
  // the read must not go out through a domain that is not enabled.
  const joined = cdp.attach(guest.wc);
  const read = cdp.send(guest.wc, "Accessibility.getPartialAXTree");
  assert.equal(guest.sent("Accessibility.getPartialAXTree"), 0, "the read waits behind the setup");
  const outcomes = Promise.allSettled([first, joined, read]);
  failing.resolve(Promise.reject(new Error("target closed while handling command")));
  for (const outcome of await outcomes) {
    assert.equal(outcome.status, "rejected");
    assert.match(outcome.reason.message, /target closed/);
  }
  assert.equal(cdp.isAttached(guest.wc), false, "a half-enabled attachment is not left behind");
  assert.equal(guest.wc.debugger.isAttached(), false, "its debugger is detached");

  // The next call attaches again and runs the passive setup from the start.
  await cdp.send(guest.wc, "Accessibility.getFullAXTree");
  assert.equal(guest.sent("Page.enable"), 2, "the passive setup is retried");
  assert.equal(attempts, 2);
  const retried = guest.commands.findLastIndex((command) => command.method === "Accessibility.enable");
  const readAfter = guest.commands.findLastIndex((command) => command.method === "Accessibility.getFullAXTree");
  assert.ok(readAfter > retried, "the read follows the retried enable");
});

test("a passive setup that settles after detach does not ready the next attachment", async () => {
  const guest = mockedGuest();
  const retiredAccessibility = deferred();
  const ownAccessibility = deferred();
  let passiveSetups = 0;
  guest.onCommand("Accessibility.enable", () => {
    passiveSetups += 1;
    return passiveSetups === 1 ? retiredAccessibility.promise : ownAccessibility.promise;
  });
  const cdp = new BrowserCdp();
  const retired = cdp.attach(guest.wc).catch((error) => error);
  await until(() => guest.sent("Accessibility.enable") === 1);
  cdp.detach(guest.wc);
  const own = cdp.attach(guest.wc);
  await until(() => guest.sent("Accessibility.enable") === 2);
  const read = cdp.send(guest.wc, "Accessibility.getFullAXTree");
  let settled = 0;
  for (const pending of [own, read]) {
    pending.then(() => {
      settled += 1;
    });
  }
  retiredAccessibility.resolve({});
  const error = await retired;
  assert.match(error.message, /attachment was replaced/);
  await new Promise((settle) => setTimeout(settle, 25));
  assert.equal(settled, 0, "the retired setup does not ready this attachment");
  assert.equal(guest.sent("Accessibility.getFullAXTree"), 0);

  ownAccessibility.resolve({});
  await Promise.all([own, read]);
  assert.equal(guest.sent("Accessibility.getFullAXTree"), 1);
});

test("a retired passive setup sends nothing further and rejects its caller", async () => {
  const guest = mockedGuest();
  const retiredPage = deferred();
  const ownPage = deferred();
  let pageEnables = 0;
  guest.onCommand("Page.enable", () => {
    pageEnables += 1;
    return pageEnables === 1 ? retiredPage.promise : ownPage.promise;
  });
  const cdp = new BrowserCdp();
  const retired = cdp.attach(guest.wc).catch((error) => error);
  await until(() => guest.sent("Page.enable") === 1);
  cdp.detach(guest.wc);
  const own = cdp.attach(guest.wc);
  await until(() => guest.sent("Page.enable") === 2);

  // The retired setup's first command comes back while the replacement is
  // still waiting for its own.
  retiredPage.resolve({});
  const error = await retired;
  assert.match(error.message, /attachment was replaced/);
  assert.equal(guest.sent("Accessibility.enable"), 0, "a retired setup sends nothing further");
  assert.equal(cdp.isAttached(guest.wc), true, "the replacement keeps the attachment");

  ownPage.resolve({});
  await own;
  assert.deepEqual(
    guest.commands.map((command) => command.method),
    ["Page.enable", "Page.enable", "Accessibility.enable"],
    "the only accessibility enable belongs to the replacement",
  );
});

test("a caller that resumes after its setup was retired rejects", async () => {
  const guest = mockedGuest();
  const accessibility = deferred();
  guest.onCommand("Accessibility.enable", () => accessibility.promise);
  const cdp = new BrowserCdp();
  const first = cdp.attach(guest.wc).catch((error) => error);
  const joined = cdp.attach(guest.wc).catch((error) => error);
  await until(() => guest.sent("Accessibility.enable") === 1);
  // The last enable comes back, and the attachment is retired in the same
  // turn, before either caller resumes on it.
  const retire = accessibility.promise.then(() => cdp.detach(guest.wc));
  accessibility.resolve({});
  await retire;
  for (const error of await Promise.all([first, joined])) {
    assert.match(error.message, /attachment was replaced/);
  }
  assert.equal(cdp.isAttached(guest.wc), false);
});

test("interactive callers share one in-flight setup and wait for focus emulation", async () => {
  const guest = mockedGuest();
  const focus = deferred();
  guest.onCommand("Emulation.setFocusEmulationEnabled", () => focus.promise);
  const cdp = new BrowserCdp();

  const first = cdp.attach(guest.wc, { interactive: true });
  await until(() => guest.sent("Emulation.setFocusEmulationEnabled") === 1);
  // A second escalation and a page-driving command arrive while the first
  // setup is still waiting for focus emulation.
  const second = cdp.attach(guest.wc, { interactive: true });
  const input = cdp.send(guest.wc, "Input.insertText", { text: "x" });
  let settled = 0;
  for (const pending of [first, second, input]) {
    pending.then(() => {
      settled += 1;
    });
  }
  await new Promise((settle) => setTimeout(settle, 25));
  assert.equal(settled, 0, "every interactive caller waits for the setup");
  assert.equal(guest.sent("Runtime.enable"), 1, "one setup is shared");
  assert.equal(guest.sent("Input.insertText"), 0, "no input is issued before focus emulation is ready");

  focus.resolve({});
  await Promise.all([first, second, input]);
  assert.equal(guest.sent("Input.insertText"), 1);
  assert.ok(guest.at("Input.insertText") > guest.at("Emulation.setFocusEmulationEnabled"));
  // The attachment is ready now: a later interactive call skips the setup.
  await cdp.attach(guest.wc, { interactive: true });
  assert.equal(guest.sent("Runtime.enable"), 1);
});

test("a rejected enable leaves the interactive setup retryable", async () => {
  const guest = mockedGuest();
  let attempts = 0;
  guest.onCommand("DOM.enable", () => {
    attempts += 1;
    return attempts === 1 ? Promise.reject(new Error("guest detached")) : Promise.resolve({});
  });
  const cdp = new BrowserCdp();
  await cdp.attach(guest.wc);

  await assert.rejects(cdp.attach(guest.wc, { interactive: true }), /guest detached/);
  assert.equal(
    guest.sent("Emulation.setFocusEmulationEnabled"),
    0,
    "focus emulation is not assumed after a failed enable",
  );
  // The failed setup is not treated as ready: the next interactive call runs
  // it again and only then issues its own command.
  await cdp.send(guest.wc, "Runtime.evaluate", { expression: "1 + 1" });
  assert.equal(attempts, 2);
  assert.equal(guest.sent("Emulation.setFocusEmulationEnabled"), 1);
  assert.ok(guest.at("Runtime.evaluate") > guest.at("Emulation.setFocusEmulationEnabled"));
  await cdp.attach(guest.wc, { interactive: true });
  assert.equal(attempts, 2, "a ready attachment does not run the setup again");
});

test("a setup that settles after detach does not mark the next attachment ready", async () => {
  const guest = mockedGuest();
  const retiredFocus = deferred();
  const ownFocus = deferred();
  let focusSetups = 0;
  guest.onCommand("Emulation.setFocusEmulationEnabled", () => {
    focusSetups += 1;
    return focusSetups === 1 ? retiredFocus.promise : ownFocus.promise;
  });
  const cdp = new BrowserCdp();
  const retired = cdp.attach(guest.wc, { interactive: true }).catch((error) => error);
  await until(() => guest.sent("Emulation.setFocusEmulationEnabled") === 1);
  cdp.detach(guest.wc);
  await cdp.attach(guest.wc);
  retiredFocus.resolve({});
  const error = await retired;
  assert.match(error.message, /attachment was replaced/);

  // The late setup belonged to the retired attachment: this one is passive
  // until an interactive call runs a setup of its own, which input waits for.
  const input = cdp.send(guest.wc, "Input.insertText", { text: "x" });
  await until(() => guest.sent("Emulation.setFocusEmulationEnabled") === 2);
  assert.equal(guest.sent("Input.insertText"), 0, "input waits for this attachment's setup");
  ownFocus.resolve({});
  await input;
  assert.equal(guest.sent("Runtime.enable"), 2);
  assert.ok(guest.at("Input.insertText") > guest.at("Emulation.setFocusEmulationEnabled"));
});

test("a retired interactive setup sends nothing further and rejects its caller", async () => {
  const guest = mockedGuest();
  const retiredRuntime = deferred();
  const ownRuntime = deferred();
  let runtimeEnables = 0;
  guest.onCommand("Runtime.enable", () => {
    runtimeEnables += 1;
    return runtimeEnables === 1 ? retiredRuntime.promise : ownRuntime.promise;
  });
  const cdp = new BrowserCdp();
  const retired = cdp.attach(guest.wc, { interactive: true }).catch((error) => error);
  await until(() => guest.sent("Runtime.enable") === 1);
  cdp.detach(guest.wc);
  const own = cdp.attach(guest.wc, { interactive: true });
  await until(() => guest.sent("Runtime.enable") === 2);

  retiredRuntime.resolve({});
  const error = await retired;
  assert.match(error.message, /attachment was replaced/);
  const interactive = ["Console.enable", "DOM.enable", "Emulation.setFocusEmulationEnabled"];
  for (const method of interactive) {
    assert.equal(guest.sent(method), 0, `a retired setup sends no ${method}`);
  }

  ownRuntime.resolve({});
  await own;
  assert.deepEqual(
    guest.commands.map((command) => command.method).slice(-4),
    ["Runtime.enable", ...interactive],
    "the replacement runs its own setup once",
  );
  // The replacement is ready now: a later interactive call skips the setup.
  await cdp.attach(guest.wc, { interactive: true });
  assert.equal(guest.sent("Runtime.enable"), 2);
});
