#!/usr/bin/env node
/**
 * Issue #2529: a screenshot tool (PixPin) puts a temporary image *file* on the
 * OS clipboard. Pasting it into the Composer must attach an image that reaches
 * a vision model as image bytes, even after the tool deletes its temp file.
 *
 * Real Desktop, preload, native clipboard, Host SQLite and agent sidecar; only
 * the model is a local Chat Completions fixture. Run in a disposable graphical session: this
 * test writes a file selection to the system clipboard (macOS or X11).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertDesktopBuild, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { createSession } from "./e2e/session.mjs";
import { waitFor } from "./e2e/wait.mjs";

const isolated = process.argv.includes("--isolated-clipboard");
const macOS = process.platform === "darwin";
if (!macOS && process.platform !== "linux") {
  throw new Error("Clipboard E2E supports only macOS and Linux, including isolated mode");
}
if (!isolated && !macOS && !process.env.DISPLAY) {
  throw new Error("Native clipboard E2E requires macOS or a Linux X11 desktop with xclip");
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
assertDesktopBuild(root);
const scratch = await realpath(await mkdtemp(join(tmpdir(), "pi-paste-image-file-")));
const dataDir = join(scratch, "data");
const project = join(scratch, "project");
// Outside the project, like %LOCALAPPDATA%\PixPin\Temp.
const screenshotTemp = join(scratch, "PixPin", "Temp");
const screenshot = join(screenshotTemp, "PixPin_2026-11-23_14-37-54.png");
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEElEQVR4nGNgaPj/H4xhDABS0gn5PEa22gAAAABJRU5ErkJggg==",
  "base64",
);
const requests = [];
const checks = [];
let child;
let ws;
let passed = false;

const provider = createServer(async (request, response) => {
  if (!request.url.endsWith("/chat/completions")) {
    response.writeHead(404); response.end("{}"); return;
  }
  let body = "";
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body);
  requests.push(payload);
  const base = { id: `paste-image-${requests.length}`, object: "chat.completion.chunk", created: 1, model: payload.model };
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Screenshot received." }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } },
  ]) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
});

/** Write file URLs to the general pasteboard the way Finder and PixPin do. */
function copyFilesToPasteboard(paths) {
  if (!macOS) {
    execFileSync("xclip", ["-selection", "clipboard", "-t", "text/uri-list", "-i"], {
      input: paths.map(path => pathToFileURL(path).href).join("\r\n"), stdio: ["pipe", "ignore", "ignore"],
    });
    return;
  }
  const script = `ObjC.import("AppKit");
const board = $.NSPasteboard.generalPasteboard;
board.clearContents;
const urls = ${JSON.stringify(paths)}.map(path => $.NSURL.fileURLWithPath(path));
if (!board.writeObjects($(urls))) throw new Error("pasteboard write failed");`;
  execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", script]);
}

