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
import {
  findAgentMentions,
  MAX_FILE_LINE_REFERENCES,
  serializeComposerFileReferences,
} from "@pi-desktop/shared";
import { useComposerDraft } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerDraft";
import { useComposerAttachments } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerAttachments";
import { useComposerCompletions } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerCompletions";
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
let submitted = 0;
function Fixture({ agentsEnabled, sessionId = "s1", workspacePath = "/repo" }) {
  draft = useComposerDraft({
    variant: "docked", activeSessionId: sessionId, workspacePath,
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
    referenceSessionId: "s1", fileReferencesRef: draft.fileReferencesRef,
    applyEditorDraft: draft.applyEditorDraft, handleInput: draft.handleInput,
    invalidateComposerTransforms: noop,
  });
  return <>
    <ComposerInput inputRef={draft.ref} value={draft.value} placeholderText="" placeholderKey="fixture"
      inputBlocked={false} pasting={false} enterToSend={false} runActive={false}
      composerAc={completions.ac} onCopy={attachments.copySelection}
      onPaste={attachments.pasteClipboardFiles} onAcceptCompletion={completions.acceptCompletion}
      directoryReferences={draft.activeFileReferences.filter((reference) => reference.kind === "directory")}
      onRemoveDirectory={draft.removeDirectoryReference}
      onSubmit={() => { submitted += 1; }} onInsertNewline={noop} onHistoryNavigate={() => false}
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

  // A local directory is selected as a removable card. Tab and the explicit
  // browse button continue into it while keeping the folder selectable.
  const press = (key) => editor().dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true }),
  );
  const folder = () => document.querySelector('.directory-reference-card[title="/repo/app"]');
  draft.applyEditorDraft("", [], 0);
  await settle();
  await type("read @app");
  await until(() => options().includes("app"), "the local directory was not offered");
  press("Enter");
  await until(folder, "Enter did not attach the local directory");
  check(draft.value === "read ", "directory selection left its trigger in the draft");
  check(
    serializeComposerFileReferences(draft.value, draft.fileReferencesRef.current)
      .includes("<dir>/repo/app</dir>"),
    "the selected directory did not serialize as a folder reference",
  );
  await type("@app");
  document.querySelector('[role="option"][aria-label="app"]').dispatchEvent(
    new MouseEvent("mousedown", { bubbles: true }),
  );
  await until(() => !options().length, "clicking a directory did not close the menu");
  check(document.querySelectorAll(".directory-reference-card").length === 1, "the folder was duplicated");
  folder().querySelector(".directory-reference-remove").click();
  await until(() => !folder(), "the folder card could not be removed");
  for (const browse of [() => press("Tab"), () => document.querySelector(".composer-ac-browse").click()]) {
    await type("@app");
    await until(() => options()[0] === "app", "the folder was not highlighted before browsing");
    browse();
    await until(
      () => draft.value === "@app/" && options()[0] === "app/child.ts",
      "browsing did not offer the folder's children first",
    );
    check(!folder() && options().includes("app"), "the crossed folder disappeared or attached");
    press("Enter");
    await until(
      () => draft.fileReferencesRef.current.some((reference) => reference.path === "app/child.ts"),
      "the browser could not select a child file",
    );
    await type("");
  }
  let finishResolution;
  api.fsResolveRef = (...args) => new Promise((resolve) => {
    finishResolution = () => resolve(resolveFolder(...args));
  });
  await type("@app");
  press("Enter");
  await type("new draft");
  finishResolution();
  await settle();
  check(draft.value === "new draft" && !folder(), "a late folder result overwrote newer edits");
  api.fsResolveRef = async () => ({
    match: {
      ...(await resolveFolder("app", "s1", { allowDirectory: true })).match,
      projectRoot: { primary: false },
      absolutePath: "/other/app",
    },
  });
  await type("@app");
  press("Enter");
  await settle();
  check(draft.value === "@app" && !folder(), "a folder from another project root was attached");
  useAppStore.setState({ toasts: [] });
  api.fsResolveRef = async () => {
    throw new Error("simulated resolution failure");
  };
  await type("");
  await type("@app");
  await until(() => options().includes("app"), "the folder was not offered before retrying");
  press("Enter");
  await until(
    () => useAppStore.getState().toasts.some(
      (toast) => toast.message === "Folder unavailable: app",
    ),
    "a rejected folder resolution did not surface its unavailable message",
  );
  check(
    draft.value === "@app" && !folder(),
    "a rejected folder resolution changed the draft or attached a card",
  );
  api.fsResolveRef = resolveFolder;
  await type("@app/");
  press("ArrowUp");
  await settle();
  press("Enter");
  await until(folder, "the current folder could not be selected from its children list");
  press("Enter");
  check(submitted === 0 && draft.value === "", "attaching a folder sent the draft");

  // Copy and paste a file card inside the same draft; both copies remain
  // independent and removable.
  draft.applyEditorDraft("", [], 0);
  await settle();
  await type("before @READ");
  await until(() => options().includes("README.md"), "README.md was not offered");
  editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await until(() => editor().querySelector(".composer-chip"), "accepting the file did not place a card");
  const fileChip = editor().querySelector(".composer-chip");
  const fileChipStyle = getComputedStyle(fileChip);
  check(fileChip.dataset.kind === "file", "README.md did not use the document node family");
  check(fileChipStyle.userSelect === "all", "a mouse selection cannot include the card");
  check(
    fileChipStyle.height === "21px" && fileChipStyle.marginLeft === "4px",
    "the draft node lost its unified 21px geometry and 4px spacing",
  );
  const fileBadge = fileChip.querySelector(".composer-chip-icon");
  check(fileBadge.dataset.mono === "MD", "the file node lost its extension badge");
  check(
    getComputedStyle(fileBadge, "::before").content.replace(/"/g, "") === "MD",
    "the extension badge is not visibly painted",
  );
  document.execCommand("insertText", false, " after");
  await settle();
  document.execCommand("selectAll");
  const clipboardData = new DataTransfer();
  const transfer = (type) => editor().dispatchEvent(
    new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true }),
  );
  check(transfer("copy") === false, "copying selected cards was not handled");
  const copiedText = clipboardData.getData("text/plain");
  check(
    copiedText.replace(/\u00a0/g, " ") === "before README.md after",
    "copy exposed hidden tokens or a path: " + JSON.stringify(copiedText),
  );
  check(!/[\ue000-\uf8ff]|\/repo\//u.test(copiedText), "copy leaked an internal token or path");
  setEditorCaret(editor(), draft.value.length);
  check(transfer("paste") === false, "pasting the copied cards was not handled");
  await settle();
  const copiedChips = [...editor().querySelectorAll(".composer-chip")];
  check(copiedChips.length === 2, "pasting did not restore two cards");
  check(copiedChips[0].dataset.token !== copiedChips[1].dataset.token, "pasted cards shared one token");
  check(draft.fileReferencesRef.current.length === 2, "pasted cards lost their references");
  let prompt = serializeComposerFileReferences(draft.value, draft.fileReferencesRef.current);
  check(prompt.split("@README.md").length - 1 === 2, "pasted cards did not serialize twice");
  copiedChips[1].querySelector(".composer-chip-remove").click();
  await settle();
  check(editor().querySelectorAll(".composer-chip").length === 1, "one pasted card could not be removed");
  prompt = serializeComposerFileReferences(draft.value, draft.fileReferencesRef.current);
  check(prompt.split("@README.md").length - 1 === 1, "removing one card removed both");

  // The private clipboard payload is scoped to this draft. Another session
  // receives only readable text and never materializes a card.
  document.execCommand("selectAll");
  check(transfer("copy") === false, "copying the remaining card was not handled");
  useAppStore.setState({ activeSessionId: "s2" });
  flushSync(() => rootNode.render(<Fixture agentsEnabled={false} sessionId="s2" />));
  await settle();
  setEditorCaret(editor(), 0);
  transfer("paste");
  await settle();
  check(draft.value.includes("README.md") && !draft.value.includes("@README.md"), "cross-session paste lost readable text");
  check(editor().querySelectorAll(".composer-chip").length === 0, "cross-session paste restored an internal card");
  check(draft.fileReferencesRef.current.length === 0, "cross-session paste leaked a reference");

  useAppStore.setState({
    activeSessionId: "s1",
    toasts: [],
    workspace: { path: "/repo", name: "repo" },
  });
  flushSync(() => rootNode.render(<Fixture agentsEnabled={false} sessionId="s1" workspacePath="/repo" />));
  await settle();
  const savedLines = Array.from(
    { length: MAX_FILE_LINE_REFERENCES },
    (_, index) => createFileReference("src/saved-" + index + ".ts", undefined, "s1", {
      kind: "file",
      token: nextChipToken(),
      lineRange: { start: 1, end: 2 },
    }),
  );
  const savedText = savedLines.map((reference) => reference.token).join("");
  draft.applyEditorDraft(savedText, savedLines, savedText.length);
  await settle();
  document.execCommand("selectAll");
  check(transfer("copy") === false, "copying saved line cards was not handled");
  setEditorCaret(editor(), draft.value.length);
  check(transfer("paste") === false, "overflowing copy-paste was not handled");
  await until(
    () => useAppStore.getState().toasts.some(
      (toast) => toast.message.includes(String(MAX_FILE_LINE_REFERENCES)),
    ),
    "an overflowing line-reference paste did not explain the limit",
  );
  check(
    draft.value === savedText &&
      draft.fileReferencesRef.current.length === MAX_FILE_LINE_REFERENCES &&
      editor().querySelectorAll(".composer-chip").length === MAX_FILE_LINE_REFERENCES,
    "an overflowing line-reference paste changed the draft",
  );

  // The same unsent session survives a project switch with text and absolute
  // local references; a workspace-relative chip follows the existing rule and
  // is removed when its owning workspace changes.
  useAppStore.setState({ activeSessionId: "s1", workspace: { path: "/repo", name: "repo" } });
  flushSync(() => rootNode.render(<Fixture agentsEnabled={false} sessionId="s1" workspacePath="/repo" />));
  await settle();
  const relative = createFileReference("src/relative.ts", "relative.ts", "s1", {
    kind: "file", token: nextChipToken(),
  });
  const local = createFileReference("/outside/local.bin", "local.bin", "s1", {
    kind: "file", token: nextChipToken(), localReference: "local-ref", size: 2048,
  });
  const image = createFileReference("/data/scratch/shot.png", "shot.png", "s1", {
    kind: "image", token: nextChipToken(),
  });
  const folderReference = createFileReference("/outside/folder", undefined, "s1", {
    kind: "directory",
  });
  draft.applyEditorDraft(
    "keep " + relative.token + " " + local.token + " " + image.token,
    [relative, local, image, folderReference],
    0,
  );
  await settle();
  useAppStore.setState({ workspace: { path: "/other", name: "other" } });
  flushSync(() => rootNode.render(<Fixture agentsEnabled={false} sessionId="s1" workspacePath="/other" />));
  await settle();
  check(draft.value.startsWith("keep "), "project switch lost the draft text");
  check(!draft.value.includes(relative.token), "a workspace-relative chip survived its project");
  check(
    draft.fileReferencesRef.current.some((reference) => reference.path === "/outside/local.bin") &&
    draft.fileReferencesRef.current.some((reference) => reference.path === "/data/scratch/shot.png") &&
    draft.fileReferencesRef.current.some((reference) => reference.path === "/outside/folder"),
    "project switch lost an absolute local file, image, or folder card",
  );

  useAppStore.setState({
    activeSessionId: "s1",
    workspace: { path: "/repo", name: "repo" },
    sessions: [{ id: "s1", remoteWorkspace: true }],
  });
  flushSync(() => rootNode.render(<Fixture agentsEnabled={false} workspacePath="/repo" />));
  await type("@app");
  await until(() => options().includes("app"), "the remote folder was not offered for continuation");
  check(
    !document.querySelector(".composer-ac-browse"),
    "a remote folder exposed the local-only attach-and-browse control",
  );
  press("Tab");
  await until(
    () => draft.value === "@app/" && !folder(),
    "remote folder continuation attached a local card or stopped browsing",
  );

  useAppStore.setState({ activeSessionId: undefined, workspace: { path: "/home-a", name: "A" } });
  flushSync(() => rootNode.render(<Fixture agentsEnabled={false} sessionId={null} workspacePath="/home-a" />));
  await type("draft in project A");
  useAppStore.setState({ workspace: { path: "/home-b", name: "B" } });
  flushSync(() => rootNode.render(<Fixture agentsEnabled={false} sessionId={null} workspacePath="/home-b" />));
  await settle();
  check(draft.value === "", "A's unmaterialized home draft appeared in B");
  await type("draft in project B");
  useAppStore.setState({ workspace: { path: "/home-a", name: "A" } });
  flushSync(() => rootNode.render(<Fixture agentsEnabled={false} sessionId={null} workspacePath="/home-a" />));
  await settle();
  check(draft.value === "draft in project A", "returning to A lost its home draft");

  const longTitle = "A long conversation title that must continue across multiple narrow transcript lines";
  useAppStore.setState({ sessions: [{ id: "s2", title: longTitle }] });
  flushSync(() => rootNode.render(
    <div className="message-row user" style={{ width: 140, fontSize: 19, display: "block" }}>
      Before <SessionLinkChip sessionId="s2" /> after
    </div>,
  ));
  const chip = document.querySelector('[data-action="open-session-reference"]');
  const label = chip?.querySelector(".composer-chip-name");
  check(label?.textContent.includes(longTitle) && label.getClientRects().length > 1,
    "a long user-message conversation reference did not wrap");
  check(getComputedStyle(label).fontSize === "19px", "the reference did not inherit the message font");
  flushSync(() => rootNode.unmount());
  return { passed: true, serialized };
};
`;

test("the Composer preserves agent, card clipboard, folder, and project-switch behavior", {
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
  // Hidden Windows windows need offscreen painting to advance animation frames.
  const win = new BrowserWindow({ show: false, width: 900, height: 700,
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
