import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow, type WebContents } from "electron";
import { BrowserHost } from "../../apps/desktop/electron/main/browser-host";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";

const artifactDir = process.env.BROWSER_CDP_TIERS_ARTIFACT_DIR;
if (!artifactDir) throw new Error("BROWSER_CDP_TIERS_ARTIFACT_DIR is required");
app.setPath("userData", join(artifactDir, "profile"));
const stage = (value: string) => appendFileSync(join(artifactDir, "progress.log"), `${value}\n`);

/** A guest with a button and an input, so each tier has something real to read or drive. */
const PAGE = `<!doctype html><html><body>
  <button id="probe" onclick="this.textContent='clicked';this.dataset.clicked='1'">idle</button>
  <input id="field" placeholder="type here" />
</body></html>`;

/** Everything a read-only caller may send; none of it drives the page. */
const PASSIVE_METHODS = new Set([
  "Page.enable",
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  "Page.getLayoutMetrics",
  "Page.captureScreenshot",
  "Page.reload",
]);

/** Enabled once per attachment by the escalation, before any page-driving command. */
const ESCALATION_DOMAINS = ["Runtime.enable", "Console.enable", "DOM.enable"];

/** Record every CDP command BrowserCdp sends to this guest. */
function recordCommands(wc: WebContents): string[] {
  const sent: string[] = [];
  const transport = wc.debugger as unknown as {
    sendCommand: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  };
  const send = transport.sendCommand.bind(transport);
  transport.sendCommand = (method, params) => {
    sent.push(method);
    return send(method, params);
  };
  return sent;
}

const count = (sent: string[], method: string) => sent.filter((candidate) => candidate === method).length;

function uidFromTree(tree: string, role: string): string | undefined {
  const line = tree
    .split("\n")
    .find((candidate) => new RegExp(`- e\\d+ ${role}`, "i").test(candidate));
  return line?.match(/- (e\d+)/)?.[1];
}

