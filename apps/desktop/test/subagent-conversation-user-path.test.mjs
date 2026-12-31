import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { build } from "esbuild";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const fixture = `
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { IPC } from "@pi-desktop/shared";
import { en } from "@pi-desktop/i18n/locales/en";
import { ConversationSettings } from "./features/settings/pages/ConversationSettings";
import { AssistantTurn } from "./features/chat/transcript/AssistantTurn";
import { MessageRow } from "./features/chat/transcript/MessageRow";
import { TranscriptDisclosureProvider } from "./features/chat/transcript/disclosure";
import { SubagentTranscriptTab } from "./components/workpanel/SubagentTranscriptTab";
import { SlotSessionProvider } from "./plugins/renderer-slots/use-slots";
import { buildTranscriptEntries } from "./lib/assistant-turns";
import { useAppStore } from "./stores/app-store";
import { useLiveSubagentsStore } from "./features/chat/subagents/live-subagents-store";
import { TranscriptSearchContext } from "./lib/transcript-search-context";
import "./styles/globals.css";

const sessionId = "fixture";
const message = (id, role, content, extra = {}) => ({
  id, role, content, createdAt: "2026-11-24T00:00:00.000Z", ...extra,
});
const tool = (id, toolName, content, extra = {}) => message(id, "tool", content, {
  toolName, toolCallId: id, toolStatus: "success", ...extra,
});
const task = (id, delegationId, description, status, modelId, resume) => tool(id, "Task", "", {
  toolArgs: { agent: "explorer", task: description, resume },
  toolResult: { details: { delegationId, status, modelId, thinkingLevel: "medium" } },
});
const first = task("task-first", "delegate-first", "Initial inspection. " + "A long task prompt should wrap to the available panel width. ".repeat(7), "completed", "earlier-model");
const latest = task("task-latest", "delegate-latest", "Follow-up inspection", "running", "latest-model", "delegate-first");
const child = { parentToolCallId: "task-first" };
const messages = [
  message("user", "user", "Inspect the project"),
  tool("main-read", "Read", "main read result"),
  tool("main-run", "Bash", "main output", { toolArgs: { command: "echo main" } }),
  first,
  message("thinking", "assistant", "", { ...child, thinking: "Delegate reasoning" }),
  tool("read", "Read", "delegate search needle", { ...child, toolResult: { content: [{ type: "text", text: "delegate search needle" }] } }),
  tool("run", "Bash", "delegate output", { ...child, toolArgs: { command: "echo delegate" } }),
  message("answer", "assistant", "Delegate final answer. " + "A long reply should reflow instead of leaving space unused. ".repeat(8), child),
  latest,
  task("task-other", "delegate-other", "Other delegate", "running", "other-model"),
  message("main-answer", "assistant", "Main answer."),
];
const entry = buildTranscriptEntries(messages).entries.find((item) => item.kind === "assistant-turn");
// #3225: the main agent answered, an automatic TaskReport reopened the turn,
// and the continuation only added a supplement. The delivered answer must
// stay outside the folded process, while narration followed by tool work folds.
const report = message("subagent-completion-d", "tool", "", {
  turnId: "report", toolName: "TaskReport", toolCallId: "subagent-completion-d", toolStatus: "success",
  toolResult: { details: { automaticSubagentCompletion: true,
    delegations: [{ delegationId: "d", originTurnId: "root", report: "review done" }] } },
});
const continuationMessages = [
  message("c-user", "user", "Review the project", { turnId: "root" }),
  message("c-narration", "assistant", "Inspecting the tree first.", { turnId: "root" }),
  tool("c-read", "Read", "config read", { turnId: "root" }),
  message("formal-answer", "assistant", "Full project analysis report.", { turnId: "root" }),
  report,
  message("c-thinking", "assistant", "", { turnId: "report", thinking: "Summarizing the report" }),
  message("supplement", "assistant", "Brief review summary.", { turnId: "report" }),
];
const continuation = buildTranscriptEntries(continuationMessages).entries.find((item) => item.kind === "assistant-turn");
const sixLines = message("six-lines", "user", Array(6).fill("Line").join("\\n"));
const sevenLines = message("seven-lines", "user", Array(7).fill("Line").join("\\n"));
const requests = [];
const session = { id: sessionId, title: "Fixture", messages: [...messages, sixLines, sevenLines] };
window.piDesktop = { invoke: async (channel, args) => {
  if (channel === IPC.invoke.sessionGet) return { ok: true, data: { session: { ...session, navigationParent: args.messageAround === "read" ? first : undefined } } };
  requests.push({ channel, args });
  return { ok: true, data: { pending: args.delegationIds } };
} };
const settings = { transcriptDisplayMode: "fully-folded", showThinking: true,
  autoCollapseThinking: true };
useAppStore.setState({ activeSessionId: sessionId, retainedSessionIds: [sessionId],
  sessions: [session], settings, messages, runningSessions: { [sessionId]: true } });

function Harness() {
  const settings = useAppStore((state) => state.settings);
  const focus = useAppStore((state) => state.transcriptViews[sessionId]?.focus ?? null);
  const tabs = useAppStore((state) => state.workPanelTabs);
  const active = useAppStore((state) => state.activeWorkPanelTabId);
  const tab = tabs.find((item) => item.id === active);
  return <>
    <section id="settings"><ConversationSettings settings={settings} saveSettings={async (patch) => {
      useAppStore.setState({ settings: { ...useAppStore.getState().settings, ...patch } });
    }} /></section>
    <section id="main"><SlotSessionProvider sessionId={sessionId}>
      <TranscriptDisclosureProvider sessionId={sessionId}>
        <TranscriptSearchContext.Provider value={focus}>
        <MessageRow message={sixLines} isRunning={false} />
        <MessageRow message={sevenLines} isRunning={false} />
        <AssistantTurn entry={entry} isActive={false} delegationsLive />
        <AssistantTurn entry={continuation} isActive={false} />
        </TranscriptSearchContext.Provider>
      </TranscriptDisclosureProvider>
    </SlotSessionProvider></section>
    <aside id="panel" style={{ position: "fixed", top: 0, left: 0, width: 340, height: 540, display: "flex" }}>
      {tab?.kind === "subagent" ? <SubagentTranscriptTab delegationId={tab.resource} /> : null}
    </aside>
  </>;
}

window.probe = async () => {
  const i18n = createInstance();
  await i18n.init({ lng: "en", interpolation: { escapeValue: false }, resources: { en: { translation: en } } });
  flushSync(() => createRoot(document.getElementById("root")).render(
    <I18nextProvider i18n={i18n}><Harness /></I18nextProvider>,
  ));
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const q = (selector) => document.querySelector(selector);
  const click = (item) => { check(item, "Missing click target"); flushSync(() => item.click()); };
  const radio = (label) => [...document.querySelectorAll('[role="radio"]')].find((item) => item.textContent.trim() === label);
  const toggle = (label) => q('[role="switch"][aria-label="' + label + '"]');
  const process = () => q("#panel .turn-process > button");
  const group = () => q("#panel .process-activity-group.grouped > button");
  const reasoning = () => q("#panel .thinking > button");
  const open = (item) => item?.getAttribute("aria-expanded") === "true";
  const unfold = (item) => { if (!open(item)) click(item); };
  const visible = (selector) => Boolean(q(selector) && !q(selector).closest("[hidden]"));
  const until = async (condition, message) => {
    const deadline = performance.now() + 5000;
    while (!condition()) {
      check(performance.now() < deadline, message);
      await new Promise(requestAnimationFrame);
    }
  };
  const six = q('[data-message-id="six-lines"]');
  const seven = q('[data-message-id="seven-lines"]');
  check(!six.querySelector(".user-text-toggle"), "six rendered lines should not fold");
  const longToggle = seven.querySelector(".user-text-toggle");
  const preview = seven.querySelector(".user-text-preview");
  const height = (element) => element.getBoundingClientRect().height;
  check(longToggle && !open(longToggle) && longToggle.querySelector("svg"), "seven lines should default to a folded text button with an icon");
  const collapsedHeight = height(preview);
   check(Math.abs(collapsedHeight - height(seven.querySelector(".message-user-text")) * 6 / 7) < 1 &&
     getComputedStyle(preview).maskImage !== "none", "folded preview should show six lines with a fade");
  click(longToggle);
  check(open(longToggle) && height(preview) > collapsedHeight && getComputedStyle(preview).maskImage === "none", "expand should reveal the full message without a fade");
  click(longToggle);
  check(!open(longToggle) && Math.abs(height(preview) - collapsedHeight) < 1, "collapse should restore the six-line preview");
  const continuationHeader = [...document.querySelectorAll("#main .turn-process")].at(-1)?.querySelector("button");
  check(continuationHeader && !open(continuationHeader), "settled continuation process must default to closed");
  check(!visible('#main [data-message-id="c-narration"]'), "narration followed by tool work must fold into the process");
  check(visible('#main [data-message-id="formal-answer"]'), "a reply only an automatic completion followed must stay outside the folded process (#3225)");
  check(visible('#main [data-message-id="supplement"]'), "the continuation supplement must stay visible");
  unfold(q("#main .turn-process > button"));
  const node = (id) => q('#main [data-message-id="' + id + '"] .subagent-topology-node-header');
  const update = (status, issue) => flushSync(() => useLiveSubagentsStore.getState().setSessionSubagents(sessionId, [{
    sessionId, delegationId: "delegate-other", agentName: "explorer", status, issue,
    ...(issue === "delivery_rejected" ? { deliveryErrorCode: "FORBIDDEN" } : {}),
    ...(status === "completed" ? { report: "Recovered result", reportKind: "final" } : {}),
  }]));
  update("running", "outcome_unconfirmed");
  check(node("task-other").textContent.includes("could not be confirmed") && !node("task-other").querySelector(".tool-spinner"),
    "the default topology still shows a running delegate after runtime loss");
  update("completed", "delivery_unconfirmed");
  check(node("task-other").textContent.includes("saved") && node("task-other").textContent.includes("Completed"),
    "missing delivery notice on the default topology");
  update("completed", "delivery_rejected");
  check(node("task-other").textContent.includes("FORBIDDEN"), "topology lost the delivery refusal code");
  flushSync(() => useLiveSubagentsStore.getState().setSessionSubagents(sessionId, []));
  click(node("task-first"));
  check(q("#panel").textContent.includes("Initial inspection") && q("#panel").textContent.includes("Follow-up inspection"), "resume chain did not open as two prompts");
  check(!open(process()) && visible('#panel [data-message-id="answer"]'), "settled process must be closed while the answer stays visible");
  const panel = q("#panel");
  const list = q("#panel .subagent-transcript-list");
  const prompt = q("#panel .message-row.user .message-bubble");
  const shortPrompt = [...list.querySelectorAll(".message-row.user .message-bubble")].at(-1);
  const answer = q('#panel [data-message-id="answer"]');
  const width = (element) => element.getBoundingClientRect().width;
  const narrow = { prompt: width(prompt), answer: width(answer), height: answer.getBoundingClientRect().height };
  panel.style.width = "980px";
  check(width(answer) >= width(list) - 1, "expanded panel reply did not fill its available width");
  check(width(prompt) >= width(list) * 0.8, "expanded panel prompt was capped at a fixed width");
  prompt.scrollIntoView({ block: "start" });
  await until(() => !prompt.querySelector(".user-text-toggle"), "prompt that fits at full width should stop folding");
  check(width(shortPrompt) < width(prompt) && answer.getBoundingClientRect().height < narrow.height,
    "short prompts should remain compact and long replies should reflow");
  panel.style.width = "244px";
  prompt.scrollIntoView({ block: "start" });
  await until(() => Boolean(prompt.querySelector(".user-text-toggle")), "narrowing should make a long wrapped prompt fold again");
  check(width(answer) < narrow.answer && width(prompt) < narrow.prompt && list.scrollWidth <= list.clientWidth + 1,
    "messages should reflow without horizontal overflow at the minimum width");
  panel.style.width = "340px";
  check(Math.abs(width(answer) - narrow.answer) < 1 && Math.abs(width(prompt) - narrow.prompt) < 1,
    "messages did not shrink back with the panel");
  check(list.scrollWidth <= list.clientWidth + 1, "narrow messages overflowed their transcript column");
  unfold(process());
  check(!open(group()), "settled group must default to folded");
  check(!toggle("Fold finished groups") && !toggle("Smooth streaming"), "obsolete switches remain");
  unfold(group());
  click(toggle("Fold finished thinking"));
  check(open(reasoning()), "disabling automatic thinking folding did not open settled reasoning");
  click(toggle("Fold finished thinking"));
  check(open(group()), "thinking choices must not close a manually opened group");
  check(!open(reasoning()), "settled reasoning must default to folded");
  unfold(reasoning());
  click(process());
  check(!visible("#panel .thinking-prose"), "folded process did not hide nested details");
  unfold(process());
  check(open(group()) && visible("#panel .thinking-prose"), "reopening process did not restore nested choices");
  click(node("task-other"));
  check(!q('#panel [data-message-id="answer"]'), "parallel delegate inherited another delegate’s answer");
  click(node("task-first"));
  check(open(process()) && open(group()), "returning to the tab lost its manual choices");

  check(!radio("Flat"), "obsolete display mode remains");
  click(radio("Commands first"));
  check(q("#main .turn-run-row") && q("#panel .turn-run-row"), "Commands first did not lift commands in both transcripts");
  click(radio("Fully folded"));
  check(!q("#main .turn-run-row") && !q("#panel .turn-run-row") && group(), "Fully folded did not group commands in both transcripts");
  click(toggle("Show thinking"));
  check(!reasoning(), "Show thinking did not hide completed reasoning");
  click(toggle("Show thinking"));
  check(reasoning(), "re-enabling thinking did not restore the row");
  if (open(group())) click(group());
  if (open(process())) click(process());
  await useAppStore.getState().navigateTranscript({ sessionId, messageId: "read", query: "search needle" });
  await until(() => open(process()), "search did not open the process");
  check(open(group()), "search did not open the activity group");
  const readButton = q('#panel [data-message-id="read"] .tool-row-header');
  check(open(readButton) && !readButton.disabled, "search did not open the tool result");
  check(q("#panel .transcript-search-target"), "search did not claim the delegate hit");

  const footer = q("#panel footer");
  check(footer.querySelector(".composer-shell") && footer.textContent.includes("input is unavailable"), "read-only composer shell or hint missing");
  check(footer.textContent.includes("latest-model") && footer.textContent.includes("medium") && !footer.textContent.includes("earlier-model"), "metadata was not read from the latest Task");
  check(!footer.querySelector("textarea,input,[contenteditable],[aria-haspopup],.send-btn") && footer.querySelectorAll("button").length === 1,
    "footer exposed an editor, picker, or extra action");
  click(footer.querySelector(".stop-btn"));
  check(JSON.stringify(requests) === JSON.stringify([{ channel: IPC.invoke.agentStopSubagents,
    args: { sessionId, delegationIds: ["delegate-latest"] } }]), "stop was not scoped to the latest delegate");
  await useAppStore.getState().navigateTranscript({ sessionId, messageId: "seven-lines", query: "Line" });
  await until(() => open(longToggle), "search should reveal a folded user message");

  // Single rows: every delegation is one card in the transcript, the delegate's
  // own rows open in the Work panel, and nothing is pinned above the composer.
  const strategy = () => q('[aria-haspopup="listbox"][aria-label="Compression strategy"]');
  check(strategy().textContent.includes("pi-desktop compression"), "existing profiles should use pi-desktop");
  useAppStore.setState({ settings: { ...useAppStore.getState().settings, contextStrategy: "plugin:missing/notes" } });
  await until(() => strategy().textContent.includes("Unavailable: plugin:missing/notes"), "missing strategy is not identified");
  click(strategy());
  check([...document.querySelectorAll('[role="option"]')].find((option) => option.textContent.includes("plugin:missing/notes"))?.disabled,
    "the missing strategy itself must not be selectable");
  click([...document.querySelectorAll('[role="option"]')].find((option) => option.textContent.includes("Codex-style")));
  await until(() => strategy().textContent.includes("Codex-style"), "Codex-style compression did not become active");
  check(useAppStore.getState().settings.contextStrategy === "codex", "compression must be saved globally");
  const styleSelect = q('[aria-haspopup="listbox"][aria-label="Subagent style"]');
  click(styleSelect);
  const styleOptions = [...document.querySelectorAll('[role="option"]')];
  check(styleOptions.map((item) => item.textContent.trim()).join("|") === "Topology|Single rows", "subagent styles are Topology and Single rows");
  click(styleOptions.find((item) => item.textContent.trim() === "Single rows"));
  check(useAppStore.getState().settings.subagentStyle === "rows", "the style choice was not saved");
  unfold(q("#main .turn-process > button"));
  const card = (id) => q('#main .subagent-row-card[data-message-id="' + id + '"]');
  await until(() => card("task-other"), "single rows did not replace the topology");
  check(!q("#main .subagent-topology") && !q(".subagent-bar") && document.querySelectorAll("#main .subagent-row-card").length === 3,
    "each of the three delegations should be exactly one card");
  check(visible('#main .subagent-row-card[data-message-id="task-latest"]'), "a group with running delegates must stay open");
  const firstText = card("task-first").textContent;
  check(card("task-first").dataset.status === "completed" && firstText.includes("explorer") && firstText.includes("earlier-model medium")
    && firstText.includes("Initial inspection.") && card("task-first").querySelector(".subagent-avatar-badge"),
    "a card shows the avatar, status, model and description");
  const ring = getComputedStyle(card("task-latest").querySelector(".subagent-avatar"), "::before");
  check(card("task-latest").dataset.status === "running" && ring.animationName === "subagent-avatar-spin", "a running delegate turns its avatar ring");
  check(card("task-other").querySelector(".subagent-stop-button") && !card("task-first").querySelector(".subagent-stop-button"),
    "only running cards offer Stop");
  click(card("task-other").querySelector(".subagent-row-card-main"));
  check(useAppStore.getState().activeWorkPanelTabId === "subagent:delegate-other" && card("task-other").classList.contains("open")
    && card("task-other").querySelector(".subagent-row-card-main").getAttribute("aria-expanded") === "true",
    "a card opens its delegate in the side panel");
  check(!q("#main .subagent-row-card .tool-row-body") && !q("#main .subagent-row-card .subagent-run"), "a card never expands inline");

  update("running", "outcome_unconfirmed");
  check(card("task-other").textContent.includes("could not be confirmed") && !card("task-other").querySelector(".subagent-stop-button"),
    "a stale running snapshot must not look live after runtime loss");
  check(card("task-latest").dataset.status === "running", "lost sibling must not stop a different run");
  update("completed", "delivery_unconfirmed");
  check(card("task-other").textContent.includes("saved") && card("task-other").dataset.status === "completed",
    "delivery uncertainty should not change the runtime outcome");
  check(panel.textContent.includes("Recovered result") && !panel.querySelector(".stop-btn"), "missing recovered report");
  update("completed", "delivery_rejected");
  check(card("task-other").textContent.includes("FORBIDDEN") && panel.textContent.includes("FORBIDDEN"),
    "card and panel must agree on the delivery refusal");
  update("completed");
  check(!card("task-other").textContent.includes("saved"), "settlement did not clear the delivery warning");
  check(!card("task-other").textContent.includes("FORBIDDEN") && !panel.textContent.includes("FORBIDDEN"),
    "stale refusal code after recovery");
};
`;

const entry = `
const { app, BrowserWindow } = require("electron");
const { join } = require("node:path");
app.setPath("userData", join(__dirname, "profile"));
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  window.webContents.on("console-message", (event) => console.error(event.message));
  await window.loadFile(join(__dirname, "index.html"));
  await window.webContents.executeJavaScript("window.probe()");
  console.log("PASS subagent conversation");
  app.exit(0);
}).catch((error) => { console.error(error); app.exit(1); });
`;

test("open a delegation and use the shared conversation display with a read-only composer", {
  skip: process.platform === "linux" && !process.env.DISPLAY,
}, async () => {
  const root = repositoryRoot();
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "pi-subagent-conversation-"));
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
      <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:">
      <link rel="stylesheet" href="fixture.css">
      <div id="root"></div><script type="module" src="fixture.js"></script>`);
    await writeFile(join(temp, "main.cjs"), entry);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const { stdout } = await promisify(execFile)(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], { env, timeout: 30000 });
    assert.match(stdout, /PASS subagent conversation/);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
