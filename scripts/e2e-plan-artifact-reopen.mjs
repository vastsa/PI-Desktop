#!/usr/bin/env node
/**
 * Real Desktop regression: a PlanHistoryCard artifact click must reopen a closed
 * File Manager document and activate it after another document was selected.
 * Seeds approved history through the isolated Rust Host, then clicks production
 * UI through CDP. No provider, replacement plugin, mocked IPC, or injected open
 * event. --extended also checks pending approval, drafts in both documents,
 * missing-file recovery, special filenames, and A -> B -> A without replay.
 * --automatic-only verifies the first pending plan opens without a card click.
 * Pending fixtures use the existing gated Main probe after startup, so the
 * Host's process-epoch interruption rule is preserved; no pending plan is approved.
 * Requires built Desktop/shared JS, host-core, Electron and Node 22 WebSocket.
 * PI_DESKTOP_HOST_BIN overrides the host lookup; E2E_ROOT retains all evidence.
 */
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertDesktopBuild, repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const root = repositoryRoot();
const configuredRoot = process.env.E2E_ROOT?.trim();
const runRoot = await realpath(configuredRoot
  ? (await mkdir(resolve(configuredRoot), { recursive: true }), resolve(configuredRoot))
  : await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-plan-artifact-reopen-")));
const dataDir = join(runRoot, "data");
const homeDir = join(runRoot, "home");
const workspace = join(runRoot, "workspace");
const PLAN_TEXT = "PLAN_ARTIFACT_REOPEN_CONTENT_7c34";
const OTHER_TEXT = "OTHER_DOCUMENT_CONTENT_8a21";
const DRAFT_TEXT = "UNSAVED_PLAN_DRAFT_c25e";
const OTHER_DRAFT_TEXT = "UNSAVED_OTHER_DRAFT_52bd";
const PENDING_TEXT = "PENDING_PLAN_CONTENT_f672";
const SPECIAL_TEXT = "SPECIAL_FILENAME_CONTENT_1de9";
const specialPath = process.platform === "win32" ? "中文 空格 #&.txt" : "中文 空格 #?&.txt";
const pendingMarkdown = `# Pending artifact review\n\n${PENDING_TEXT}\n`;
const automaticOnly = process.argv.includes("--automatic-only");
const extendedChecks = automaticOnly ? ["pending-plan-automatically-opens-first-document"] : [
  "missing-file-error-then-fresh-plan-click-recovers",
  "special-filename-shows-exact-document",
  "other-document-dirty-draft-survives-plan-click",
  "same-plan-click-preserves-dirty-draft",
  "session-A-B-A-does-not-replay-old-plan-open",
  "pending-approval-open-plan-reopens-closed-document",
];
const markdown = `# Artifact reopen regression\n\n${PLAN_TEXT}\n\n- Keep the actual plan visible.\n`;
const extended = automaticOnly || process.argv.includes("--extended");
const results = [];
const clients = [];
const evidence = [];
let child;
let childFailure;
let stopping = false;
let shell;
let plugin;
let mainCdp;
let phase = "setup";
let regressionReached = false;
let desktopLog;
let sessionIds;

// Whitelist environment essentials so profiles, provider credentials and running
// Desktop controls cannot leak into the isolated app or its children.
const systemEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|SystemDrive|TEMP|TMP|TMPDIR|LANG|LC_.*|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)$/i.test(key)));
const isolatedEnv = {
  ...systemEnv, HOME: homeDir, USERPROFILE: homeDir,
  XDG_CONFIG_HOME: join(homeDir, ".config"), XDG_CACHE_HOME: join(homeDir, ".cache"),
  APPDATA: join(homeDir, "roaming"), LOCALAPPDATA: join(homeDir, "local"),
  PI_DESKTOP_DATA_DIR: dataDir, PI_DESKTOP_AGENTS_DIR: join(runRoot, "agents"),
  PI_CODING_AGENT_DIR: join(homeDir, ".pi", "agent"),
  ELECTRON_RENDERER_URL: "", PI_DESKTOP_START_MAXIMIZED: "0",
};