async function main() {
  stage("app-ready");
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(PAGE);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");

  // The production host and pane drive the guest, so the contract covers the
  // path a plugin call takes, not only the CDP session underneath it.
  const window = new BrowserWindow({ width: 900, height: 650, show: true, alwaysOnTop: true });
  await window.loadURL("data:text/html,%3Cbody%3E");
  const panes: BrowserPane[] = [];
  const host = new BrowserHost({
    createPane: (onState, onOpenUrl) => {
      const pane = new BrowserPane(onState, onOpenUrl);
      panes.push(pane);
      return pane;
    },
    isPluginLoaded: () => true,
    getFileRoots: async () => [],
    onState: () => {},
  });
  const session = "cdp-tiers";
  let passive: string[] = [];
  let interactive: string[] = [];
  let consoleRead: (string | undefined)[] = [];
  try {
    host.setWindow(window);
    host.setChromeSurface({
      pluginId: "pi.browser",
      viewId: "browser",
      visible: true,
      bounds: { x: 0, y: 0, width: 880, height: 630 },
    });
    host.setGuestHole("pi.browser", { x: 0, y: 0, width: 880, height: 630 });
    host.setChromeSession(session, "page");
    await host.navigate({ url: `http://127.0.0.1:${address.port}/` }, session);
    const wc = panes[0].getWebContents();
    assert(wc, "guest WebContents");
    wc.setBackgroundThrottling(false);
    // click() resolves the element's box in the page viewport and needs a
    // laid-out guest whose window is visible.
    window.show();
    window.moveTop();
    window.focus();
    const sent = recordCommands(wc);
    stage("guest-loaded");

    // Read-only tier: snapshots, screenshots and a reload on one attachment.
    const first = await host.snapshot(session);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const second = await host.snapshot(session);
    const viewport = await host.screenshot({}, session);
    const fullPage = await host.screenshot({ fullPage: true }, session);
    const reloaded = once(wc, "did-finish-load");
    await host.cdpCommand("Page.reload", undefined, session);
    await reloaded;
    const third = await host.snapshot(session);
    passive = [...sent];

    assert.equal(sent[0], "Page.enable", "navigation itself does not attach");
    assert.equal(count(passive, "Page.enable"), 1, "the passive domains are enabled once");
    assert.equal(count(passive, "Accessibility.enable"), 1, "the passive domains are enabled once");
    assert.equal(count(passive, "Accessibility.getFullAXTree"), 3, "every snapshot read the tree");
    assert.deepEqual(
      passive.filter((method) => !PASSIVE_METHODS.has(method)),
      [],
      "a read-only call enabled an interactive domain",
    );
    for (const [label, snapshot] of [["first", first], ["second", second], ["after reload", third]] as const) {
      assert.match(snapshot.tree, /button "idle"/, `${label} snapshot lists the button`);
      assert.match(snapshot.tree, /textbox/i, `${label} snapshot lists the input`);
    }
    for (const [label, shot] of [["viewport", viewport], ["full page", fullPage]] as const) {
      assert.equal(shot.mimeType, "image/jpeg");
      assert.match(shot.data, /^\/9j\//, `${label} screenshot is a JPEG`);
    }
    stage(`passive: ${JSON.stringify(passive)}`);

    // A passive attachment does not capture the console. The first read after
    // it escalates, and enabling Runtime replays what the page logged in the
    // meantime, so the read is answered right away and is not empty.
    await wc.executeJavaScript("console.log('logged while passive')", true);
    const read = await host.console(50, session);
    consoleRead = read.messages.map((message) => message.text);
    assert.ok(
      consoleRead.includes("logged while passive"),
      "the first console read after a passive snapshot returns what the page logged",
    );
    const escalation = sent.slice(passive.length);
    assert.deepEqual(
      escalation,
      [...ESCALATION_DOMAINS, "Emulation.setFocusEmulationEnabled"],
      "the console read enables the interactive set once",
    );
    stage(`console read: ${JSON.stringify(consoleRead)}`);

    // Interactive tier: page-driving calls use the escalated attachment and
    // enable nothing again (click() only re-asserts focus emulation itself).
    assert.equal(await host.evaluate("1 + 1", session), 2, "escalated evaluate works");
    const buttonUid = uidFromTree(third.tree, "button");
    const fieldUid = uidFromTree(third.tree, "textbox");
    assert.ok(buttonUid, "button uid");
    assert.ok(fieldUid, "input uid");
    await host.click(buttonUid, session);
    const clicked = await wc.executeJavaScript(
      "document.getElementById('probe').dataset.clicked === '1'",
      true,
    );
    await host.fill(fieldUid, "typed", session);
    const filled = await wc.executeJavaScript("document.getElementById('field').value", true);
    interactive = sent.slice(passive.length + escalation.length);

    assert.equal(clicked, true, "escalated click reaches the page");
    assert.equal(filled, "typed", "escalated fill reaches the page");
    assert.deepEqual(
      interactive.filter((method) => method.endsWith(".enable") || method === "Emulation.setFocusEmulationEnabled"),
      ["Emulation.setFocusEmulationEnabled", "Emulation.setFocusEmulationEnabled"],
      "no domain is enabled a second time",
    );
    for (const method of [
      "Runtime.evaluate",
      "DOM.resolveNode",
      "Input.dispatchMouseEvent",
      "Runtime.callFunctionOn",
    ]) {
      assert.ok(interactive.includes(method), `${method} missing`);
    }
    stage(`interactive: ${JSON.stringify(interactive)}`);
  } finally {
    host.dispose();
    window.destroy();
    server.close();
  }

  console.log(
    `BROWSER_CDP_TIERS ${JSON.stringify({
      ok: true,
      electron: process.versions.electron,
      passive,
      consoleRead,
      interactive,
    })}`,
  );
  stage("done");
}

app.whenReady().then(main).catch((error: unknown) => {
  console.error("BROWSER_CDP_TIERS_FAILED", error);
  app.exit(1);
});