try {
  await mkdir(project, { recursive: true });
  await mkdir(screenshotTemp, { recursive: true });
  await writeFile(screenshot, PNG);
  await new Promise((done, fail) => { provider.once("error", fail); provider.listen(0, "127.0.0.1", done); });

  const hostBin = resolveHostBinary();
  const host = new Host(hostBin, dataDir, { quiet: true, env: { PI_DESKTOP_AGENTS_DIR: join(scratch, "agents") } });
  let sessionId;
  await host.start();
  try {
    const created = await host.call("providers.create", {
      name: "Vision fixture", type: "openai_compatible", apiStyle: "chat_completions",
      baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, authKind: "api_key", secretValue: "vision-fixture-key",
      models: [{ id: "vision-fixture", contextWindow: 128000, maxTokens: 4096, thinkingLevels: ["off"], supportsImages: true }],
      defaultModelId: "vision-fixture",
    });
    await host.call("settings.set", {
      defaultProviderId: created.provider.id, defaultModelId: "vision-fixture", defaultMode: "agent", locale: "en",
    });
    sessionId = (await createSession(host, project, "Pasted screenshot file")).id;
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
  } finally { await host.stop(); }

  const { appDir, electronBinary } = resolveElectronBinary(root);
  const profile = join(scratch, "profile");
  let entry = ".";
  if (isolated) {
    // Replace only the OS file list. The actual renderer, IPC, token issuance,
    // file import and model request still run in the built desktop.
    entry = join(scratch, "clipboard-fixture.cjs");
    await writeFile(entry, `const { app, clipboard } = require("electron");
      app.setAppPath(${JSON.stringify(appDir)});
      clipboard.readBuffer = format => Buffer.from(format === "text/uri-list" ? ${JSON.stringify(pathToFileURL(screenshot).href)} : "");
      import(${JSON.stringify(pathToFileURL(join(appDir, "out/main/index.js")).href)});`);
  }
  const env = {
    ...process.env, PI_DESKTOP_DATA_DIR: dataDir, PI_DESKTOP_HOST_BIN: hostBin,
    PI_DESKTOP_AGENTS_DIR: join(scratch, "agents"), PI_CODING_AGENT_DIR: join(scratch, "agent"),
    ELECTRON_RENDERER_URL: "", PI_DESKTOP_START_MAXIMIZED: "0",
  };
  delete env.ELECTRON_RUN_AS_NODE;
  child = spawn(electronBinary, ["--remote-debugging-port=0", `--user-data-dir=${profile}`, entry], {
    cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"], detached: true,
  });
  child.stdout.resume();
  child.stderr.resume();

  let target;
  await waitFor(async () => {
    try {
      const port = Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]);
      target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json())
        .find((entry) => entry.type === "page" && entry.url.includes("index.html") && !entry.url.includes("plugin-launcher"));
      return !!target;
    } catch { return false; }
  }, 30_000, "desktop CDP target");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await once(ws, "open");
  let sequence = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  };
  ws.addEventListener("close", () => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error("Desktop disconnected")); }
    pending.clear();
  });
  const send = (method, params = {}) => new Promise((done, fail) => {
    const id = ++sequence;
    if (ws.readyState !== WebSocket.OPEN) return fail(new Error("Desktop disconnected"));
    const timer = setTimeout(() => { pending.delete(id); fail(new Error(`Timed out: ${method}`)); }, 10_000);
    pending.set(id, { resolve: done, reject: fail, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const key = async (params) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", ...params });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...params, commands: undefined, text: undefined });
  };

  await waitFor(() => evaluate("typeof window.__PI_DESKTOP__?.selectSession === 'function' && !!document.querySelector('.app-shell:not(.app-shell-boot):not(.is-booting)')"), 30_000, "desktop shell");
  await evaluate("window.__PI_DESKTOP__.skipStartupOverlays()");
  await evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(sessionId)})`);
  await waitFor(() => evaluate("!!document.querySelector('.composer-input[contenteditable=\"true\"]')"), 20_000, "composer");
  const focusComposer = async () => {
    await send("Page.bringToFront");
    await evaluate(`(() => {
      const editor = document.querySelector('.composer-input[contenteditable="true"]');
      editor.focus();
      const range = document.createRange(); range.selectNodeContents(editor); range.collapse(false);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    })()`);
  };

  const pasteScreenshot = async () => {
    await focusComposer();
    if (isolated) {
      await evaluate(`if (!document.querySelector('#fixture-file')) { const input = document.createElement('input'); input.type = 'file'; input.id = 'fixture-file'; input.hidden = true; document.body.append(input); }`);
      const { root } = await send("DOM.getDocument");
      const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: "#fixture-file" });
      await send("DOM.setFileInputFiles", { nodeId, files: [screenshot] });
      await evaluate(`(() => { const data = new DataTransfer(); data.items.add(document.querySelector('#fixture-file').files[0]); document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); })()`);
    } else {
      copyFilesToPasteboard([screenshot]);
      await key({ key: "v", code: "KeyV", windowsVirtualKeyCode: 86, modifiers: macOS ? 4 : 2, commands: ["paste"] });
    }
    await waitFor(() => evaluate(`!!document.querySelector('.composer-chip[data-image]')`), 15_000, "pasted image chip");
  };
  await pasteScreenshot();
  const chip = await evaluate(`(() => {
    const chip = document.querySelector('.composer-chip');
    return { text: chip.textContent, image: chip.dataset.image !== undefined };
  })()`);
  assert(chip.text.includes("PixPin_2026-11-23_14-37-54.png"), `unexpected chip: ${chip.text}`);
  assert.equal(chip.image, true, "pasted image file must render as an image chip, not a file reference");
  checks.push(`${isolated ? "controlled clipboard" : "native clipboard"} image file pastes as an image chip`);

  await evaluate(`document.querySelector('.composer-chip[data-image]').dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))`);
  await waitFor(() => evaluate(`document.querySelector('.image-hover-card img')?.naturalWidth === 2`), 5_000, "decoded screenshot preview");
  const pixel = await evaluate(`(async () => {
    const image = document.querySelector('.image-hover-card img'); await image.decode();
    const canvas = document.createElement('canvas'); const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0); return Array.from(ctx.getImageData(0, 0, 1, 1).data);
  })()`);
  assert.deepEqual(pixel, [0, 128, 255, 255]);
  await evaluate(`document.querySelector('.composer-chip[data-image] .composer-chip-remove').click()`);
  await waitFor(() => evaluate(`!document.querySelector('.composer-chip')`), 5_000, "screenshot removed");
  checks.push("screenshot preview decodes and the attachment can be removed");
  await pasteScreenshot();

  // PixPin clears its temp directory; the draft must not depend on the source.
  await rm(screenshot);
  await send("Input.insertText", { text: "What is in this screenshot?" });
  await key({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor(() => requests.length > 0, 30_000, "model request");
  const readSession = async () => {
    const result = await evaluate(`window.piDesktop.invoke(window.piDesktop.channels.invoke.sessionGet, ${JSON.stringify(sessionId)})`);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.data.session;
  };
  await waitFor(async () => JSON.stringify((await readSession()).messages.filter((entry) => entry.role === "assistant"))
    .includes("Screenshot received."), 30_000, "persisted assistant reply");

  const user = [...requests[0].messages].reverse().find((message) => message.role === "user");
  const parts = Array.isArray(user.content) ? user.content : [{ type: "text", text: user.content }];
  const images = parts.filter((part) => part.type === "image_url");
  assert.equal(images.length, 1, `vision model must receive one image part: ${JSON.stringify(parts).slice(0, 600)}`);
  assert.equal(images[0].image_url.url, `data:image/png;base64,${PNG.toString("base64")}`);
  const text = parts.filter((part) => part.type === "text").map((part) => part.text).join("\n");
  assert(!text.includes("Local file references"), "image must not be sent as a local file reference");
  assert(!text.includes(screenshot), "deleted temp path must not be the image source");
  checks.push("vision model receives the exact PNG bytes after the temp file was deleted");

  const message = (await readSession()).messages.find((entry) => entry.role === "user");
  assert.equal(message.attachments.length, 1);
  const [attachment] = message.attachments;
  assert.equal(attachment.kind, "image");
  assert.equal(attachment.localReference, undefined);
  const hash = createHash("sha256").update(PNG).digest("hex");
  assert.equal(attachment.ref, `attachments/${hash}`);
  assert.deepEqual(await readFile(join(dataDir, "attachments", hash)), PNG);
  checks.push("transcript stores a durable content-addressed image attachment");

  passed = true;
  console.log("COMPOSER_PASTE_IMAGE_FILE_E2E " + JSON.stringify({ ok: true, checks }));
} catch (error) {
  if (ws?.readyState === WebSocket.OPEN) {
    console.error("SHELL_STATE", await new Promise((done) => {
      const id = 1e9;
      ws.onmessage = ({ data }) => { const message = JSON.parse(data); if (message.id === id) done(message.result?.result?.value); };
      ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression: "document.body.innerText.slice(-2000)", returnByValue: true } }));
      setTimeout(() => done("<unavailable>"), 3000);
    }));
  }
  throw error;
} finally {
  ws?.close();
  if (child && child.exitCode === null) {
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    const exited = await Promise.race([once(child, "close").then(() => true), new Promise((done) => setTimeout(() => done(false), 5000))]);
    if (!exited) try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
  provider.closeAllConnections();
  await new Promise((done) => provider.close(done));
  if (passed && process.env.E2E_KEEP_ARTIFACTS !== "1") await rm(scratch, { recursive: true, force: true });
  else console.log(`Paste image file artifacts: ${scratch}`);
}
