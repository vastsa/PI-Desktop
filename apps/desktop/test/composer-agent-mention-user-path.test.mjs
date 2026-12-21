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
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { findAgentMentions, findSkillMentions, serializeComposerFileReferences } from "@pi-desktop/shared";
import { useComposerDraft } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerDraft";
import { useComposerAttachments } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerAttachments";
import { useComposerCompletions } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerCompletions";
import { useComposerAttachments } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerAttachments";
import { useComposerSubmit } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerSubmit";
import { loadComposerInputHistory, rememberComposerInput } from "../../apps/desktop/src/lib/composer-input-history";
import { promptAttachmentsFromDraft } from "../../apps/desktop/src/stores/helpers/store-helpers";
import { ComposerInput } from "../../apps/desktop/src/features/chat/composer/ComposerInput";
import { ComposerAutocomplete } from "../../apps/desktop/src/components/ComposerAutocomplete";
import { SessionLinkChip } from "../../apps/desktop/src/features/chat/transcript/shared";
import {
  createFileReference,
  nextChipToken,
  setEditorCaret,
} from "../../apps/desktop/src/features/chat/composer/editor";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import "../../apps/desktop/src/styles/tokens.css";
import "../../apps/desktop/src/styles/composer.css";
import "../../apps/desktop/src/styles/messages.css";

