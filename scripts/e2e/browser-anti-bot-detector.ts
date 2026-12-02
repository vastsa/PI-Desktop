import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow, WebContentsView, type WebContents } from "electron";
import { BrowserCdp } from "../../apps/desktop/electron/main/browser-cdp";

const artifactDir = process.env.BROWSER_ANTIBOT_ARTIFACT_DIR;
if (!artifactDir) throw new Error("BROWSER_ANTIBOT_ARTIFACT_DIR is required");
app.setPath("userData", join(artifactDir, "profile"));
const stage = (value: string) => appendFileSync(join(artifactDir, "progress.log"), `${value}\n`);

/**
 * Detector page for the #2599 class of anti-bot guest loss.
 *
 * Two independent vectors, so the matrix can attribute a trip precisely:
 *  - console bait: accessor properties that would fire only if a CDP client
 *    serialized console arguments (the theory this PR was filed under);
 *  - debugger-stall: a Worker times the main thread while the main loop runs
 *    a `debugger;` statement. Electron's `webContents.debugger.attach()`
 *    installs a V8 debug listener, so the statement stalls the main thread
 *    for as long as nobody resumes it — detectable from a worker without any
 *    domain enable at all, i.e. even under a passive attach.
 * Any console-bait fire schedules `window.close()` (the reporter's observed
 * consequence); a stall is reported to the server as a beacon, because the
 * frozen main thread cannot report anything itself.
 */
const DETECTOR_PAGE = `<!doctype html><html><body><script>
  window.__baitFired = 0;
  window.__baitVector = "";
  window.__closing = false;
  const guest = location.search.match(/guest=([a-z-]+)/i)?.[1] ?? "guest";
  function fire(name) {
    window.__baitFired += 1;
    window.__baitVector = name;
    if (!window.__closing) {
      window.__closing = true;
      setTimeout(() => { window.close(); }, 1200);
    }
  }
  const bait = {};
  Object.defineProperty(bait, "sessionId", {
    get() { fire("object-getter"); return "bait"; },
    configurable: true,
  });
  const fn = function probeTarget() {};
  Object.defineProperty(fn, "name", {
    get() { fire("function-name-getter"); return "probeTarget"; },
    configurable: true,
  });
  const error = new Error("probe");
  Object.defineProperty(error, "stack", {
    get() { fire("error-stack-getter"); return "Error: probe"; },
    configurable: true,
  });
  setInterval(() => {
    try { console.log("[probe]", bait); } catch {}
    try { console.debug("[probe]", fn); } catch {}
    try { console.warn(error); } catch {}
  }, 250);
  // Debugger-stall vector: the main thread beats the server every 150ms and
  // executes a debugger statement once a second. If attach installed a debug
  // listener, the statement stalls the main thread, the beat gaps widen, and
  // the server-side ledger flags the guest.
  setInterval(() => {
    fetch("/beat?guest=" + encodeURIComponent(guest), { keepalive: true }).catch(() => {});
  }, 150);
  setInterval(() => { debugger; }, 1000);
</script></body></html>`;

/** A guest page with a real button + input for the escalation phase. */
const INTERACTIVE_PAGE = `<!doctype html><html><body>
  <button id="probe" onclick="this.textContent='clicked';this.dataset.clicked='1'">idle</button>
  <input id="field" placeholder="type here" />
</body></html>`;

type Verdict = { lost: boolean; frozen: boolean; stalled: boolean; fired: number; vector: string };
type Guest = { view: WebContentsView; wc: WebContents };

function uidFromTree(tree: string, role: string): string | undefined {
  const line = tree
    .split("\n")
    .find((candidate) => new RegExp(`- e\\d+ ${role}`, "i").test(candidate));
  return line?.match(/- (e\d+)/)?.[1];
}

