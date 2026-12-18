/**
 * Scheduled empty-state templates through the real page, store, and English
 * catalog in Electron. Only the host API reads are stubbed, with controllable
 * list responses so loading, failure, empty and saved states are observable.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { ScheduledPage } from "../../apps/desktop/src/pages/ScheduledPage";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const calls = { list: 0, create: [], update: [], remove: [], execute: [] };
let pendingList = null;
api.listScheduled = () => new Promise((resolve, reject) => {
  calls.list += 1;
  pendingList = { resolve, reject };
});
api.listScheduledRuns = async () => ({ runs: [] });
api.listProjects = async () => ({ projects: [] });
api.createScheduled = async (draft) => {
  calls.create.push(draft);
  return { task: { id: "created-1", ...draft } };
};
api.updateScheduled = async (input) => {
  calls.update.push(input);
  return { task: input };
};
api.deleteScheduled = async (id) => {
  calls.remove.push(id);
  return {};
};
api.executeScheduled = async (sessionId) => {
  calls.execute.push(sessionId);
  return { sessionId: "run-session" };
};

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });
useAppStore.setState({
  providers: [],
  workspace: { path: "/workspace/demo" },
});

const rootNode = createRoot(document.getElementById("root"));
function check(condition, message) {
  if (!condition) throw new Error(message + " body=" + document.body.textContent.slice(0, 400));
}
async function until(predicate, message) {
  for (let n = 0; n < 400; n += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  check(false, message);
}
const cards = () => [...document.querySelectorAll(".scheduled-template-card")];
const form = () => document.querySelector("form.dest-create");
const buttonByText = (text) => [...document.querySelectorAll("button")]
  .find((button) => button.textContent.trim() === text);

window.scheduledTemplatesProbe = async () => {
  flushSync(() => rootNode.render(<ScheduledPage />));
  // Loading: the list read is pending, so neither cards nor the error panel show.
  await until(() => pendingList !== null, "the task list was never requested");
  check(cards().length === 0, "cards rendered while the task list was loading");
  check(!form(), "the create form rendered before the reader opened it");

  // A failed load shows the error panel and suppresses the cards, empty
  // panel included in the "no cards over the empty state" rule.
  pendingList.reject(new Error("list failed"));
  await until(() => document.querySelector("[role=alert]")?.textContent.includes("list failed"),
    "the load failure is not reported");
  check(cards().length === 0, "cards rendered after a failed load");

  // Retrying resolves an empty list: the empty panel and three template cards appear.
  flushSync(() => document.querySelector(".scheduled-error button").click());
  await until(() => calls.list === 2 && pendingList !== null, "retry did not read the task list again");
  pendingList.resolve({ tasks: [] });
  await until(() => cards().length === 3, "the empty list did not render three template cards");
  check(document.body.textContent.includes("Start from a template"), "the template heading is missing");
  check(cards().map((card) => card.dataset.template).join(",") === "worktree,weekly-report,github",
    "template card order changed");
  check(document.body.textContent.includes("Weekly · 22:00")
    && document.body.textContent.includes("Weekly · 19:00")
    && document.body.textContent.includes("Daily · 09:00"), "generated cadence lines are missing");
  check(calls.create.length === 0 && calls.update.length === 0, "rendering templates wrote a task");

  // Activating a card prefills the create form and keeps the card row hidden.
  flushSync(() => cards()[0].click());
  await until(() => form() !== null, "clicking a card did not open the create form");
  check(form().querySelector("input").value === "Clean up worktrees weekly", "the template title was not prefilled");
  const prompt = form().querySelector("textarea").value;
  check(prompt.includes("git worktree list") && prompt.includes("git worktree remove"),
    "the template instruction was not prefilled");
  const editorText = form().textContent;
  check(editorText.includes("Create task") && !editorText.includes("Edit task"),
    "a template must open the create form, not the edit form");
  check(editorText.includes("Weekly") && editorText.includes("Sun"), "the weekly cadence and weekday were not prefilled");
  check(editorText.includes("Ask every time"), "permission did not keep the ask default");
  check(editorText.includes("Default model"), "model did not keep the app default");
  check(editorText.includes("New conversation per run"), "conversation mode did not keep the per-run default");
  check(editorText.includes("project"), "the project did not keep the current workspace default");
  check(cards().length === 0, "cards stayed visible with the editor open");
  check(calls.create.length === 0 && calls.update.length === 0, "opening a template already wrote a task");

  // Cancelling drops the draft: no task, and the cards return.
  flushSync(() => buttonByText("Cancel").click());
  await until(() => cards().length === 3, "cancelling did not bring the template cards back");
  check(calls.create.length === 0 && calls.update.length === 0, "cancelling wrote a task");

  // A second template remounts the editor with its own prefilled values, and
  // saving creates through the existing create path once.
  flushSync(() => cards()[1].click());
  await until(() => form() !== null, "the second template did not open the create form");
  check(form().querySelector("input").value === "Weekly project report", "switching templates kept the old title");
  check(form().querySelector("textarea").value.includes("Git history"), "switching templates kept the old instruction");
  const listBeforeSave = pendingList;
  flushSync(() => form().querySelector('button[type=submit]').click());
  await until(() => calls.create.length === 1, "saving the template draft did not create one task");
  const draft = calls.create[0];
  check(draft.title === "Weekly project report", "saved title: " + draft.title);
  check(draft.prompt.includes("Git history"), "saved instruction did not come from the template");
  check(draft.cadence === "weekly", "saved cadence: " + draft.cadence);
  check(draft.schedule.hour === 19 && draft.schedule.minute === 0 && draft.schedule.weekday === 4
    && JSON.stringify(draft.schedule.weekdays) === "[4]", "saved schedule: " + JSON.stringify(draft.schedule));
  check(draft.permissionMode === "ask", "saved permission: " + draft.permissionMode);
  check(draft.sessionMode === "perRun", "saved conversation mode: " + draft.sessionMode);
  check(draft.workspacePath === "/workspace/demo", "saved project: " + draft.workspacePath);
  check((draft.providerId ?? null) === null && (draft.modelId ?? null) === null,
    "a template decided the model: " + draft.providerId + "/" + draft.modelId);
  check(calls.update.length === 0 && calls.remove.length === 0, "saving a new task touched another task");

  // Refreshing after the save returns the created task: the cards disappear
  // and the task column returns.
  const saved = { id: "created-1", ...draft, mode: "agent", enabled: true,
    createdAt: "2026-12-18T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z" };
  await until(() => pendingList !== null && pendingList !== listBeforeSave,
    "saving did not refresh the task list");
  pendingList.resolve({ tasks: [saved] });
  await until(() => cards().length === 0 && document.querySelector(".scheduled-task") !== null,
    "the created task did not replace the template cards");
  check(!document.querySelector("form.dest-create"), "the editor stayed open after a successful save");

  flushSync(() => rootNode.unmount());
  return { passed: true };
};
`;

test("empty-state templates gate on the list state, prefill the form, and only save on submit", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-scheduled-templates-ui-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><div class="main-pane"><div id="root"></div></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      offscreen: process.platform === "win32" } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("SCHEDULED_TEMPLATES_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.scheduledTemplatesProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("SCHEDULED_TEMPLATES_PROBE "));
    assert.ok(line, output.slice(-6000));
    assert.equal(JSON.parse(line.slice("SCHEDULED_TEMPLATES_PROBE ".length)).passed, true);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