api.composerCommands = async () => ({ commands: [
  { name: "skill:plugin/review", title: "Review", skillId: "plugin/review", kind: "skill" },
  { name: "compact", title: "Compact", kind: "builtin" },
] });
api.recordClipboardPaste = async () => {};
let catalogReads = 0;
api.fsIndex = async () => ({ entries: [
  { path: "README.md", kind: "file" },
  { path: "fixer", kind: "file" },
  { path: "app", kind: "dir" },
  { path: "app/child.ts", kind: "file" },
], truncated: false });
const resolveFolder = async (path, sessionId, options) => ({
  match: path === "app" && sessionId === "s1" && options?.allowDirectory
    ? {
        root: "workspace",
        relativePath: path,
        absolutePath: "/repo/app",
        matchedBy: "exact-relative",
        target: "directory",
      }
    : null,
});
api.fsResolveRef = resolveFolder;
api.subagentCatalog = async () => {
  catalogReads += 1;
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
function Fixture({ agentsEnabled, sessionId = "s1" }) {
  draft = useComposerDraft({
    variant: "docked", activeSessionId: sessionId, workspacePath: "/repo",
    sessions: [{ id: "s1" }, { id: "s2" }], composerPrefill: null, clearComposerPrefill: noop,
    t: (key) => key, invalidateComposerTransforms: noop, inputBlocked: false,
  });
  const attachments = useComposerAttachments({
    draft, activeSessionId: sessionId, draftKey: draft.draftKey,
    inputBlocked: false, largePasteThreshold: 600, t: i18n.t.bind(i18n),
  });
  const completions = useComposerCompletions({
    value: draft.value, cursor: draft.cursor, composing: draft.composing, enabled: true,
    agentsEnabled,
    referenceSessionId: sessionId, fileReferencesRef: draft.fileReferencesRef,
    applyEditorDraft: draft.applyEditorDraft, handleInput: draft.handleInput,
    invalidateComposerTransforms: noop,
  });
  const submission = useComposerSubmit({
    draft, value: draft.value, draftKey: draft.draftKey, activeSessionId: sessionId,
    modelReady: true, sendBlocked: false, pasting: false, activeFileReferences: draft.activeFileReferences,
    t: key => key, invalidateComposerTransforms: noop, queuedPrompts: [], showToast: noop,
    sendPrompt: async (content, snapshot) => { sent = { content, snapshot }; return true; },
    recordHistory: (snapshot, id) => rememberComposerInput(id, snapshot),
  });
  return <>
    <ComposerInput inputRef={draft.ref} value={draft.value} placeholderText="" placeholderKey="fixture"
      inputBlocked={false} pasting={false} enterToSend={false} runActive={false}
      composerAc={completions.ac} onCopy={attachments.copySelection} onPaste={attachments.pasteClipboardFiles} onAcceptCompletion={completions.acceptCompletion}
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
  await new Promise((resolve) => requestAnimationFrame(resolve));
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
  for (let attempt = 0; attempt < 2; attempt++) {
    skill().querySelector(".composer-chip-remove").click();
    await settle();
    check(!skill() && !prompt().includes("/skill:"), "remove button did not delete the Skill");
    document.execCommand("undo");
    await settle();
    check(skill() && prompt() === "please /skill:plugin/review changes", "undo after remove lost the Skill or its arguments");
  }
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
  setEditorCaret(editor(), draft.value.length);
  document.execCommand("insertText", false, " @READ");
  await until(() => options()[0] === "README.md", "missing existing file");
  editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await settle();
  const expected = "please /skill:plugin/review changes @README.md";
  check(prompt() === expected, "file and Skill did not coexist");
  // Synthetic clipboard data keeps the operating-system clipboard untouched.
  const clipboardEvent = (type, plainText) => {
    const clipboardData = new DataTransfer();
    if (plainText !== undefined) clipboardData.setData("text/plain", plainText);
    const event = new ClipboardEvent(type, { bubbles: true, cancelable: true, clipboardData });
    editor().dispatchEvent(event);
    return { handled: event.defaultPrevented, text: clipboardData.getData("text/plain") };
  };
  const selection = getSelection();
  const first = editor().firstChild;
  selection.setBaseAndExtent(first, 0, first, 3);
  check(!clipboardEvent("copy").handled && !clipboardEvent("cut").handled, "plain selections must keep native clipboard handling");
  selection.selectAllChildren(editor());
  const mixedCopy = clipboardEvent("copy");
  check(mixedCopy.handled && mixedCopy.text === "please /skill:plugin/review changes README.md",
    "mixed selection lost its text or Skill boundaries: " + mixedCopy.text);
  range.selectNode(skill());
  selection.removeAllRanges();
  selection.addRange(range);
  const cut = clipboardEvent("cut");
  await settle();
  check(cut.handled && cut.text === "/skill:plugin/review" && !skill(), "cut must remove and copy the canonical Skill");
  document.execCommand("undo");
  await settle();
  check(skill() && prompt() === expected, "undo after cutting a Skill lost the chip or neighbors");
  const switchSession = async sessionId => {
    useAppStore.setState({ activeSessionId: sessionId });
    flushSync(() => rootNode.render(<Fixture agentsEnabled sessionId={sessionId} />));
    await settle();
  };
  await switchSession("s2");
  check(!draft.value && !editor().querySelector(".composer-chip"), "another session inherited the draft");
  await type("独立草稿");
  await switchSession("s1");
  check(skill() && prompt() === expected && !sent, "switching sessions lost or submitted the draft");
  editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
  await until(() => sent && !draft.value, "submission did not leave the editor");
  check(sent.content === expected, "incorrect send payload");
  check(!promptAttachmentsFromDraft(sent.snapshot.fileReferences).length, "Skill traveled as an attachment");
  const [entry] = loadComposerInputHistory("s1");
  draft.restoreDraftForKey("s1", entry);
  await settle();
  check(skill()?.title === "/skill:plugin/review" && prompt() === sent.content, "history lost the Skill node");

  // Remove both separators in the editable. Direct send and a plain-text
  // clipboard round trip must still resolve the same catalog entry.
  await acceptSlash("前 /review", "/skill:plugin/review");
  document.execCommand("insertText", false, "参数");
  await settle();
  const selectSpace = (index) => {
    const range = document.createRange();
    setEditorCaret(editor(), index);
    range.setStart(selection.anchorNode, selection.anchorOffset);
    setEditorCaret(editor(), index + 1);
    range.setEnd(selection.anchorNode, selection.anchorOffset);
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand("delete");
  };
  if (draft.value[3] === " ") selectSpace(3);
  if (draft.value[1] === " ") selectSpace(1);
  await settle();
  check(skill() && draft.value === "前" + skill().dataset.token + "参数", "expected text touching the Skill: " + draft.value);
  const direct = prompt();
  selection.selectAllChildren(editor());
  const joined = clipboardEvent("cut");
  await settle();
  check(joined.text === direct, "cut changed the command: " + joined.text);
  check(joined.handled && !draft.value, "cut did not clear the selected draft: " + JSON.stringify(draft.value));
  document.execCommand("undo");
  await settle();
  check(skill() && prompt() === direct, "undo did not restore the entire cut draft");
  document.execCommand("redo");
  await settle();
  check(!draft.value, "redo of a full cut left a phantom newline");
  clipboardEvent("paste", joined.text);
  await settle();
  sent = undefined;
  editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
  await until(() => sent, "pasted draft was not submitted");
  check(sent.content === direct && findSkillMentions(sent.content, new Map([["skill:plugin/review", "plugin/review"]])).length === 1,
    "cut/paste changed the submitted Skill: " + sent.content);

  flushSync(() => rootNode.unmount());
  return { passed: true, serialized };
};
`;

test("the composer accepts agent and Skill mentions as atomic chips and sends the canonical prompt", {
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
      loader: { ".woff2": "empty", ".woff": "empty", ".ttf": "empty" },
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
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  // Keep animation frames running even when the test window is hidden.
  const win = new BrowserWindow({ show: false, width: 900, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      offscreen: true } });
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
