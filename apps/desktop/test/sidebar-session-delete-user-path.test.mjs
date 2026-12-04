import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const run = promisify(execFile);
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { Sidebar } from "../../apps/desktop/src/components/Sidebar";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const makeSession = (id, title, day) => {
  const at = "2026-10-0" + day + "T00:00:00Z";
  return { id, title, createdAt: at, updatedAt: at, mode: "agent", messageCount: 1 };
};
const large = makeSession("large", "Large session", 3);
const keep = makeSession("keep", "Keep reading", 2);
const fallback = makeSession("fallback", "Fallback", 4);
const untouched = makeSession("untouched", "Untouched", 1);
let sessions = [large, fallback, keep, untouched];
let finishDelete;
let deleteCalls = 0;
let delayedReadId;
let finishRead;
let newTask;
const ok = (data) => ({ ok: true, data });
window.piDesktop = { platform: "darwin", on() { return () => {}; }, async invoke(channel, params) {
  if (channel === IPC.invoke.sessionDelete) {
    deleteCalls += 1;
    return new Promise((resolve) => {
      finishDelete = (failure) => {
        if (failure) {
          resolve({ ok: false, error: { code: "INTERNAL", message: failure } });
        } else {
          sessions = sessions.filter(({ id }) => id !== params);
          resolve(ok({ ok: true }));
        }
      };
    });
  }
  if (channel === IPC.invoke.sessionGet) {
    const session = sessions.find(({ id }) => id === params.id);
    const detail = ok({ session: session ? { ...session, messages: session.messageCount ? [{
      id: session.id + "-message", role: "user", content: session.title + " transcript",
      createdAt: session.createdAt, status: "complete",
    }] : [] } : null });
    return params.id === delayedReadId
      ? new Promise((resolve) => { finishRead = () => resolve(detail); })
      : detail;
  }
  if (channel === IPC.invoke.sessionCreate) {
    const session = { ...makeSession("new", params.title, 6), messageCount: 0 };
    sessions = [session, ...sessions];
    return ok({ session });
  }
  if (channel === IPC.invoke.sessionList) return ok({ sessions });
  if (channel === IPC.invoke.pluginViewClose) return ok({});
  if (channel === IPC.invoke.plansPending) return ok({ plans: [] });
  if (channel === IPC.invoke.pendingInteractive) return ok({ permissions: [], asks: [] });
  throw new Error("Unexpected IPC " + channel);
} };
useAppStore.setState({ sessions, activeSessionId: large.id });

const app = createRoot(document.getElementById("root"));
const noop = () => {};
function Surface({ sidebar }) {
  const messages = useAppStore((state) => state.messages);
  return <>{sidebar ? <Sidebar onToggleSidebar={noop} onNewTask={() => { newTask = useAppStore.getState().newSession(); }} sidebarToggleShortcut=""
    sidebarWidth={275} onWidthChange={noop} onWidthCommit={noop} onResizeCollapse={noop} /> : null}
    <article>{messages.map(({ content }) => content).join(" ")}</article></>;
}
const render = (sidebar) => flushSync(() => app.render(<Surface sidebar={sidebar} />));
const row = (id) => document.querySelector('[data-sidebar-session-row="' + id + '"]');
const main = (id) => row(id).querySelector(".thread-item-main");
const more = (id) => row(id).querySelector('[data-action="session-menu"]');
const frame = () => new Promise(requestAnimationFrame);
function check(condition, message) { if (!condition) throw new Error(message); }
const click = (target) => flushSync(() => target.click());
function confirmDelete(id, menu = "session-danger", actionId = "delete-session") {
  const action = () => document.querySelector('[data-action="' + actionId + '"]');
  click(more(id));
  click(document.querySelector('[data-submenu-trigger="' + menu + '"]'));
  click(action());
  click(action());
}

