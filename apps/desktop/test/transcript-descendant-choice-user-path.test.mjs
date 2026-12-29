import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { ReviewChangeCard } from "../../apps/desktop/src/components/ReviewChangeCard";
import { AssistantTurnBody } from "../../apps/desktop/src/features/chat/transcript/AssistantTurnBody";
import { TranscriptDisclosureProvider } from "../../apps/desktop/src/features/chat/transcript/disclosure";
import { buildTranscriptEntries } from "../../apps/desktop/src/lib/assistant-turns";
import { SlotSessionProvider } from "../../apps/desktop/src/plugins/renderer-slots/use-slots";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: catalogs.en } } });
window.piDesktop = { platform: "darwin", channels: IPC,
  invoke: async () => ({ ok: true, data: undefined }), on: () => () => {} };
useAppStore.setState({ activeSessionId: "session-a" });

const createdAt = "2026-12-22T00:00:00.000Z";
const edit = (id) => ({
  id, role: "tool", content: "", status: "complete", createdAt, toolName: "Edit", toolCallId: "call-" + id,
  toolArgs: { path: "src/" + id + ".ts" }, toolStatus: "success",
  toolResult: { details: { root: "workspace", review: {
    version: 1, snapshotId: "snap-" + id, messageId: id, path: "src/" + id + ".ts",
    operation: "edit", status: "modified", state: "active", additions: 1, deletions: 1, reversible: true,
    hunks: [{ header: "@@ -1 +1 @@", oldStart: 1, oldLines: 1, newStart: 1, newLines: 1,
      lines: [{ type: "del", text: "before" }, { type: "add", text: "after" }] }],
  } } },
});
const messages = [
  { id: "prompt", role: "user", content: "Change it", status: "complete", createdAt },
  edit("edit-a"), edit("edit-b"),
  { id: "answer", role: "assistant", content: "Done", status: "complete", createdAt },
];
const entry = buildTranscriptEntries(messages).entries.find((item) => item.kind === "assistant-turn");
const view = createRoot(document.getElementById("root"));
const frame = () => new Promise(requestAnimationFrame);
const settle = async () => { await frame(); await frame(); };
function check(condition, message) { if (!condition) throw new Error(message); }
const one = (selector) => document.querySelector(selector);
const click = async (element) => { flushSync(() => element.click()); await settle(); };
const isOpen = (element) => element.getAttribute("aria-expanded") === "true";
const turn = () => one(".turn-process > .tool-activity-header");
const group = () => one(".process-activity-group.grouped > .tool-activity-header");
const card = (id) => one('[data-snapshot-id="snap-' + id + '"]');
const cardHeader = (id) => card(id).querySelector(".review-change-card-header");
const setOpen = async (header, open) => { if (isOpen(header()) !== open) await click(header()); };
const diffShown = (id) => isOpen(cardHeader(id)) && Boolean(card(id).querySelector(".review-change-card-body"));

const probes = {
  async transcript() {
    flushSync(() => view.render(
      <SlotSessionProvider sessionId="session-a">
        <TranscriptDisclosureProvider sessionId="session-a">
          <AssistantTurnBody entry={entry} isActive={false} />
        </TranscriptDisclosureProvider>
      </SlotSessionProvider>));
    await settle();
    await setOpen(turn, true);
    await setOpen(group, true);
    check(!isOpen(cardHeader("edit-a")), "A diff opened without the reader asking");
    await click(cardHeader("edit-a"));
    check(diffShown("edit-a"), "The diff did not open");

    for (const [name, parent] of [["turn process", turn], ["activity group", group]]) {
      await click(parent());
      check(!card("edit-a"), "A folded " + name + " kept the diff card mounted");
      await click(parent());
      check(diffShown("edit-a"), "Reopening the " + name + " lost the open diff");
      check(!isOpen(cardHeader("edit-b")), "Reopening the " + name + " opened a sibling diff");
    }

    await click(cardHeader("edit-a"));
    await click(turn());
    await click(turn());
    check(!isOpen(cardHeader("edit-a")), "Reopening the turn undid a closed diff");
  },
  // The Review tab has no transcript disclosure state above it.
  async review() {
    const render = async (openRequest) => {
      flushSync(() => view.render(<ReviewChangeCard message={messages[1]} compact openRequest={openRequest} />));
      await settle();
    };
    flushSync(() => view.render(null));
    await render(undefined);
    check(!isOpen(cardHeader("edit-a")), "A Review card starts open");
    await render(1);
    check(diffShown("edit-a"), "A focus request did not open the Review card");
    await click(cardHeader("edit-a"));
    await render(1);
    check(!isOpen(cardHeader("edit-a")), "The same focus request reopened a closed Review card");
    await render(2);
    check(diffShown("edit-a"), "A new focus request did not reopen the Review card");
    flushSync(() => view.render(null));
    await render(undefined);
    check(!isOpen(cardHeader("edit-a")), "A Review card kept its state across a remount");
    flushSync(() => view.unmount());
  },
};
window.descendantChoiceProbe = async (name) => { await probes[name](); return name; };
`;

test("folding a parent keeps the diff choices made inside it", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-descendant-choice-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env": '{"DEV":false,"MODE":"production"}' },
      loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    const styles = await Promise.all(["tokens", "base"].map((name) =>
      readFile(join(root, `apps/desktop/src/styles/${name}.css`), "utf8")));
    await writeFile(join(temp, "style.css"), styles.join("\n"));
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><title>Descendant choices</title><link rel="stylesheet" href="style.css"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1000, height: 800,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    for (const name of ["transcript", "review"]) {
      console.log("DESCENDANT_CHOICE " + await win.webContents.executeJavaScript("window.descendantChoiceProbe(" + JSON.stringify(name) + ")"));
    }
    app.exit(0);
  } catch (error) { console.error(error); app.exit(1); }
});
`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 45_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally { clearTimeout(timeout); }
    assert.equal(code, 0, output.slice(-6000));
    assert.deepEqual(
      output.split(/\r?\n/).filter((line) => line.startsWith("DESCENDANT_CHOICE ")),
      ["DESCENDANT_CHOICE transcript", "DESCENDANT_CHOICE review"],
    );
  } finally { await rm(temp, { recursive: true, force: true }); }
});