async function until(probe, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  do {
    if (childFailure && !stopping) throw childFailure;
    last = await probe();
    if (last) return last;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)`);
}

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data));
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(`CDP ${pending.method}: ${message.error.message}`));
      else pending.resolve(message.result);
    });
    socket.addEventListener("close", () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`CDP closed during ${pending.method}`));
      }
      this.pending.clear();
    });
  }
  static async connect(target) {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((done, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(new Error("CDP connect timeout")); }, 10_000);
      socket.addEventListener("open", () => { clearTimeout(timer); done(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP connect failed")); }, { once: true });
    });
    const client = new Cdp(socket);
    client.target = target;
    clients.push(client);
    await client.send("Runtime.enable");
    return client;
  }
  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((done, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 12_000);
      this.pending.set(id, { resolve: done, reject, timer, method });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(fn, arg) {
    const response = await this.send("Runtime.evaluate", {
      expression: `(${fn.toString()})(${JSON.stringify(arg) ?? "undefined"})`,
      returnByValue: true, awaitPromise: true,
    });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  }
  async click(selector) {
    // Bring the intended native page forward before waiting for rendered bounds.
    await this.send("Page.bringToFront");
    const point = () => until(() => this.evaluate(async (selector) => {
      const node = [...document.querySelectorAll(selector)].find((node) => {
        const box = node.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && getComputedStyle(node).visibility !== "hidden";
      });
      if (!node || node.disabled) return null;
      node.scrollIntoView({ behavior: "instant", block: "center", inline: "nearest" });
      const before = node.getBoundingClientRect();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const box = node.getBoundingClientRect();
      if (["x", "y", "width", "height"].some((key) => Math.abs(box[key] - before[key]) > 0.25)) return null;
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      const hit = document.elementFromPoint(x, y);
      return hit && (node === hit || node.contains(hit)) ? { x, y } : null;
    }, selector), `stable clickable ${selector}`);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...await point() });
    const box = await point();
    await this.evaluate(({ selector, box }) => {
      const target = document.elementFromPoint(box.x, box.y)?.closest(selector);
      if (!target) throw new Error(`Click target moved: ${selector}`);
      const probe = { hit: false };
      const observe = (event) => { probe.hit = target === event.target || target.contains(event.target); };
      window.__piClickProbe = probe;
      window.__piClickCleanup = () => document.removeEventListener("click", observe, true);
      document.addEventListener("click", observe, { once: true, capture: true });
    }, { selector, box });
    let hit;
    try {
      await this.send("Input.dispatchMouseEvent", { type: "mousePressed", ...box, button: "left", clickCount: 1 });
      await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...box, button: "left", clickCount: 1 });
      hit = await this.evaluate(() => window.__piClickProbe.hit);
    } finally {
      await this.evaluate(() => { window.__piClickCleanup?.(); delete window.__piClickProbe; delete window.__piClickCleanup; });
    }
    assert.equal(hit, true, `Real pointer click missed ${selector}`);
  }
}

async function port() {
  const server = createServer();
  await new Promise((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  const value = server.address().port;
  await new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
  return value;
}

async function seed(hostBin) {
  for (const dir of [homeDir, workspace]) await mkdir(dir, { recursive: true });
  await writeFile(join(workspace, "other.txt"), `${OTHER_TEXT}\n`);
  if (extended) await writeFile(join(workspace, specialPath), `${SPECIAL_TEXT}\n`);
  const host = new Host(hostBin, dataDir, { quiet: true, env: isolatedEnv });
  try {
    await host.start();
    await host.call("settings.set", { language: "en", locale: "en" });
    const { session } = await host.call("session.create", { title: "Artifact reopen A", mode: "plan", projectPath: workspace });
    const { turnId } = await host.call("session.beginTurn", { sessionId: session.id });
    const toolCallId = "artifact-reopen-plan";
    const { proposal } = await host.call("plans.submit", {
      sessionId: session.id, turnId, toolCallId, kind: "plan", title: "Artifact reopen plan",
      markdown, question: "Review the saved artifact?",
    });
    await host.call("session.appendMessage", { sessionId: session.id, turnId, message: {
      id: "artifact-reopen-tool-result", role: "tool", content: "Plan submitted", createdAt: proposal.createdAt,
      toolName: "SubmitPlan", toolCallId, toolResult: { details: { proposal } }, toolStatus: "success",
    } });
    const approval = await host.call("plans.resolve", {
      proposalId: proposal.id, sessionId: session.id, turnId, toolCallId,
      version: proposal.version, action: "approve", targetPermissionMode: "ask",
    });
    await host.call("session.endTurn", { turnId, createNotification: false });
    await host.call("plans.claimExecution", { executionId: approval.proposal.executionId });
    await host.call("plans.finishExecution", { executionId: approval.proposal.executionId, status: "completed" });
    const { session: other } = await host.call("session.create", { title: "Artifact reopen B", mode: "agent", projectPath: workspace });
    assert.equal(await readFile(join(workspace, proposal.artifact.relativePath), "utf8"), markdown);
    const pendingSession = extended
      ? (await host.call("session.create", { title: "Artifact reopen C pending", mode: "plan", projectPath: workspace })).session
      : null;
    return { A: session.id, B: other.id, C: pendingSession?.id, path: proposal.artifact.relativePath, specialPath };
  } finally {
    await writeFile(join(runRoot, "seed-host-stderr.log"), host.stderr);
    await host.stop();
  }
}

async function pluginState() {
  return plugin.evaluate(() => {
    const active = document.querySelector('.fm-document-tabs [role="tab"][aria-selected="true"]');
    return {
      activePath: active?.getAttribute("title") ?? null,
      text: document.body.innerText.slice(0, 16_000),
      editor: document.querySelector(".cm-content")?.innerText ?? null,
      tabs: [...document.querySelectorAll('.fm-document-tabs [role="tab"]')].map((node) => ({
        path: node.getAttribute("title"), selected: node.getAttribute("aria-selected"), label: node.getAttribute("aria-label"),
      })),
      tree: [...document.querySelectorAll('[role="treeitem"][data-path]')].map((node) => node.getAttribute("data-path")),
      alerts: [...document.querySelectorAll('[role="alert"]')].map((node) => node.textContent),
    };
  });
}

async function capture(name) {
  const item = { name, phase };
  for (const [label, client] of [["shell", shell], ["plugin", plugin]]) {
    if (!client) continue;
    try {
      const shot = await client.send("Page.captureScreenshot", { format: "png" });
      await writeFile(join(runRoot, `${name}-${label}.png`), Buffer.from(shot.data, "base64"));
      item[label] = await client.evaluate(() => ({ url: location.href, text: document.body.innerText.slice(0, 20_000) }));
    } catch (error) { item[`${label}CaptureError`] = String(error); }
  }
  if (plugin) item.pluginState = await pluginState().catch((error) => ({ error: String(error) }));
  evidence.push(item);
  await writeFile(join(runRoot, "evidence.json"), JSON.stringify(evidence, null, 2));
}

const artifactButton = ".plan-history-card .plan-history-artifact";
// A folded turn process or activity group mounts none of its rows, so open
// levels one at a time until the card shows.
async function revealArtifact() {
  const collapsed = '.tool-activity-header[aria-expanded="false"]';
  const present = (selector) => shell.evaluate((selector) => Boolean(document.querySelector(selector)), selector);
  while (!(await present(artifactButton)) && await present(collapsed)) await shell.click(collapsed);
  return present(artifactButton);
}
async function clickArtifact() {
  await until(revealArtifact, "revealed PlanHistoryCard artifact");
  await shell.click(artifactButton);
}
async function selectSession(id) {
  const row = `[data-sidebar-session-row="${id}"]:not(.recent-project-session)`;
  if (await shell.evaluate(() => Boolean(document.querySelector('.app-shell.sidebar-collapsed')))) {
    await shell.click('.sidebar-collapsed .ct-lead button, .sidebar-collapsed [data-nav="toggle-sidebar"]');
    await until(() => shell.evaluate(() => !document.querySelector('.app-shell.sidebar-collapsed')), "expanded sidebar");
  }
  await shell.click(`${row} .thread-item-main`);
  await until(() => shell.evaluate((row) => Boolean(document.querySelector(`${row} [aria-current="page"]`)), row), "selected session");
}
async function planVisible(text = PLAN_TEXT) {
  const state = await pluginState();
  return state.activePath === sessionIds.path && state.text.includes(text);
}
async function showTree() {
  const explorer = '[role="tab"][data-view="files"][aria-controls="fm-sidebar"]';
  const selected = await plugin.evaluate(selector => document.querySelector(selector)?.getAttribute("aria-selected"), explorer);
  if (selected !== "true") await plugin.click(explorer);
}
async function chooseFile(path, text) {
  await showTree();
  await plugin.click(`[role="treeitem"][data-path=${JSON.stringify(path)}]`);
  await until(async () => {
    const state = await pluginState();
    return state.activePath === path && state.text.includes(text);
  }, `visible document ${path}`);
}
async function chooseInnerTab(path, text) {
  await plugin.click('.fm-document-tabs [role="tab"][title=' + JSON.stringify(path) + ']');
  await until(async () => {
    const state = await pluginState();
    return state.activePath === path && state.text.includes(text);
  }, 'selected inner document ' + path);
}
async function editDocument(text) {
  if (!(await plugin.evaluate(() => Boolean(document.querySelector(".cm-content"))))) {
    await plugin.click('[role="tab"][aria-label="Edit"]');
  }
  await plugin.click(".cm-content");
  const modifiers = process.platform === "darwin" ? 4 : 2;
  await plugin.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers });
  await plugin.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers });
  await plugin.send("Input.insertText", { text });
  await until(async () => (await pluginState()).editor?.includes(text.trim().split("\n").at(-1)), "edited document content");
}
async function seedPendingPlan() {
  assert(mainCdp, "Main inspector connection required to submit a real pending plan");
  const submitted = await mainCdp.evaluate((input) => globalThis.__PI_DESKTOP_PLAN_UI_PROBE(input), {
    operation: "submit", workspace, sessionId: sessionIds.C, revision: "first",
    title: "待审核 方案 #?&", markdown: pendingMarkdown, question: "Keep this plan pending?",
  });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  assert.equal(submitted.electronMainPid, child.pid, "fixture must use this isolated Desktop's real Host");
  assert.equal(submitted.status, "pending");
  assert.equal(submitted.proposal.sessionId, sessionIds.C);
  assert.equal(await readFile(join(workspace, submitted.proposal.artifact.relativePath), "utf8"), pendingMarkdown);
  await writeFile(join(runRoot, "pending-seed.json"), JSON.stringify(submitted, null, 2));
  return submitted.proposal;
}
async function regression(name, action) {
  phase = name;
  regressionReached = true;
  try {
    await action();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: String(error.message || error) });
    console.error(`FAIL ${name}: ${error.message || error}`);
  }
  await capture(name);
}

async function drive(cdpPort, inspectorPort) {
  const targets = async () => {
    try { return await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(2_000) })).json(); }
    catch { return []; }
  };
  const shellTarget = await until(async () => (await targets()).find((target) => target.type === "page" && target.url.endsWith("/out/renderer/index.html")), "production Desktop renderer", 60_000);
  shell = await Cdp.connect(shellTarget);
  await until(() => shell.evaluate(() => Boolean(window.__PI_DESKTOP__?.skipStartupOverlays && document.querySelector(".app-shell:not(.app-shell-boot):not(.is-booting)"))), "initialized shell", 60_000);
  if (extended) {
    const mainTarget = await until(async () => {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${inspectorPort}/json/list`, { signal: AbortSignal.timeout(2_000) })).json();
        return targets.find((target) => target.type === "node" && target.webSocketDebuggerUrl);
      } catch { return null; }
    }, "isolated Electron Main inspector");
    mainCdp = await Cdp.connect(mainTarget);
    await until(() => mainCdp.evaluate(() => typeof globalThis.__PI_DESKTOP_PLAN_UI_PROBE === "function"), "existing gated Host seeding probe");
  }
  await shell.evaluate(() => window.__PI_DESKTOP__.skipStartupOverlays());
  await shell.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await shell.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  let automaticProposal;
  if (automaticOnly) {
    await selectSession(sessionIds.C);
    automaticProposal = await seedPendingPlan();
  } else {
    await selectSession(sessionIds.A);
    await until(revealArtifact, "real PlanHistoryCard artifact");
    await clickArtifact();
  }
  const pluginCandidates = new Map();
  plugin = await until(async () => {
    const candidates = (await targets()).filter((target) => target.type === "page" && target.url.includes("pi.file-manager") && target.url.includes("/views/index.html"));
    for (const target of candidates) {
      let client = pluginCandidates.get(target.id);
      if (!client) {
        client = await Cdp.connect(target);
        pluginCandidates.set(target.id, client);
      }
      if (await client.evaluate(() => document.visibilityState === "visible")) return client;
    }
    return null;
  }, "visible bundled File Manager native page", 30_000);
  assert(plugin.target.url.includes("/resources/plugins/pi.file-manager/"), `Expected bundled plugin, got ${plugin.target.url}`);
  if (automaticOnly) {
    await regression("pending-plan-automatically-opens-first-document", async () => {
      await until(async () => {
        const state = await pluginState();
        return state.activePath === automaticProposal.artifact.relativePath && state.text.includes(PENDING_TEXT);
      }, "pending plan automatically shows its first document without an opener click");
    });
    return;
  }
  await until(() => planVisible(), "initial plan document text", 30_000);
  results.push({ name: "initial card click displays actual plan text", ok: true });
  await capture("initial-open");

  await regression("closed-document-same-card-reopens", async () => {
    await plugin.click(`.fm-tab-close[aria-label=${JSON.stringify(`Close ${sessionIds.path}`)}]`);
    await until(async () => (await pluginState()).activePath === null && !(await pluginState()).text.includes(PLAN_TEXT), "inner plan document closed");
    await clickArtifact();
    await until(() => planVisible(), "same PlanHistoryCard click must reopen actual plan text", 5_000);
  });

  // Restore through the real tree when the first regression fails, so the next
  // scenario independently tests activation rather than inheriting a closed tab.
  if (!(await planVisible())) await chooseFile(sessionIds.path, PLAN_TEXT);
  await chooseFile("other.txt", OTHER_TEXT);
  await regression("other-document-same-card-activates-plan", async () => {
    await clickArtifact();
    await until(() => planVisible(), "same PlanHistoryCard click must activate actual plan text", 5_000);
  });

  if (extended && results.every((result) => result.ok)) {
    await regression("missing-file-error-then-fresh-plan-click-recovers", async () => {
      await plugin.click('.fm-tab-close[aria-label=' + JSON.stringify('Close ' + sessionIds.path) + ']');
      await until(async () => !(await pluginState()).tabs.some((tab) => tab.path === sessionIds.path), "saved plan document closed before missing-file check");
      const artifact = join(workspace, sessionIds.path);
      const retained = join(runRoot, "temporarily-missing-artifact.md");
      await rename(artifact, retained);
      try {
        await clickArtifact();
        await until(async () => (await pluginState()).alerts.some((text) => /ENOENT|not found|no such file|does not exist|no longer exists/i.test(text)), "honest missing-file error");
        await capture("missing-file-error-visible");
      } finally { await rename(retained, artifact); }
      await clickArtifact();
      await until(() => planVisible(), "fresh card click recovers after the file is restored");
      assert.deepEqual((await pluginState()).alerts, [], "recovery must clear the missing-file error");
    });
    await regression("special-filename-shows-exact-document", async () => {
      await chooseFile(specialPath, SPECIAL_TEXT);
      assert.equal(await readFile(join(workspace, specialPath), "utf8"), SPECIAL_TEXT + "\n");
      await clickArtifact();
      await until(() => planVisible(), "plan reopens after a Chinese filename with spaces and URL punctuation");
      await chooseInnerTab(specialPath, SPECIAL_TEXT);
    });
    await regression("other-document-dirty-draft-survives-plan-click", async () => {
      await chooseFile("other.txt", OTHER_TEXT);
      await editDocument(OTHER_TEXT + "\n" + OTHER_DRAFT_TEXT + "\n");
      await until(async () => (await pluginState()).tabs.some((tab) => tab.path === "other.txt" && tab.label.includes("•")), "other document is marked unsaved");
      await capture("other-draft-before-plan-click");
      await clickArtifact();
      await until(() => planVisible(), "plan opens while the other document is dirty");
      await chooseInnerTab("other.txt", OTHER_DRAFT_TEXT);
      assert((await pluginState()).editor.includes(OTHER_DRAFT_TEXT), "other document must retain its unsaved content");
      assert.equal(await readFile(join(workspace, "other.txt"), "utf8"), OTHER_TEXT + "\n", "opening plan must not save or overwrite the other draft");
      await clickArtifact();
      await until(() => planVisible(), "return to plan with the other draft retained");
    });
    await regression("same-plan-click-preserves-dirty-draft", async () => {
      await editDocument(`${markdown}\n${DRAFT_TEXT}\n`);
      await until(() => planVisible(DRAFT_TEXT), "unsaved plan draft");
      await clickArtifact();
      await until(() => planVisible(DRAFT_TEXT), "same artifact keeps dirty draft");
      assert.equal(await readFile(join(workspace, sessionIds.path), "utf8"), markdown, "reopen must not save the draft");
      await chooseFile("other.txt", OTHER_TEXT);
      await clickArtifact();
      await until(() => planVisible(DRAFT_TEXT), "reselecting plan restores its dirty draft");
    });
    await regression("session-A-B-A-does-not-replay-old-plan-open", async () => {
      await chooseFile("other.txt", OTHER_TEXT);
      await selectSession(sessionIds.B);
      await selectSession(sessionIds.A);
      // Observe a bounded quiet interval: a delayed effect must not reactivate
      // the old artifact after the user's selected document has returned.
      const deadline = Date.now() + 1_200;
      do {
        const state = await pluginState();
        assert.equal(state.activePath, "other.txt", "session navigation replayed an old plan open");
        assert(state.text.includes(OTHER_TEXT), "the chosen document must stay visible");
        await delay(100);
      } while (Date.now() < deadline);
      await clickArtifact();
      await until(() => planVisible(DRAFT_TEXT), "fresh explicit click after A-B-A restores dirty plan");
    });
    await regression("pending-approval-open-plan-reopens-closed-document", async () => {
      await selectSession(sessionIds.C);
      const proposal = await seedPendingPlan();
      const path = proposal.artifact.relativePath;
      const opener = '.plan-approval-bar[data-status="pending"] [data-testid="plan-open-artifact"]';
      await until(() => shell.evaluate((selector) => Boolean(document.querySelector(selector)), opener), "real pending PlanApprovalBar opener");
      await until(async () => {
        const state = await pluginState();
        return state.activePath === path && state.text.includes(PENDING_TEXT);
      }, "pending plan automatically shows its document before any opener click");
      // Auto-display can already show this path before the first manual command
      // arrives. Observe the real bridge before closing, so a late first click
      // cannot reopen the document during the close step.
      await plugin.evaluate((path) => {
        window.__pendingManualOpen = false;
        window.__pendingOpenOff = window.pluginBridge.on("view:open", (request) => {
          if (request.path === path && request.requestId && !request.requestId.startsWith("plan:")) window.__pendingManualOpen = true;
        });
      }, path);
      try {
        await shell.click(opener);
        await until(() => plugin.evaluate(() => window.__pendingManualOpen), "first pending manual command delivered");
      } finally {
        await plugin.evaluate(() => { window.__pendingOpenOff?.(); delete window.__pendingOpenOff; });
      }
      const visible = async () => {
        const state = await pluginState();
        return state.activePath === path && state.text.includes(PENDING_TEXT);
      };
      await until(visible, "pending approval opens real plan text");
      await plugin.click('.fm-tab-close[aria-label=' + JSON.stringify('Close ' + path) + ']');
      await until(async () => !(await pluginState()).tabs.some((tab) => tab.path === path), "pending plan inner document closed");
      await capture("pending-document-closed");
      await shell.click(opener);
      await until(visible, "same pending PlanApprovalBar click reopens actual plan text");
      const pending = await shell.evaluate(async (sessionId) => {
        const { invoke, channels } = window.piDesktop;
        const result = await invoke(channels.invoke.plansPending, { sessionId });
        if (!result.ok) throw new Error(result.error.message);
        return result.data.plans;
      }, sessionIds.C);
      assert(pending.some((item) => item.id === proposal.id && item.status === "pending"), "opening a plan must leave its real Host approval pending");
      assert.equal(await readFile(join(workspace, path), "utf8"), pendingMarkdown);
    });
  }
}