window.sidebarDeleteProbe = async () => {
  render(true);
  confirmDelete(large.id);
  check(row(large.id).textContent.includes("Deleting Large session"), "missing pending delete label");
  check(!row(large.id).draggable && row(keep.id).draggable, "only the pending row should stop accepting drags");
  render(false);
  render(true);
  check(row(large.id).textContent.includes("Deleting Large session"), "progress lost after closing the sidebar");
  click(more(large.id));
  flushSync(() => row(large.id).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
  check(!document.querySelector('[data-submenu-trigger="session-danger"]') && deleteCalls === 1,
    "pending session actions were not disabled");

  finishDelete("Deletion refused");
  await frame();
  check(!row(large.id).textContent.includes("Deleting"), "failed delete left the row busy");
  check(useAppStore.getState().toasts.some(({ message }) => message === "Deletion refused"),
    "failed deletion was not reported");

  confirmDelete(large.id);
  click(main(keep.id));
  await frame();
  check(document.querySelector("article").textContent === "Keep reading transcript",
    "could not read a different session while deletion was pending");
  finishDelete();
  await frame();
  await frame();
  check(!row(large.id), "successfully deleted session is still listed");
  check(useAppStore.getState().activeSessionId === keep.id, "delete completion replaced the newer selection");

  for (const id of [fallback.id, keep.id]) {
    flushSync(() => main(id).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })));
  }
  confirmDelete(fallback.id, "batch-danger", "batch-delete");
  check(more(fallback.id).disabled && more(keep.id).disabled && deleteCalls === 3,
    "both rows must be marked pending before the first batch request settles");
  await useAppStore.getState().selectSession(fallback.id);
  check(useAppStore.getState().activeSessionId === keep.id,
    "a queued session could be opened from outside the sidebar");
  finishDelete("Batch delete refused");
  await frame();
  check(!more(fallback.id).disabled && more(keep.id).disabled && deleteCalls === 4,
    "batch did not restore the failed row and continue with the next one");
  finishDelete();
  await frame();
  await frame();
  check(!row(keep.id) && row(fallback.id), "batch deletion did not preserve the failed row");
  check(document.querySelector("article").textContent === "Untouched transcript",
    "deleting the active conversation without navigating did not reveal the next one");

  delayedReadId = fallback.id;
  const pendingRead = useAppStore.getState().selectSession(fallback.id);
  check(typeof finishRead === "function", "the transcript read did not reach the preload boundary");
  confirmDelete(fallback.id);
  finishDelete();
  await frame();
  check(!row(fallback.id), "the session was not deleted while its earlier read was pending");
  finishRead();
  await pendingRead;
  await frame();
  check(useAppStore.getState().activeSessionId === untouched.id &&
    document.querySelector("article").textContent === "Untouched transcript",
    "an earlier transcript read reopened a deleted session");

  const empty = { ...makeSession("empty", "Empty draft", 5), messageCount: 0 };
  sessions = [empty, ...sessions];
  await useAppStore.getState().refreshSessions();
  await useAppStore.getState().selectSession(empty.id);
  await frame();
  confirmDelete(empty.id);
  click(document.querySelector('[data-nav="new-task"]'));
  await newTask;
  check(useAppStore.getState().activeSessionId === "new", "new task reused the pending empty draft");
  finishDelete();
  await frame();
  check(!row(empty.id) && useAppStore.getState().activeSessionId === "new",
    "delete completion replaced the new task");
  flushSync(() => app.unmount());
};
`;

test("sidebar keeps another transcript readable while a session delete is pending", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-sidebar-delete-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      loader: { ".png": "file" },
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const { join } = require("node:path");
app.setPath("userData", join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
  } });
  await win.loadFile(join(__dirname, "index.html"));
  await win.webContents.executeJavaScript("window.sidebarDeleteProbe()");
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    await assert.doesNotReject(
      run(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], { env, timeout: 30_000, killSignal: "SIGKILL" }),
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
