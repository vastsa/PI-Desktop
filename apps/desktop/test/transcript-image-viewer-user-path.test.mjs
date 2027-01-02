/**
 * Transcript images open the zoom viewer: the inline images of one assistant
 * message, and the image attachments of one user message, each form one
 * gallery. The real transcript rows render in Electron; only the preload IPC
 * bridge and the remote image host are faked, at their process edges.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { build } from "esbuild";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const SECOND_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGP4z8DA8J8BAAf/Af8Bf4mnAAAAAElFTkSuQmCC";

const fixture = `
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { IPC } from "@pi-desktop/shared";
import { en } from "@pi-desktop/i18n/locales/en";
import { AssistantTurn } from "./features/chat/transcript/AssistantTurn";
import { MessageRow } from "./features/chat/transcript/MessageRow";
import { TranscriptDisclosureProvider } from "./features/chat/transcript/disclosure";
import { SlotSessionProvider } from "./plugins/renderer-slots/use-slots";
import { buildTranscriptEntries } from "./lib/assistant-turns";
import { useAppStore } from "./stores/app-store";
import "./styles/globals.css";

const PNG = "data:image/png;base64,${PNG_BASE64}";
const secondGeneratedPng = "data:image/png;base64,${SECOND_PNG_BASE64}";
const sessionId = "fixture";
const message = (id, role, content, extra = {}) => ({
  id, role, content, status: "complete", createdAt: "2026-12-02T00:00:00.000Z", ...extra,
});
const user = message("user", "user", "@before.png Compare these screenshots", { attachments: [
  { kind: "image", name: "before.png", inlinePath: "@before.png", ref: "attachments/" + "a".repeat(64), mimeType: "image/png" },
  { kind: "image", name: "after.png", ref: "attachments/" + "b".repeat(64), mimeType: "image/png" },
] });
const generated = message("generate", "tool", "", {
  toolName: "GenerateImages", toolCallId: "generate", toolStatus: "success",
  toolResult: { details: { kind: "generated-images", results: [
    { status: "succeeded", path: "/fixture/generated/one.png", mimeType: "image/png" },
    { status: "succeeded", path: "/fixture/generated/two.png", mimeType: "image/png" },
  ] } },
});
const answer = message("answer", "assistant", [
  "Here are the charts.",
  "![First chart](file:///fixture/out/first.png)",
  "![Remote cat](https://images.example/cat.png)",
  "[![Second chart](/fixture/out/second.png)](https://destination.example/details)",
  "![Missing chart](/fixture/out/missing.png)",
].join("\\n\\n"));
const messages = [user, generated, answer];
const turn = buildTranscriptEntries(messages).entries.find((entry) => entry.kind === "assistant-turn");
const session = { id: sessionId, title: "Fixture", messages };
const calls = [];
function fixtureImage(label, color) {
  const canvas = document.createElement("canvas");
  canvas.width = 180;
  canvas.height = 80;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "white";
  ctx.font = "20px sans-serif";
  ctx.fillText(label, 20, 47);
  return canvas.toDataURL("image/png");
}
const original = fixtureImage("Original", "#315c9b");
const updated = fixtureImage("Updated", "#397a39");
let workspaceImage = original;
let replyNumber = 0;
let generatedImage = PNG;
let root;
let i18n;
let showOriginal = true;
let showAttachmentCopy = false;
const revisions = [];
const readCount = (ref) => calls.filter((call) => call.channel === IPC.invoke.fsReadImageDataUrl && call.args.ref === ref).length;
window.piDesktop = { platform: "darwin", on() { return () => {}; }, invoke: async (channel, args) => {
  calls.push({ channel, args });
  if (channel === IPC.invoke.fsReadImageDataUrl) {
    return args.ref.includes("missing") || (args.ref === "/fixture/out/first.png" && !workspaceImage)
      ? { ok: false, error: { code: "FS_NOT_FOUND", message: "missing" } }
      : { ok: true, data: { kind: "image", dataUrl: args.ref === "/fixture/out/first.png" ? workspaceImage : args.ref.endsWith("/generated/one.png") ? generatedImage : args.ref.endsWith("/generated/two.png") ? secondGeneratedPng : PNG } };
  }
  if (channel === IPC.invoke.fsResolveRef) {
    const absolutePath = args.ref.startsWith("/") ? args.ref : "/fixture/" + args.ref;
    return { ok: true, data: { match: {
      root: "external", relativePath: absolutePath.split("/").pop(), absolutePath, matchedBy: "exact",
    } } };
  }
  return { ok: true, data: null };
} };
useAppStore.setState({ activeSessionId: sessionId, retainedSessionIds: [sessionId], sessions: [session], messages });

const viewer = () => document.querySelector("dialog.generated-image-viewer[open]");
function renderTranscript() {
  flushSync(() => root.render(
    <I18nextProvider i18n={i18n}><SlotSessionProvider sessionId={sessionId}>
      <TranscriptDisclosureProvider sessionId={sessionId}>
        <MessageRow message={user} isRunning={false} />
        {showAttachmentCopy ? <div id="attachment-copy"><MessageRow message={{ ...user, id: "attachment-copy" }} isRunning={false} /></div> : null}
        {showOriginal ? <AssistantTurn entry={turn} isActive={false} /> : null}
        {revisions.map(({ id, entry }) => <div key={id} id={id}><AssistantTurn entry={entry} isActive={false} /></div>)}
      </TranscriptDisclosureProvider>
    </SlotSessionProvider></I18nextProvider>,
  ));
}
window.fx = {
  async mount() {
    i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: en } } });
    root = createRoot(document.getElementById("root"));
    renderTranscript();
  },
  appendImageReply(missing = false) {
    workspaceImage = missing ? null : updated;
    generatedImage = updated;
    const id = "revision-" + ++replyNumber;
    const newMessage = message(id, "assistant", "![Revised chart " + replyNumber + "](/fixture/out/first.png)");
    const nextTool = message("tool-" + id, "tool", "", {
      ...generated, id: "tool-" + id, toolCallId: "tool-" + id,
    });
    const entry = buildTranscriptEntries([message("prompt-" + id, "user", "Show the revised image"), nextTool, newMessage]).entries.find((entry) => entry.kind === "assistant-turn");
    revisions.push({ id, entry });
    renderTranscript();
  },
  hideOriginal() {
    showOriginal = false;
    renderTranscript();
  },
  restoreOriginal(missing = false) {
    workspaceImage = missing ? null : updated;
    showOriginal = true;
    renderTranscript();
  },
  readCount,
  appendAttachmentCopy() {
    showAttachmentCopy = true;
    renderTranscript();
  },
  imageVersions: () => ({ original, updated }),
  inlineImageOffset() {
    const body = document.querySelector(".message-user-text");
    const chip = body.querySelector(".message-attachment-image-chip button").getBoundingClientRect();
    const text = body.querySelector("[data-source-start]").getClientRects()[0];
    return (chip.top + chip.bottom - text.top - text.bottom) / 2;
  },
  viewer() {
    const dialog = viewer();
    if (!dialog) return null;
    const image = dialog.querySelector(".generated-image-viewer-viewport img");
    return {
      heading: dialog.querySelector(".generated-image-viewer-caption strong").textContent,
      position: dialog.querySelector(".generated-image-viewer-caption [role=status]")?.textContent ?? null,
      // Whether previous and next can be used.
      steps: [...dialog.querySelectorAll(".generated-image-viewer-step")].map((item) => !item.disabled),
      actions: [...dialog.querySelectorAll(".generated-image-viewer-actions [aria-label]")]
        .map((item) => item.getAttribute("aria-label")),
      download: dialog.querySelector("a[download]")?.getAttribute("download") ?? null,
      src: image?.getAttribute("src") ?? null,
      loaded: Boolean(image?.complete && image.naturalWidth > 0),
    };
  },
  focused() {
    const element = document.activeElement;
    return element?.getAttribute("aria-label") ?? element?.className ?? null;
  },
  ipc: (channel) => calls.filter((call) => call.channel === IPC.invoke[channel]).map((call) => call.args),
  tabs: () => useAppStore.getState().workPanelTabs.map((tab) => tab.resource),
  disallowLocalTools() {
    useAppStore.setState({ sessions: [{ ...session, capabilities: { canUseLocalTools: false } }] });
  },
  frames: () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
};
`;

const runner = `
const { app, BrowserWindow, session } = require("electron");
const assert = require("node:assert/strict");
const { join } = require("node:path");
app.setPath("userData", join(__dirname, "profile"));
const watchdog = setTimeout(() => { console.error("watchdog expired"); app.exit(1); }, 60_000);
app.whenReady().then(async () => {
  const png = Buffer.from(${JSON.stringify(PNG_BASE64)}, "base64");
  // The remote image host: the renderer shows remote images, it never fetches them.
  session.defaultSession.protocol.handle("https", () => new Response(png, { headers: { "content-type": "image/png" } }));
  const win = new BrowserWindow({ show: false, width: 1000, height: 800, webPreferences: { backgroundThrottling: false } });
  const evaluate = (source) => win.webContents.executeJavaScript(source, true);
  const wait = async (source) => {
    const deadline = Date.now() + 10_000;
    while (!await evaluate(source)) {
      if (Date.now() > deadline) throw Error("Timed out: " + source + "\\n" + await evaluate("document.body.innerText"));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  // A hidden window takes no OS pointer input, so pointer events are
  // dispatched on the element; keys still travel as real input events.
  const click = (selector, button = "left") => evaluate("(() => { const el = " + selector
    + "; if (!el) throw Error('Missing ' + " + JSON.stringify(selector) + "); el.scrollIntoView({ block: 'center' });"
    + (button === "right"
      ? " const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true,"
        + " cancelable: true, button: 2, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));"
      : " el.click();")
    + " })()");
  const press = (keyCode) => {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode });
  };
  const action = (label) => "document.querySelector('dialog[open] [aria-label=\\"" + label + "\\"]')";
  const state = () => evaluate("window.fx.viewer()");
  const image = (alt) => "document.querySelector('.message-bubble img[alt=\\"" + alt + "\\"]')";

  await win.loadFile(join(__dirname, "index.html"));
  win.webContents.focus();
  await wait("Boolean(window.fx)");
  await evaluate("window.fx.mount()");
  await wait("document.querySelectorAll('.chat-image-local').length === 2 && document.querySelector('.chat-image-chip') && document.querySelector('.generated-image-preview img')");

  const offset = await evaluate("window.fx.inlineImageOffset()");
  assert.ok(Math.abs(offset) <= 2, "Inline image offset from text: " + offset + "px");

  // A loaded local image is a named button; a failed one keeps its file chip.
  assert.deepEqual(await evaluate(image("Second chart") + ".getAttribute('role') + ':' + " + image("Second chart") + ".tabIndex"), "button:0");
  assert.equal(await evaluate(image("Second chart") + ".getAttribute('aria-label')"), "Second chart");

  // Pointer: the clicked image is selected among this message's images.
  await click(image("Second chart"));
  await wait("Boolean(window.fx.viewer())");
  let viewer = await state();
  assert.equal(viewer.heading, "Second chart");
  assert.equal(viewer.position, "3 of 3");
  assert.deepEqual(viewer.steps, [true, false]);
  assert.deepEqual(viewer.actions, ["Preview in the side panel", "Show in folder", "Copy image", "Download"]);
  assert.equal(viewer.download, "second.png");
  assert.match(viewer.src, /^data:image\\/png;base64,/);
  assert.deepEqual(await evaluate("window.fx.tabs()"), [], "the side panel stays closed");
  assert.deepEqual(await evaluate("window.fx.ipc('browserOpenExternal')"), [], "clicking the image does not follow its wrapping link");

  // A remote image shows with zoom, and only offers the browser.
  press("Left");
  await wait("window.fx.viewer()?.position === '2 of 3'");
  await wait("window.fx.viewer()?.loaded");
  viewer = await state();
  assert.equal(viewer.heading, "Remote cat");
  assert.equal(viewer.src, "https://images.example/cat.png");
  assert.deepEqual(viewer.actions, ["Open in browser"]);
  assert.equal(viewer.download, null);
  assert.equal(await evaluate("Boolean(document.querySelector('.generated-image-viewer-zoom output'))"), true);
  await click(action("Open in browser"));
  await wait("!window.fx.viewer()");
  assert.deepEqual(await evaluate("window.fx.ipc('browserOpenExternal')"), [{ url: "https://images.example/cat.png" }]);
  assert.equal(await evaluate("window.fx.focused()"), "Second chart", "focus returns to the clicked image");

  // Keyboard: Enter opens, Escape closes and returns focus.
  await evaluate(image("First chart") + ".focus()");
  press("Enter");
  await wait("window.fx.viewer()?.position === '1 of 3'");
  assert.equal((await state()).heading, "First chart");
  press("Escape");
  await wait("!window.fx.viewer()");
  assert.equal(await evaluate("window.fx.focused()"), "First chart");
  await evaluate(image("Remote cat") + ".focus()");
  press("Space");
  await wait("window.fx.viewer()?.position === '2 of 3'");
  press("Escape");
  await wait("!window.fx.viewer()");
  assert.equal(await evaluate("window.fx.focused()"), "Remote cat");

  // Like a lightbox: a click on the image keeps it, a click beside it closes.
  await click(image("First chart"));
  await wait("window.fx.viewer()?.loaded");
  assert.equal(await evaluate("window.fx.viewer() && window.fx.viewer().steps.length"), 2);
  await click("document.querySelector('.generated-image-viewer-viewport img')");
  await evaluate("window.fx.frames()");
  assert.equal((await state()).heading, "First chart");
  await click("document.querySelector('.generated-image-viewer-viewport')");
  await wait("!window.fx.viewer()");
  assert.equal(await evaluate("window.fx.focused()"), "First chart");

  // The side panel and the file manager stay one action away.
  await click(image("First chart"));
  await wait("Boolean(window.fx.viewer())");
  await click(action("Show in folder"));
  await wait("window.fx.ipc('fsReveal').length === 1");
  assert.equal(await evaluate("window.fx.ipc('fsReveal')[0].path"), "/fixture/out/first.png");
  await click(action("Preview in the side panel"));
  await wait("!window.fx.viewer() && window.fx.tabs().includes('/fixture/out/first.png')");

  // An image that cannot be shown keeps the chip, which opens the file.
  await click("document.querySelector('.chat-image-chip')");
  await wait("window.fx.tabs().includes('/fixture/out/missing.png')");
  assert.equal(await state(), null);

  // The right-click menu still offers the picture's copy before the file actions.
  await click(image("Second chart"), "right");
  await wait("[...document.querySelectorAll('[role=menuitem]')].some((item) => item.textContent.includes('Copy image'))");
  assert.equal(await state(), null);
  press("Escape");
  await wait("!document.querySelector('[role=menu]')");

  // A user message's attachments form their own gallery.
  await click("document.querySelectorAll('.message-attachment-image-chip button')[1]");
  await wait("window.fx.viewer()?.position === '2 of 2'");
  viewer = await state();
  assert.equal(viewer.heading, "after.png");
  assert.deepEqual(viewer.steps, [true, false]);
  assert.deepEqual(viewer.actions, ["Preview in the side panel", "Show in folder", "Copy image", "Download"]);
  await click(action("Preview in the side panel"));
  await wait("!window.fx.viewer() && window.fx.tabs().includes('/fixture/attachments/" + "b".repeat(64) + "')");

  // The generated-image gallery keeps its own labels and file names.
  await click("document.querySelector('.generated-image-preview')");
  await wait("Boolean(window.fx.viewer())");
  viewer = await state();
  assert.equal(viewer.heading, "Generated image 1");
  assert.equal(viewer.position, "1 of 2");
  assert.deepEqual(viewer.steps, [false, true]);
  assert.deepEqual(viewer.actions, ["Preview in the side panel", "Show in folder", "Copy image", "Download"]);
  assert.equal(viewer.download, "generated-image-1.png");
  const previews = "document.querySelectorAll('dialog[open] .generated-image-viewer-thumb')";
  await wait(previews + ".length === 2 && " + previews + "[1].querySelector('img')?.naturalWidth === 2");
  await evaluate("(() => { const next = " + previews + "[1].querySelector('img');"
    + " const decode = next.decode.bind(next);"
    + " next.decode = () => new Promise((resolve) => { window.fx.finishThumbnail = () => decode().then(resolve); });"
    + " })()");
  await click(previews + "[1]");
  await wait("typeof window.fx.finishThumbnail === 'function'");
  assert.equal((await state()).heading, "Generated image 1", "keep the current image while the target decodes");
  await click(previews + "[0]");
  await evaluate("window.fx.finishThumbnail(); window.fx.frames()");
  assert.equal((await state()).heading, "Generated image 1", "reselecting the current image cancels the pending move");
  await evaluate("delete " + previews + "[1].querySelector('img').decode");
  await click(previews + "[1]");
  await wait("window.fx.viewer()?.position === '2 of 2'");
  assert.equal((await state()).download, "generated-image-2.png");
  assert.equal(await evaluate(previews + "[1].getAttribute('aria-current')"), "true");
  assert.equal(await evaluate("document.querySelector('dialog[open] .generated-image-viewer-viewport img')?.dataset.sized"), "true");
  win.setContentSize(600, 700);
  await wait("innerWidth === 600");
  const narrow = await evaluate("(() => {"
    + " const strip = document.querySelector('.generated-image-viewer-thumbs');"
    + " const footer = document.querySelector('.generated-image-viewer-footer');"
    + " const bounds = strip.getBoundingClientRect();"
    + " const label = footer.querySelector('strong');"
    + " return { stripLeft: bounds.left, stripRight: bounds.right, stripBottom: bounds.bottom,"
    + " viewportWidth: innerWidth, footerTop: footer.getBoundingClientRect().top,"
    + " labelWidth: label.clientWidth, labelScrollWidth: label.scrollWidth };"
    + " })()");
  assert.ok(narrow.stripLeft >= 0 && narrow.stripRight <= narrow.viewportWidth, JSON.stringify(narrow));
  assert.ok(narrow.stripBottom <= narrow.footerTop, JSON.stringify(narrow));
  assert.ok(narrow.labelScrollWidth <= narrow.labelWidth, JSON.stringify(narrow));
  press("Escape");
  await wait("!window.fx.viewer()");
  assert.equal(await evaluate("document.activeElement.classList.contains('generated-image-preview')"), true);

  // A new assistant reply must resolve a mutable workspace path again, even
  // when the earlier reply is still mounted and displays the same pathname.
  win.setContentSize(1000, 800);
  const previousReads = await evaluate("window.fx.ipc('fsReadImageDataUrl').filter((read) => read.ref === '/fixture/out/first.png').length");
  await evaluate("window.fx.appendImageReply()");
  await wait("Boolean(document.querySelector('#revision-1 img.chat-image-local')?.complete)");
  const revisions = await evaluate("({ old: document.querySelector('img[alt=\\"First chart\\"]').src, latest: document.querySelector('#revision-1 img.chat-image-local').src, ...window.fx.imageVersions() })");
  // Keep the test failure readable; avoid dumping the full encoded PNG.
  assert.ok(revisions.old === revisions.original, "the mounted original remains unchanged");
  assert.ok(revisions.latest === revisions.updated, "new reply reads the updated bytes, not the original cached image");

  assert.equal(await evaluate("window.fx.ipc('fsReadImageDataUrl').filter((read) => read.ref === '/fixture/out/first.png').length"), previousReads + 1);

  // The revised reply's viewer shares its fresh bytes rather than the first
  // reply's cache, and reopening the older reply still shows its own image.
  await click(image("Revised chart 1"));
  await wait("window.fx.viewer()?.loaded");
  assert.ok((await state()).src === revisions.updated, "the revised message's viewer shows its own bytes");
  press("Escape");
  await wait("!window.fx.viewer()");
  await click(image("First chart"));
  await wait("window.fx.viewer()?.loaded");
  assert.ok((await state()).src === revisions.original, "the first message's viewer still shows its own bytes");
  press("Escape");
  await wait("!window.fx.viewer()");
  assert.equal(await evaluate("window.fx.ipc('fsReadImageDataUrl').filter((read) => read.ref === '/fixture/out/first.png').length"), previousReads + 1);

  await evaluate("window.fx.appendImageReply(true)");
  await wait("Boolean(document.querySelector('#revision-2 .chat-image-chip'))");
  assert.equal(await evaluate("Boolean(document.querySelector('#revision-2 img.chat-image-local'))"), false);

  // The second GenerateImages result is separately scoped even though it
  // uses the same path, while the earlier, still mounted result stays intact.
  await wait("document.querySelector('#revision-1 .generated-image-preview img')?.complete");
  const newGenerated = await evaluate("document.querySelector('#revision-1 .generated-image-preview img')?.src");
  assert.ok(newGenerated === revisions.updated, "a second generated image gallery loads the updated bytes");
  const originalGenerated = await evaluate("document.querySelector('.generated-image-thumb img')?.src");
  assert.ok(originalGenerated !== revisions.updated, "original generated image gallery keeps its own bytes");

  // Unmount and restore the same historical turn in the same tree position.
  // A replacement must read again; a deleted path falls back to a chip.
  await evaluate("window.fx.hideOriginal()");
  await wait("!document.querySelector('img[alt=\\"First chart\\"]')");
  const beforeRestore = await evaluate("window.fx.readCount('/fixture/out/first.png')");
  await evaluate("window.fx.restoreOriginal()");
  await wait("document.querySelector('img[alt=\\"First chart\\"]')?.complete");
  assert.ok(await evaluate("document.querySelector('img[alt=\\"First chart\\"]').src === window.fx.imageVersions().updated"), "remount reads the overwritten image");
  assert.equal(await evaluate("window.fx.readCount('/fixture/out/first.png')"), beforeRestore + 1);
  await evaluate("window.fx.hideOriginal()");
  await evaluate("window.fx.restoreOriginal(true)");
  await wait("!document.querySelector('img[alt=\\"First chart\\"]') && document.querySelector('.chat-image-chip')");
  assert.equal(await evaluate("window.fx.readCount('/fixture/out/first.png')"), beforeRestore + 2);

  // Content-addressed refs still share their immutable bytes across messages.
  const attachment = "attachments/" + "a".repeat(64);
  const attachmentReads = await evaluate("window.fx.readCount(" + JSON.stringify(attachment) + ")");
  assert.equal(attachmentReads, 1);
  await evaluate("window.fx.appendAttachmentCopy()");
  await wait("document.querySelector('#attachment-copy .message-attachment-image-chip button')");
  assert.equal(await evaluate("window.fx.readCount(" + JSON.stringify(attachment) + ")"), attachmentReads);

  // Without local tools a remote image stays inert, as before.
  const opened = (await evaluate("window.fx.ipc('browserOpenExternal')")).length;
  await evaluate("window.fx.disallowLocalTools()");
  await wait("!" + image("Remote cat") + ".hasAttribute('role')");
  await click(image("Remote cat"));
  await evaluate("window.fx.frames()");
  assert.equal(await state(), null);
  assert.equal((await evaluate("window.fx.ipc('browserOpenExternal')")).length, opened);

  console.log("PASS transcript image viewer");
  clearTimeout(watchdog);
  app.exit(0);
}).catch((error) => { clearTimeout(watchdog); console.error(error); app.exit(1); });
`;

test("transcript images open the zoom viewer over their message's images", {
  timeout: 90_000,
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const root = repositoryRoot();
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "pi-transcript-image-viewer-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "apps/desktop/src"), loader: "tsx" },
      bundle: true, jsx: "automatic", format: "esm", outfile: join(temp, "fixture.js"),
      conditions: ["style"],
      loader: { ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl", ".svg": "dataurl" },
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
    });
    await writeFile(join(temp, "index.html"), `<!doctype html>
      <meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: https:">
      <link rel="stylesheet" href="fixture.css">
      <div id="root"></div><script type="module" src="fixture.js"></script>`);
    await writeFile(join(temp, "main.cjs"), runner);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = await promisify(execFile)(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env, timeout: 75_000,
    }).catch((error) => error);
    assert.match(result.stdout ?? "", /PASS transcript image viewer/, `${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