async function cleanup() {
  stopping = true;
  for (const client of clients) client.socket.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((done) => child.once("exit", done));
    const killGroup = (signal) => {
      try { if (process.platform === "win32") child.kill(signal); else process.kill(-child.pid, signal); }
      catch (error) { if (error.code !== "ESRCH") console.error(`cleanup: ${error.message}`); }
    };
    killGroup("SIGTERM");
    const timer = setTimeout(() => killGroup("SIGKILL"), 5_000);
    await exited;
    clearTimeout(timer);
  }
  if (desktopLog) await new Promise((done) => desktopLog.end(done));
}

let failure;
try {
  assert(typeof WebSocket === "function", "Node 22+ with built-in WebSocket is required");
  const { appDir, mainPath, rendererPath } = assertDesktopBuild(root);
  const hostBin = resolveHostBinary();
  const { electronBinary } = resolveElectronBinary(root);
  const hashes = {};
  for (const path of [mainPath, rendererPath, join(root, "apps/desktop/resources/plugins/pi.file-manager/views/assets/index.js")]) {
    hashes[path] = createHash("sha256").update(await readFile(path)).digest("hex");
  }
  await writeFile(join(runRoot, "candidate.json"), JSON.stringify({
    revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
    base: execFileSync("git", ["rev-parse", "origin/main"], { cwd: root, encoding: "utf8" }).trim(),
    root: resolve(root), hostBin, electronBinary, hashes, extended,
  }, null, 2));
  console.log("STAGE seeding real approved plan history");
  sessionIds = await seed(hostBin);
  await writeFile(join(runRoot, "seed.json"), JSON.stringify(sessionIds, null, 2));
  const cdpPort = await port();
  const inspectorPort = extended ? await port() : null;
  desktopLog = createWriteStream(join(runRoot, "desktop.log"), { flags: "a" });
  child = spawn(electronBinary, ["--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling", `--remote-debugging-port=${cdpPort}`, ...(extended ? [`--inspect=${inspectorPort}`] : []), `--user-data-dir=${join(runRoot, "profile")}`, "."], {
    cwd: appDir, env: { ...isolatedEnv, PI_DESKTOP_HOST_BIN: hostBin, ...(extended ? { PI_DESKTOP_PLAN_UI_PROBE: "1" } : {}) },
    stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
  });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => desktopLog.write(chunk));
  child.once("error", (error) => { childFailure = error; });
  child.once("exit", (code, signal) => { if (!stopping) childFailure = new Error(`Desktop exited code=${code} signal=${signal}`); });
  console.log("STAGE launched isolated production Desktop");
  await drive(cdpPort, inspectorPort);
} catch (error) {
  failure = { phase, error: String(error.stack || error), kind: regressionReached ? "runner-failure" : "setup-failure" };
  console.error(`FAIL ${failure.kind}: ${failure.error}`);
  await capture("runner-failure");
} finally {
  await cleanup();
}
const missingChecks = extended ? extendedChecks.filter((name) => !results.some((result) => result.name === name)) : [];
const report = { ok: !failure && results.length >= (automaticOnly ? 1 : 3) && missingChecks.length === 0 && results.every((result) => result.ok), failure: failure ?? null,
  results, runRoot, extended, extendedSkipped: missingChecks.length > 0, missingChecks };
await writeFile(join(runRoot, "result.json"), JSON.stringify(report, null, 2));
console.log(`PLAN_ARTIFACT_REOPEN ${JSON.stringify(report)}`);
console.log(`Evidence retained: ${runRoot}`);
if (!report.ok) process.exitCode = 1;
