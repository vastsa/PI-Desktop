/**
 * ADR 0346: `@agent` in the composer. Drives the real draft, completions,
 * input and menu against a stubbed delegation catalog and file index, then
 * checks the accepted chip serializes to a token the send-time resolver reads.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary, showFrameFixture } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { findAgentMentions, serializeComposerFileReferences } from "@pi-desktop/shared";
import { useComposerDraft } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerDraft";
import { useComposerAttachments } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerAttachments";
import { useComposerCompletions } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerCompletions";
import { useComposerSubmit } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerSubmit";
import { loadComposerInputHistory, rememberComposerInput } from "../../apps/desktop/src/lib/composer-input-history";
import { promptAttachmentsFromDraft } from "../../apps/desktop/src/stores/helpers/store-helpers";
import { ComposerInput } from "../../apps/desktop/src/features/chat/composer/ComposerInput";
import { ComposerAutocomplete } from "../../apps/desktop/src/components/ComposerAutocomplete";
import { setEditorCaret } from "../../apps/desktop/src/features/chat/composer/editor";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

api.composerCommands = async () => ({ commands: [
  { name: "skill:plugin/review", title: "Review", skillId: "plugin/review", kind: "skill" },
  { name: "compact", title: "Compact", kind: "builtin", id: "builtin.agent.compact" },
] });
let catalogReads = 0;
let catalogMode;
api.fsIndex = async () => ({ entries: [
  { path: "README.md", kind: "file" }, { path: "fixer", kind: "file" },
  { path: "app", kind: "dir" }, { path: "app/child.ts", kind: "file" },
], truncated: false });
const resolveFolder = async (path, sessionId, options) => ({
  match: path === "app" && sessionId === "s1" && options?.allowDirectory
    ? { root: "workspace", relativePath: path, absolutePath: "/repo/app", matchedBy: "exact-relative", target: "directory" }
    : null,
});
api.fsResolveRef = resolveFolder;
api.subagentCatalog = async ({ mode }) => {
  catalogReads += 1;
  catalogMode = mode;
  return {
    subagents: [
      { name: "explorer", description: "Fast codebase search" },
      { name: "fixer", description: "Implements a change" },
    ],
    builtins: [], diagnostics: [], projectPath: "/repo",
  };
};

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });
useAppStore.setState({ activeSessionId: "s1", workspace: { path: "/repo", name: "repo" } });

const noop = () => {};
let draft;
let sent;
function Fixture({ agentsEnabled, agentMode = "agent" }) {
  draft = useComposerDraft({
    variant: "docked", activeSessionId: "s1", workspacePath: "/repo",
    sessions: [{ id: "s1" }], composerPrefill: null, clearComposerPrefill: noop,
    t: (key) => key, invalidateComposerTransforms: noop, inputBlocked: false,
  });
  const completions = useComposerCompletions({
    value: draft.value, cursor: draft.cursor, composing: draft.composing, enabled: true,
    agentsEnabled, agentMode,
    referenceSessionId: "s1", fileReferencesRef: draft.fileReferencesRef,
    applyEditorDraft: draft.applyEditorDraft, handleInput: draft.handleInput,
    invalidateComposerTransforms: noop,
  });
  const attachments = useComposerAttachments({ draft, activeSessionId: "s1", draftKey: draft.draftKey,
    inputBlocked: false, largePasteThreshold: 600, t: key => key });
  const submission = useComposerSubmit({
    draft, value: draft.value, draftKey: draft.draftKey, activeSessionId: "s1",
    modelReady: true, sendBlocked: false, pasting: false, activeFileReferences: draft.activeFileReferences,
    t: key => key, invalidateComposerTransforms: noop, queuedPrompts: [], showToast: noop,
    sendPrompt: async (content, snapshot, sessionId) => { sent = { content, snapshot, sessionId }; return true; },
    recordHistory: (snapshot, id) => rememberComposerInput(id, snapshot),
  });
  return <>
    <ComposerInput inputRef={draft.ref} value={draft.value} placeholderText="" placeholderKey="fixture"
      inputBlocked={false} pasting={false} enterToSend={false} runActive={false}
      composerAc={completions.ac} onCopy={attachments.copySelection} onPaste={attachments.pasteClipboardFiles}
      onAcceptCompletion={completions.acceptCompletion}
      directoryReferences={draft.activeFileReferences.filter(reference => reference.kind === "directory")}
      onRemoveDirectory={draft.removeDirectoryReference}
      onSubmit={submission.submit} onInsertNewline={noop} onHistoryNavigate={() => false}
      onInput={(source, caret, composing) => completions.handleInput(source, caret, composing)}
      onCompositionStart={() => draft.setComposing(true)}
      onCompositionEnd={() => draft.setComposing(false)}
      onSettledInput={() => draft.setComposing(false)} onFocus={noop} onBlur={noop} />
    <ComposerAutocomplete anchorRef={draft.ref} ac={completions.ac} onAccept={completions.acceptCompletion} />
  </>;
}

const rootNode = createRoot(document.getElementById("root"));
const settle = async () => {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await new Promise((resolve) => setTimeout(resolve, 40));
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
};
const editor = () => document.querySelector(".composer-input");
const options = () => [...document.querySelectorAll('[role="option"]')].map((row) => row.getAttribute("aria-label"));
const headings = () => [...document.querySelectorAll(".composer-model-group-label")].map((row) => row.textContent);
function check(condition, message) {
  if (!condition) throw new Error(message + " options=" + JSON.stringify(options()) + " headings=" + JSON.stringify(headings()));
}
async function until(predicate, message) {
  for (let n = 0; n < 300; n += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  check(false, message);
}
async function type(text) {
  await new Promise(resolve => requestAnimationFrame(resolve));
  const el = editor();
  el.textContent = text;
  setEditorCaret(el, text.length);
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  await settle();
}

window.agentMentionProbe = async () => {
  // Plan / Goal: no Agents group, the file menu is unchanged.
  flushSync(() => rootNode.render(<Fixture agentsEnabled={false} />));
  await settle();
  editor().focus();
  await type("@");
  await until(() => options().includes("README.md"), "the @ menu did not open");
  check(!options().includes("@explorer"), "Plan mode must not offer agents");
  check(headings().length === 0, "a plain file list carries no headings");
  check(catalogReads === 0, "Plan mode must not read the delegation catalog");

  // Agent mode: an Agents group above the files; a root file shadows its agent.
  flushSync(() => rootNode.render(<Fixture agentsEnabled />));
  await type("");
  await type("@");
  await until(() => options().includes("@explorer"), "Agent mode did not offer the explorer");
  check(JSON.stringify(headings()) === JSON.stringify(["Agents", "Files"]), "Agents and Files headings");
  check(!options().includes("@fixer"), "a root file named fixer must hide that agent");
  check(options().indexOf("@explorer") < options().indexOf("README.md"), "agents list above files");

  const press = key => editor().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  const folder = () => document.querySelector('.directory-reference-card[title="/repo/app"]');
  await type("read @app");
  press("Enter");
  await until(folder, "Enter should attach a folder instead of completing its path");
  check(!sent && draft.value === "read " && !options().length, "folder selection should consume only the trigger");
  check(serializeComposerFileReferences(draft.value, draft.fileReferencesRef.current).includes("<dir>/repo/app</dir>"), "folder lost at serialization");
  await type("@app");
  document.querySelector('[role="option"][aria-label="app"]').dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await until(() => !options().length, "folder click did not close the menu");
  check(document.querySelectorAll(".directory-reference-card").length === 1, "duplicate folder");
  folder().querySelector(".directory-reference-remove").click();
  await until(() => !folder(), "folder was not removable");
  for (const browse of [() => press("Tab"), () => document.querySelector(".composer-ac-browse").click()]) {
    await type("@app");
    await until(() => options()[0] === "app", "folder must be highlighted before browsing");
    browse();
    await until(() => draft.value === "@app/" && options()[0] === "app/child.ts", "browse should offer children first");
    check(!folder() && options().includes("app"), "current folder must remain selectable");
    press("Enter");
    await until(() => draft.fileReferencesRef.current.some(reference => reference.path === "app/child.ts"), "child file was not selectable");
    await type("");
  }
  let finishResolution;
  api.fsResolveRef = (...args) => new Promise(resolve => { finishResolution = () => resolve(resolveFolder(...args)); });
  await type("@app");
  press("Enter");
  await type("new draft");
  finishResolution();
  await settle();
  check(!folder() && draft.value === "new draft", "late folder resolution overwrote edits");
  api.fsResolveRef = async () => ({ match: { ...(await resolveFolder("app", "s1", { allowDirectory: true })).match,
    projectRoot: { primary: false }, absolutePath: "/other/app" } });
  await type("@app");
  press("Enter");
  await settle();
  check(draft.value === "@app" && !document.querySelector(".directory-reference-card"), "another root supplied a folder");
  api.fsResolveRef = resolveFolder;
  await type("@app/");
  press("ArrowUp");
  await settle();
  press("Enter");
  await until(folder, "current folder could not be selected");
  editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
  await until(() => sent && !folder(), "folder-only prompt was not sent");
  check(sent.content.includes("<dir>/repo/app</dir>"), "missing folder in submitted prompt");
  sent = undefined;

  flushSync(() => rootNode.render(<Fixture agentsEnabled agentMode="ptc" />));
  await type("@");
  await until(() => catalogMode === "ptc" && options().includes("@explorer"), "PTC did not load the agent catalog");
  check(!options().includes("@fixer"), "a root file must still shadow its agent in PTC");

  // Type before the first animation frame after accepting a chip. A stale
  // deferred caret would rewind the new query and close its menu.
  await type("/review");
  await until(() => document.querySelector('.composer-ac-name')?.textContent === "/skill:plugin/review", "missing Skill");
  flushSync(() => press("Enter"));
  check(editor().querySelector('[data-skill]'), "the Skill must be committed before typing again");
  check(document.execCommand("insertText", false, " @expl"), "could not enter adjacent mention");
  await settle();
  check(options().includes("@explorer") && draft.cursor === draft.value.length,
    "accepting the preceding chip rewound the next mention");

  // Mid-sentence accept → one atomic chip that serializes to a resolvable token.
  await type("look @expl");
  await until(() => options()[0] === "@explorer", "the query did not rank the explorer first");
  editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await settle();
  const chips = [...editor().querySelectorAll(".composer-chip[data-agent]")];
  check(chips.length === 1 && chips[0].dataset.agent === "explorer", "accepting did not place one agent chip");
  check(chips[0].textContent.includes("explorer"), "the chip must show the agent name");
  const references = draft.fileReferencesRef.current;
  check(references.length === 1 && references[0].kind === "agent", "the chip must be an agent reference");
  const text = draft.value + "where the retry policy lives";
  const serialized = serializeComposerFileReferences(text, references);
  check(findAgentMentions(serialized, new Set(["explorer"])).length === 1, "the serialized prompt lost the mention");

  // Only a selected Skill gets a node. Ordinary slash commands stay editable.
  const acceptSlash = async (query, name) => {
    await type(query);
    await until(() => document.querySelector('.composer-ac-name')?.textContent === name, "missing " + name);
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
  };
  await acceptSlash("/compact", "/compact");
  check(draft.value === "/compact " && !editor().querySelector(".composer-chip"), "ordinary command became a chip");
  await acceptSlash("please /review", "/skill:plugin/review");
  const skill = () => editor().querySelector('[data-skill="plugin/review"]');
  check(skill()?.contentEditable === "false", "selected Skill is not an atomic node");
  check(skill().textContent.includes("Review"), "missing Skill label");
  document.execCommand("insertText", false, "changes");
  await settle();
  const prompt = () => serializeComposerFileReferences(draft.value, draft.fileReferencesRef.current);
  check(prompt() === "please /skill:plugin/review changes", "arguments or canonical Skill token lost");
  document.execCommand("selectAll");
  const clipboardData = new DataTransfer();
  const transfer = type => editor().dispatchEvent(new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true }));
  const visible = draft.value.replace(skill().dataset.token, "Review");
  check(!transfer("copy") && clipboardData.getData("text/plain") === visible, "copy lost the visible Skill label");
  check(!transfer("paste"), "mixed selection paste was not handled");
  await settle();
  check(skill() && prompt() === "please /skill:plugin/review changes", "paste lost the Skill or surrounding text");
  const copiedToken = skill().dataset.token;
  setEditorCaret(editor(), draft.value.length);
  transfer("paste");
  await settle();
  const duplicated = editor().querySelectorAll(".composer-chip");
  check(duplicated.length === 2 && duplicated[1].dataset.token !== copiedToken, "paste reused an existing chip");
  document.execCommand("selectAll");
  transfer("paste");
  await settle();
  check(draft.activeFileReferences.length === 1, "replaced nodes survived paste");
  const range = document.createRange();
  range.selectNode(skill());
  getSelection().removeAllRanges();
  getSelection().addRange(range);
  document.execCommand("delete");
  await settle();
  check(!skill() && !prompt().includes("/skill:"), "native delete left part of the Skill");
  document.execCommand("undo");
  await settle();
  check(skill() && prompt() === "please /skill:plugin/review changes", "undo lost the Skill identity");
  editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
  await until(() => sent && !draft.value, "submission did not leave the editor");
  check(sent.content === "please /skill:plugin/review changes", "incorrect send payload");
  check(!promptAttachmentsFromDraft(sent.snapshot.fileReferences).length, "Skill traveled as an attachment");
  const [entry] = loadComposerInputHistory("s1");
  draft.restoreDraftForKey("s1", entry);
  await settle();
  check(skill()?.title === "/skill:plugin/review" && prompt() === sent.content, "history lost the Skill node");

  const followUp = "Continue the remaining validation checks";
  const combined = "/compact " + followUp;
  let compactRequest;
  let checkpoint = Promise.withResolvers();
  api.compact = (request) => {
    compactRequest = request;
    return checkpoint.promise;
  };
  const submitByKeyboard = () => {
    editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
  };
  sent = undefined;
  await type(combined);
  submitByKeyboard();
  await until(() => compactRequest || sent, "compact submission did not start");
  check(compactRequest?.sessionId === "s1" && !sent, "the task was sent before compaction");
  check(draft.value === combined, "the draft was cleared before compaction finished");

  checkpoint.reject(new Error("sidecar RPC timeout: agent.compact"));
  await until(() => !useAppStore.getState().isRunning, "the compaction timeout did not settle");
  await settle();
  check(!sent, "the task was sent after compaction timed out");
  check(draft.value === combined && editor().textContent === combined,
    "compaction timeout did not preserve the full composer draft");

  checkpoint = Promise.withResolvers();
  compactRequest = undefined;
  submitByKeyboard();
  await until(() => compactRequest || sent, "retrying the draft did not start compaction");
  check(compactRequest?.sessionId === "s1" && !sent, "the task was sent before the retry completed");
  checkpoint.resolve({ accepted: true });
  await until(() => sent && !draft.value, "the compact follow-up was not submitted");
  check(sent.content === followUp && sent.snapshot.text === followUp && sent.sessionId === "s1",
    "the follow-up did not send only the task to the compacted session");

  flushSync(() => rootNode.unmount());
  return { passed: true, serialized };
};
`;

test("the composer selects or browses folders, sends canonical references and retains the follow-up draft on compaction timeout", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-agent-mention-ui-"));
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
      '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  // Hidden Windows windows need offscreen painting to advance animation frames.
  const win = new BrowserWindow({ show: ${showFrameFixture}, width: 900, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      offscreen: process.platform === "win32" } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("AGENT_MENTION_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.agentMentionProbe()")));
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
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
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
    const line = output.split(/\r?\n/).find((item) => item.startsWith("AGENT_MENTION_PROBE "));
    assert.ok(line, output.slice(-6000));
    const result = JSON.parse(line.slice("AGENT_MENTION_PROBE ".length));
    assert.equal(result.passed, true);
    assert.equal(result.serialized, "look @explorer where the retry policy lives");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