async function main() {
  stage("app-ready");
  // Per-guest beat tracking: a main-thread stall shows up as a beat gap.
  const beats = new Map<string, number>();
  const stalls = new Set<string>();
  setInterval(() => {
    const now = Date.now();
    for (const [guest, last] of beats) {
      if (now - last > 900 && !stalls.has(guest)) stalls.add(guest);
    }
  }, 120).unref();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const guest = url.searchParams.get("guest") ?? "";
    if (url.pathname === "/beat") {
      beats.set(guest, Date.now());
      response.writeHead(204).end();
      return;
    }
    if (url.pathname === "/detected") {
      stalls.add(guest);
      response.writeHead(204).end();
      return;
    }
    const page = url.searchParams.get("kind") === "interactive" ? INTERACTIVE_PAGE : DETECTOR_PAGE;
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(page);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/`;

  const window = new BrowserWindow({ width: 900, height: 650, show: true, alwaysOnTop: true });
  await window.loadURL("data:text/html,%3Cbody%20style%3D%22background%3A%23202024%22%3E");
  stage("shell-loaded");

  function releaseGuest(guest: Guest): void {
    try {
      window.contentView.removeChildView(guest.view);
    } catch {}
    try {
      if (guest.wc.debugger.isAttached()) guest.wc.debugger.detach();
    } catch {}
    if (!guest.wc.isDestroyed()) guest.wc.destroy();
  }

  async function makeGuest(name: string): Promise<Guest> {
    const view = new WebContentsView({ webPreferences: { nodeIntegration: false } });
    window.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 880, height: 630 });
    const wc = view.webContents;
    wc.setBackgroundThrottling(false);
    const destroyed = once(wc, "destroyed");
    void destroyed.catch(() => {});
    await wc.loadURL(
      `${baseUrl}?guest=${encodeURIComponent(name)}${name === "escalation" ? "&kind=interactive" : ""}`,
    );
    await wc.executeJavaScript("new Promise(resolve => setTimeout(resolve, 350))");
    stage(`guest-${name}-loaded`);
    return { view, wc };
  }

  /**
   * Whether the guest closed itself (console bait tripped), froze (debugger
   * stall with nobody resuming), or stayed fully alive. The beat ledger says
   * whether the debugger-stall vector tripped regardless of freezing.
   */
  async function observeGuest(guestName: string, wc: WebContents, waitMs: number): Promise<Verdict> {
    const start = Date.now();
    let sawDestroyed = false;
    while (!wc.isDestroyed() && Date.now() - start < waitMs) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (wc.isDestroyed()) sawDestroyed = true;
    }
    const stalled = stalls.has(guestName);
    if (wc.isDestroyed() || sawDestroyed) {
      return { lost: true, frozen: false, stalled, fired: -1, vector: "guest-destroyed" };
    }
    const probe = await Promise.race([
      wc
        .executeJavaScript("({fired: window.__baitFired, vector: window.__baitVector, closing: window.__closing})", true)
        .then(
          (state) => ({ ok: true as const, state: state as { fired: number; vector: string; closing: boolean } }),
          () => ({ ok: false as const, state: null }),
        ),
      new Promise<{ ok: false; state: null }>((resolve) => setTimeout(() => resolve({ ok: false, state: null }), 1200)),
    ]);
    if (!probe.ok) {
      // The main thread never came back: the debugger statement is holding it.
      return { lost: false, frozen: true, stalled: true, fired: -1, vector: "main-thread-frozen" };
    }
    return {
      lost: false,
      frozen: false,
      stalled,
      fired: probe.state.fired,
      vector: probe.state.vector,
    };
  }

  /**
   * Attach a raw domain combination, isolating which attach or enable trips
   * which vector (review ask: distinguish attachment from each domain
   * enable).
   */
  async function runMatrixVariant(name: string, domains: string[]): Promise<Verdict> {
    const guest = await makeGuest(`matrix-${name}`);
    try {
      const { wc } = guest;
      wc.debugger.attach("1.3");
      for (const domain of domains) {
        await wc.debugger.sendCommand(domain);
      }
      const verdict = await observeGuest(`matrix-${name}`, wc, 3500);
      stage(`matrix-${name}: ${JSON.stringify(verdict)}`);
      return verdict;
    } finally {
      releaseGuest(guest);
    }
  }

  const matrix: Record<string, string[]> = {
    "attach-only": [],
    "runtime": ["Runtime.enable"],
    "console": ["Console.enable"],
    "page": ["Page.enable"],
    "dom": ["DOM.enable"],
    "accessibility": ["Accessibility.enable"],
    "passive-production": ["Page.enable", "Accessibility.enable"],
    "full-old-production": [
      "Runtime.enable",
      "Console.enable",
      "Page.enable",
      "DOM.enable",
      "Accessibility.enable",
    ],
  };
  const matrixResults: Record<string, Verdict> = {};
  for (const [name, domains] of Object.entries(matrix)) {
    matrixResults[name] = await runMatrixVariant(name, domains);
  }

  // Production NEW path: passive attach plus the exact #2599 action sequence
  // (repeated accessibility snapshots), then escalation through the
  // production click/fill/evaluate entry points on the same guest.
  stage("production-new");
  const newCdp = new BrowserCdp();
  const interactiveGuest = await makeGuest("escalation");
  let newSurvived = false;
  let snapshots = 0;
  let evaluateResult: unknown = null;
  let clicked = false;
  let filled = false;
  let firstTree = "";
  try {
    const { wc } = interactiveGuest;
    // The click's in-viewport box check needs a laid-out guest: make the
    // window visible and focused, re-assert the view bounds, and wait for a
    // painted frame after the snapshots.
    window.show();
    window.moveTop();
    window.focus();
    interactiveGuest.view.setBounds({ x: 0, y: 0, width: 880, height: 630 });
    await newCdp.attach(wc);
    const first = await newCdp.snapshot(wc);
    firstTree = first.tree;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const second = await newCdp.snapshot(wc);
    snapshots = [first, second].filter((snap) => snap.tree.length > 0).length;
    newSurvived = !wc.isDestroyed();
    evaluateResult = await newCdp.evaluate(wc, "1 + 1");
    const viewport = (await wc.executeJavaScript(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve({ w: innerWidth, h: innerHeight }))))",
      true,
    )) as { w: number; h: number };
    const buttonUid = uidFromTree(firstTree, "button");
    stage(`production-new: viewport=${JSON.stringify(viewport)} buttonUid=${buttonUid ?? "none"}`);
    if (buttonUid) {
      await newCdp.click(wc, buttonUid);
      clicked =
        (await wc.executeJavaScript(
          "document.getElementById('probe').dataset.clicked === '1'",
          true,
        )) === true;
    }
    const fieldUid = uidFromTree(firstTree, "textBox") ?? uidFromTree(firstTree, "textfield");
    if (fieldUid) {
      await newCdp.fill(wc, fieldUid, "typed");
      filled =
        (await wc.executeJavaScript(
          "document.getElementById('field').value",
          true,
        )) === "typed";
    }
    stage(
      `production-new: survived=${newSurvived} snapshots=${snapshots} evaluate=${JSON.stringify(evaluateResult)} clicked=${clicked} filled=${filled}`,
    );
  } finally {
    try {
      newCdp.detach();
    } catch {}
    releaseGuest(interactiveGuest);
  }

  // Production OLD path, reconstructed command-for-command from main's
  // unconditional attach — the sequence this PR stopped using by default.
  stage("production-old");
  const oldGuest = await makeGuest("old-production");
  const oldVerdict: Verdict = { lost: false, frozen: false, stalled: false, fired: -1, vector: "" };
  try {
    const { wc } = oldGuest;
    wc.debugger.attach("1.3");
    await wc.debugger.sendCommand("Runtime.enable");
    await wc.debugger.sendCommand("Console.enable");
    await wc.debugger.sendCommand("Page.enable");
    await wc.debugger.sendCommand("DOM.enable");
    await wc.debugger.sendCommand("Accessibility.enable");
    const verdict = await observeGuest("old-production", wc, 5000);
    Object.assign(oldVerdict, verdict);
    stage(`production-old: ${JSON.stringify(oldVerdict)}`);
  } finally {
    releaseGuest(oldGuest);
  }

  window.destroy();
  server.close();

  const report = {
    matrix: matrixResults,
    production: {
      new: { survived: newSurvived, snapshots, evaluateResult, clicked, filled },
      old: oldVerdict,
    },
  };
  console.log(`ANTIBOT_DETECTOR ${JSON.stringify(report)}`);
  stage("done");
}

app.whenReady().then(main).catch((error: unknown) => {
  console.error("ANTIBOT_DETECTOR_FAILED", error);
  app.exit(1);
});
