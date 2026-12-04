import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow, WebContentsView, type WebContents } from "electron";
import { BrowserCdp } from "../../apps/desktop/electron/main/browser-cdp";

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

  const window = new BrowserWindow({ width: 900, height: 650, show: true, alwaysOnTop: true });
  await window.loadURL("data:text/html,%3Cbody%3E");
  const view = new WebContentsView({ webPreferences: { nodeIntegration: false } });
  window.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 880, height: 630 });
  const wc = view.webContents;
  wc.setBackgroundThrottling(false);
  await wc.loadURL(`http://127.0.0.1:${address.port}/`);
  // click() resolves the element's box in the page viewport and needs a
  // laid-out guest whose window is visible.
  window.show();
  window.moveTop();
  window.focus();
  stage("guest-loaded");

  const sent = recordCommands(wc);
  const cdp = new BrowserCdp();
  let passive: string[] = [];
  let interactive: string[] = [];
  try {
    // Read-only tier: snapshots, screenshots and a reload on one attachment.
    const first = await cdp.snapshot(wc);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const second = await cdp.snapshot(wc);
    const viewport = await cdp.screenshot(wc);
    const fullPage = await cdp.screenshot(wc, { fullPage: true });
    const reloaded = once(wc, "did-finish-load");
    await cdp.send(wc, "Page.reload");
    await reloaded;
    const third = await cdp.snapshot(wc);
    passive = [...sent];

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

    // Interactive tier: page-driving calls escalate the same attachment.
    sent.length = 0;
    assert.equal(await cdp.evaluate(wc, "1 + 1"), 2, "escalated evaluate works");
    const buttonUid = uidFromTree(third.tree, "button");
    const fieldUid = uidFromTree(third.tree, "textbox");
    assert.ok(buttonUid, "button uid");
    assert.ok(fieldUid, "input uid");
    await cdp.click(wc, buttonUid);
    const clicked = await wc.executeJavaScript(
      "document.getElementById('probe').dataset.clicked === '1'",
      true,
    );
    await cdp.fill(wc, fieldUid, "typed");
    const filled = await wc.executeJavaScript("document.getElementById('field').value", true);
    interactive = [...sent];

    assert.equal(clicked, true, "escalated click reaches the page");
    assert.equal(filled, "typed", "escalated fill reaches the page");
    // click() also toggles focus emulation itself, so only its first enabling
    // is pinned, ahead of every page-driving command.
    assert.ok(sent.indexOf("Emulation.setFocusEmulationEnabled") >= 0, "focus emulation missing");
    for (const method of ESCALATION_DOMAINS) {
      assert.equal(count(interactive, method), 1, `${method} is enabled once per attachment`);
    }
    assert.equal(count(interactive, "Page.enable"), 0, "escalation keeps the attachment");
    assert.equal(count(interactive, "Accessibility.enable"), 0, "escalation keeps the attachment");
    for (const method of [
      "Runtime.evaluate",
      "DOM.resolveNode",
      "Input.dispatchMouseEvent",
      "Runtime.callFunctionOn",
    ]) {
      assert.ok(sent.indexOf(method) >= 0, `${method} missing`);
      assert.ok(
        sent.indexOf("Emulation.setFocusEmulationEnabled") < sent.indexOf(method),
        `${method} follows focus emulation`,
      );
    }
    stage(`interactive: ${JSON.stringify(interactive)}`);
  } finally {
    try {
      cdp.detach(wc);
    } catch {}
    if (!wc.isDestroyed()) wc.destroy();
    window.destroy();
    server.close();
  }

  console.log(
    `BROWSER_CDP_TIERS ${JSON.stringify({
      ok: true,
      electron: process.versions.electron,
      passive,
      interactive,
    })}`,
  );
  stage("done");
}

app.whenReady().then(main).catch((error: unknown) => {
  console.error("BROWSER_CDP_TIERS_FAILED", error);
  app.exit(1);
});
