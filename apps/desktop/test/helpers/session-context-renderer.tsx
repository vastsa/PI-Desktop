import { Profiler, useEffect, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "../../../../packages/i18n/src/locales/en";
import { IPC, type ContextCardGroup, type SessionTodoSnapshot, type UiMessage } from "@pi-desktop/shared";
import { Composer } from "../../src/components/Composer";
import { ConversationTopbar } from "../../src/components/ConversationTopbar";
import { ConversationWidthHandles } from "../../src/components/ConversationWidthHandles";
import { SessionPane } from "../../src/components/SessionPane";
import { ReviewTab } from "../../src/components/workpanel/ReviewTab";
import { SubagentTranscriptTab } from "../../src/components/workpanel/SubagentTranscriptTab";
import { currentReviewFocusRequest } from "../../src/lib/review-focus-request";
import { useAppStore } from "../../src/stores/app-store";
import { setContextWorkPanelMaximized } from "../../src/features/chat/context/context-pane";
import { setEditorCaret } from "../../src/features/chat/composer/editor";
import { applySessionGoal } from "../../src/features/goals/goals-store";
import { applyModeRun } from "../../src/features/modes/modes-store";

const demo = "demo-session", empty = "empty-session";
const when = "2026-10-12T10:12:00Z";
const started = Date.parse(when);
const talk: UiMessage[] = [
  { id: "prompt", role: "user", content: "Can you review the search index changes?", createdAt: when },
  { id: "reply", role: "assistant", content: "The search index now keeps the original file paths. I checked how the reader handles moved files and added a regression test for the new behavior.", createdAt: when },
];
const task: UiMessage = { id: "task-1", role: "tool", toolCallId: "call-1", toolName: "Task", toolStatus: "success", toolArgs: { agent: "reviewer", task: "Check index ordering" }, toolResult: { details: { agent: "reviewer", delegationId: "worker-1", status: "completed", modelId: "fixture/review", thinkingLevel: "high", startedAt: started, completedAt: started + 84_000 } }, createdAt: when, content: "" };
const failedTask: UiMessage = { id: "task-2", role: "tool", toolCallId: "call-2", toolName: "Task", toolStatus: "error", toolArgs: { agent: "test-runner", task: "Run the search index tests" }, toolResult: { details: { agent: "test-runner", delegationId: "worker-2", status: "failed", modelId: "fixture/tests", startedAt: started, completedAt: started + 5_000 } }, createdAt: when, content: "" };
const delegateReply: UiMessage = { id: "delegate-reply", parentToolCallId: "call-1", agentName: "reviewer", role: "assistant", content: "Checked the ordering regression.", createdAt: when,
  usage: { inputTokens: 12_000, outputTokens: 420, totalTokens: 0 } };
const demoMessages = [talk[0], task, failedTask, delegateReply, talk[1]];
/** Further running delegates, so the list must scroll in place. */
function runningTasks(count: number, now: number): UiMessage[] {
  return Array.from({ length: count }, (_, n) => ({ id: `extra-${n}`, role: "tool", toolCallId: `extra-call-${n}`, toolName: "Task", toolStatus: "success",
    toolArgs: { agent: `worker-${n}`, task: `Extra task ${n}` }, createdAt: when, content: "",
    toolResult: { details: { agent: `worker-${n}`, delegationId: `extra-${n}`, status: "running", modelId: "fixture/live-with-a-very-long-model-identifier", thinkingLevel: "medium", startedAt: now - 65_000 } } }));
}
const git = { branch: "feature/search-index", head: "92c874a0".repeat(5) };
const hunks = [{ header: "@@ -1 +1 @@", lines: [{ type: "add", text: "preserveOriginalPath()" }] }];
function recorded(id: string, path: string) {
  return { root: "/demo/worktree", message: { id, role: "tool", toolName: "Edit", toolStatus: "success", createdAt: when, content: "", toolResult: { details: { root: "workspace", review: { version: 1, snapshotId: id, messageId: id, path, operation: "edit", state: "active", status: "modified", additions: 2, deletions: 1, hunks, reversible: false } } } } };
}
const latest = [recorded("snap-1", "src/index.ts"), recorded("snap-2", "src/index.ts"), recorded("snap-3", "test/index.test.ts")];
const earlier = [recorded("snap-4", "docs/search.md"), recorded("snap-5", "src/index.ts")];
const checks: ContextCardGroup = { pluginId: "demo.checks", id: "checks", generation: "", title: "Checks", previewCount: 1, onAction: "openChecks", items: [
  { id: "unit", title: "Index tests", detail: "Search indexing suite", status: "completed", onSelect: "openCheck" },
  { id: "lint", title: "Style checks", status: "completed" },
  { id: "long", title: "long-unbroken-plugin-title".repeat(9), status: "idle" },
] };
/** A group without a declared action keeps the host's data-only overview. */
const notes: ContextCardGroup = { pluginId: "demo.notes", id: "notes", generation: "", title: "Notes", items: [
  { id: "plan", title: "Search plan", detail: "Keep original paths." },
  { id: "risk", title: "Moved files", detail: "Readers follow renames." },
] };
const collaborators: ContextCardGroup = { pluginId: "pi.session-orchestrator", id: "collaborators", generation: "", title: "Collaboration sessions", previewCount: 3,
  items: Array.from({ length: 23 }, (_, index) => ({ id: `collaborator-${index}`, title: `Collaboration worker ${index + 1}`, detail: "Worker session",
    status: index === 20 ? "running" : "completed", onSelect: "openSession" })) };
const inlineBase = { pluginId: "demo.presets", generation: "", layout: "inlineList", previewCount: 1 } as const;
const inlineCompact: ContextCardGroup = { ...inlineBase, id: "compact", title: "Compact records",
  items: Array.from({ length: 8 }, (_, i) => ({ id: `record-${i}`, title: `Record ${i}` })) };
const externalRoster: ContextCardGroup = { ...inlineBase, id: collaborators.id, title: "External roster", rowStyle: "collaboration",
  maxVisibleRows: 3, onAction: "openRoster", items: [
    { id: "collaborator-2", title: "External idle", status: "idle" },
    { id: "collaborator-20", title: "External running first", status: "running" },
    { id: "collaborator-7", title: "External completed", status: "completed" },
    { id: "external-running", title: "External running second", status: "running" },
    { id: "passive", title: "<em>Literal text</em>" },
    { id: "external:record-6", title: "External last row", onSelect: "openRecord" },
  ] };
const inlineFiles: ContextCardGroup = { ...inlineBase, id: "files", title: "Contributed files", rowStyle: "fileChange", items: [
  { id: "file", title: "src/reader.ts", additions: 0, deletions: 2 },
  { id: "partial", title: "src/writer.ts", additions: 5 },
] };
const inlineActivity: ContextCardGroup = { ...inlineBase, id: "activity", title: "Contributed activity", rowStyle: "activity",
  items: [{ id: "queued", title: "Queued a review", detail: "Search project", status: "running" }] };
const inlineChecklist: ContextCardGroup = { ...inlineBase, id: "checklist", title: "Contributed checklist", rowStyle: "checklist", items: [
  { id: "checked", title: "Check links", status: "completed" }, { id: "unchecked", title: "Check types", status: "idle" },
] };
const inlineValues: ContextCardGroup = { ...inlineBase, id: "values", title: "Contributed values", rowStyle: "keyValue",
  items: [{ id: "mode", title: "Index mode", value: "read-only" }] };
let showCollaborators = false;
const longList = Array.from({ length: 55 }, (_, n) => ({ id: `passive-${n}`, title: `Check ${n + 1}` }));
let fullList = false, manyFiles = false, failGit = false, failPlugin = false, failReview = false;
let generation = "";
let contextListener: ((payload: unknown) => void) | undefined;
let freshFile = false;
let newNote = false;
const ok = (data: unknown) => ({ ok: true, data });
const failure = () => ({ ok: false, error: { code: "FIXTURE_ERROR", message: "Demo source unavailable" } });
type Payload = { sessionId?: string; turnId?: string; snapshotId?: string; before?: number; offset?: number };
const calls: { channel: string; input: Payload }[] = [];
const actions: unknown[] = [];
const contextChannels = new Set<string>([IPC.invoke.sessionGitContext, IPC.invoke.sessionContextFiles, IPC.invoke.pluginContextCardsRead]);
const reads = () => calls.filter(call => contextChannels.has(call.channel));

// Explicitly release an old IPC reply after a newer render/request has won.
const holds = new Map<string, Promise<unknown>>();
function holdNext(channel: string) {
  let release!: (reply: unknown) => void;
  holds.set(channel, new Promise(resolve => { release = resolve; }));
  return release;
}
Object.defineProperty(window, "piDesktop", { value: { on: (channel: string, callback: (payload: unknown) => void) => {
  if (channel !== IPC.event.pluginContextCardsChanged) return () => {};
  contextListener = callback;
  return () => { if (contextListener === callback) contextListener = undefined; };
}, invoke: async (channel: string, arg?: Payload | string) => {
  const input = typeof arg === "string" ? { sessionId: arg } : arg ?? {};
  const { sessionId: id } = input;
  calls.push({ channel, input });
  if (channel === IPC.invoke.pluginContextCardAction) actions.push(arg);
  const held = holds.get(channel);
  if (held) { holds.delete(channel); return held; }
  switch (channel) {
    case IPC.invoke.sessionGitContext: return failGit ? failure() : ok(id === demo ? git : null);
    case IPC.invoke.pluginContextCardsRead:
      generation = crypto.randomUUID();
      return failPlugin ? failure() : ok(id === demo ? [
        { ...checks, generation, items: fullList ? [...checks.items, ...longList] : checks.items },
        ...(showCollaborators ? [inlineCompact, collaborators, externalRoster, inlineFiles, inlineActivity, inlineChecklist, inlineValues]
          .map(group => ({ ...group, generation })) : []),
        { ...notes, generation, items: newNote ? [...notes.items, { id: "next-note", title: "New note" }] : notes.items },
      ] : []);
    case IPC.invoke.pluginContextCardAction: return ok(undefined);
    case IPC.invoke.sessionContextFiles: {
      if (failReview) return failure();
      if (id === empty && freshFile) return ok({ total: 1, files: [{ id: "fresh.ts", path: "fresh.ts", snapshotIds: ["fresh"], additions: 1, deletions: 0 }] });
      if (id !== demo) return ok({ total: 0, files: [] });
      const anchors = [["src/index.ts", "snap-1", "snap-2"], ["test/index.test.ts", "snap-3"], ["docs/search.md", "snap-4"]];
      if (manyFiles) for (let n = anchors.length; n < 64; n++) anchors.push([`src/file-${n}.ts`, `snap-file-${n}`]);
      return ok({ total: manyFiles ? 87 : anchors.length, files: anchors.map(([path, ...snapshotIds]) => ({ id: path, path, root: "/demo/worktree", snapshotIds, additions: 2 * snapshotIds.length, deletions: snapshotIds.length })) });
    }
    case IPC.invoke.workspaceReviewTurns:
      if (id !== demo || failReview) return failure();
      return input.before === undefined ? ok({ turns: [{ id: "new", title: "Update the index", changeCount: 3, createdAt: when }], nextBefore: 10 })
        : ok({ turns: [{ id: "old", title: "Document search", changeCount: 2, createdAt: when }] });
    case IPC.invoke.workspaceReviewChanges: {
      if (id !== demo || failReview) return failure();
      const old = input.turnId === "old" || input.snapshotId === "snap-4", rows = old ? earlier : latest;
      return ok(input.offset ? { turnId: old ? "old" : "new", changes: rows.slice(1) } : { turnId: old ? "old" : "new", changes: rows.slice(0, 1), nextOffset: 1 });
    }
    case IPC.invoke.workspaceReviewContext: return ok({ hunks });
    case IPC.invoke.backgroundTasksList: return ok({ tasks: [] });
    case IPC.invoke.todosGet: return ok({ sessionId: id, revision: 0, updatedAt: 0, todos: [] });
    case IPC.invoke.agentPrompt: return ok({ accepted: true, turnId: "fixture-turn" });
    default: return failure();
  }
} } });

function select(id: string) {
  const ids = [id, id === demo ? empty : demo];
  flushSync(() => useAppStore.setState({ page: "chat", activeSessionId: id, selectingSessionId: undefined, retainedSessionIds: ids,
    sessions: ids.map(value => ({ id: value, title: "Search index", createdAt: when, updatedAt: when, mode: "agent", messageCount: 4, thinkingLevel: "off", permissionMode: "inherit",
      projectPath: value === "remote-project-session" ? "remote-project:server/project" : "/demo/project", ...(value === "native" ? { source: "pi-native" as const } : {}) })),
    workspace: { name: "Demo project", path: "/demo/project" }, messages: id === demo ? demoMessages : talk, isRunning: false,
    workPanelOpen: false, workPanelTabs: [], activeWorkPanelTabId: null, workPanelFileRequest: null,
  }));
}
/** Commits of the header and the context card it portals (profiling build). */
let headerCommits = 0;
/** Drives the maximize preview the way AppShell does: the main pane is absent
 * while the panel takes its width, and closing the panel restores it. */
let setHarnessMaximized: ((value: boolean) => void) | null = null;
function Harness() {
  const ids = useAppStore(s => s.retainedSessionIds);
  const chat = useAppStore(s => s.page === "chat");
  const open = useAppStore(s => s.workPanelOpen);
  const tab = useAppStore(s => s.workPanelTabs.find(item => item.id === s.activeWorkPanelTabId));
  const [maximized, setMaximized] = useState(false);
  setHarnessMaximized = setMaximized;
  useLayoutEffect(() => { setContextWorkPanelMaximized(maximized); }, [maximized]);
  useEffect(() => { if ((!open || !chat) && maximized) setMaximized(false); }, [open, chat, maximized]);
  return chat ? <div className="demo-workspace">
    {!maximized && <main className="main-pane">
      <Profiler id="header" onRender={() => { headerCommits++; }}>
        <ConversationTopbar sidebarCollapsed={false} onToggleSidebar={() => {}} onNewTask={() => {}} onOpenSearch={() => {}} />
      </Profiler>
      <div className="chat-surface"><ConversationWidthHandles /><div className="session-panes">{ids.map((id, n) => <SessionPane key={id} sessionId={id} visible={n === 0} />)}</div><Composer variant="docked" /></div>
    </main>}
    {open && <aside className="demo-dock">
      <button id="maximize-dock" onClick={() => setMaximized(value => !value)}>{maximized ? "Restore panel" : "Maximize panel"}</button>
      <button id="close-dock" onClick={() => useAppStore.getState().collapseWorkPanel()}>Close panel</button>
      {tab?.kind === "review" ? <ReviewTab /> : tab?.kind === "subagent" && tab.resource ? <SubagentTranscriptTab delegationId={tab.resource} /> : null}
    </aside>}
  </div> : null;
}
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const first = (selector: string) => document.querySelector<HTMLElement>(selector);
const trigger = () => first('[role="toolbar"] .session-context-toggle');
const surface = () => first('.session-context-surface[role="dialog"]:not([hidden])');
const retainedSurface = () => first('.session-context-surface[role="dialog"]');
const cardOpen = () => trigger()?.getAttribute("aria-expanded") === "true";
const dialog = () => first('.session-context-dialog[aria-modal="true"]');
const tick = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
async function until(predicate: () => unknown, message: string) {
  if (predicate()) return;
  await new Promise<void>((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (predicate()) { clearTimeout(timer); observer.disconnect(); resolve(); }
    });
    const timer = setTimeout(() => { observer.disconnect(); reject(Error(message)); }, 6000);
    observer.observe(document.documentElement, { childList: true, attributes: true, characterData: true, subtree: true });
  });
}
function check(value: unknown, message: string): asserts value { if (!value) throw Error(message); }
function group(title: string) { return all(".session-context-group").find(el => el.querySelector("h3")?.textContent === title); }
function button(parent: Element | undefined | null, text: string) { return [...(parent?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(el => (el.textContent || el.getAttribute("aria-label"))?.includes(text)); }
function press(el: HTMLElement | undefined | null) { check(el?.isConnected, "Missing control"); el.focus(); flushSync(() => el.click()); }
function escape() { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); }
function refreshPlugins() { flushSync(() => useAppStore.setState(s => ({ plugins: [...s.plugins] }))); }
async function open() {
  check(!dialog(), "No modal blocks the card");
  await until(trigger, "An entry exists once content is available");
  if (trigger()?.getAttribute("aria-expanded") !== "true") press(trigger());
  await until(() => surface() && changes() && delegates() && plugin() && notesGroup(), "Demo session sources settled");
}
async function closeModal() { escape(); await until(() => !dialog() && surface()?.contains(document.activeElement), "Modal dismisses back to its card control"); }
const copy = en.chat.contextCard;
const changes = () => group(copy.changes), delegates = () => group("Subagents"), plugin = () => group(checks.title), notesGroup = () => group(notes.title);
const branch = () => surface()?.querySelector<HTMLElement>(".session-context-branch");
const delegateList = () => delegates()?.querySelector<HTMLElement>(".session-context-delegate-list");
const delegateRows = () => [...(delegateList()?.querySelectorAll<HTMLButtonElement>(".session-context-delegate") ?? [])];
const dockClose = () => press(first("#close-dock"));

// Compare real layout boxes, including line wrapping and both live resize limits.
function geometry() {
  const elements = [first('[data-visible="true"] .thread-content'), first('[data-visible="true"] [data-message-id="reply"] .prose-chat p'), first(".composer-stack"), ...all(".chat-width-handle")];
  check(elements.length === 5, "Two resize handles");
  return JSON.stringify(elements.map(el => {
    check(el && el.offsetWidth > 0, "Transcript, wrapped prose, composer and handles are laid out");
    const { left, width, height } = el.getBoundingClientRect();
    // The transcript virtualizes rows; only the sampled paragraph's height describes wrapping.
    return [left, width, el.matches("p") ? height : null, el.getAttribute("aria-valuemax"), el.getAttribute("aria-valuenow")];
  }));
}
let closedGeometry = "";
async function begin() {
  await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
  select(empty);
  const releaseEmpty = holdNext(IPC.invoke.sessionContextFiles);
  flushSync(() => createRoot(document.getElementById("root")!).render(<Harness />));
  await until(() => !holds.has(IPC.invoke.sessionContextFiles), "Initial selected-session read started");
  const outside = first('.ct-actions button[aria-label="Search"]')!;
  outside.focus();
  check(!surface() && !trigger(), "No partial or empty context");
  check(!calls.some(call => call.channel === IPC.invoke.sessionGitContext), "Closed session skips git checkout probe");
  releaseEmpty(ok({ total: 0, files: [] })); await tick(); await tick();
  check(document.activeElement === outside && !surface() && !trigger(), "Empty local session has no entry or popup");
  select(demo);
  await until(trigger, "Historical items make the manual entry available");
  check(!cardOpen() && !surface(), "Historical items do not pop open");
  closedGeometry = geometry(); trigger()!.focus();
}
async function checkOpened(wide: boolean) {
  await until(() => surface() && !surface()!.hidden && all(".session-context-group").length === 4 && branch()?.textContent === git.branch, "Recorded changes, Task delegates, branch and both contributed groups");
  check(trigger()?.getAttribute("aria-expanded") === "true" && !surface()!.hidden && changes() && delegates() && plugin() && notesGroup() && branch()?.textContent === git.branch, "Branch and group snapshot are visible when the nav state is open");
  const card = surface()!, pane = first('[data-visible="true"]')!, band = pane.querySelector(".thread-content")!.getBoundingClientRect();
  const box = card.getBoundingClientRect(), bounds = pane.getBoundingClientRect();
  check(card.parentElement === pane && box.top >= bounds.top && box.right <= bounds.right && box.right > bounds.right - 30, "Card belongs to the visible pane's upper right");
  check(box.top >= first(".conversation-topbar")!.getBoundingClientRect().bottom + 10 && box.width >= 279 && box.width <= 411, "Card clears the toolbar and uses the responsive reading size");
  check(wide || box.left < band.right, "Narrow layout overlays instead of resizing the transcript");
  const openedGeometry = geometry();
  check(openedGeometry === closedGeometry, `Band, prose, composer or resize handles moved: ${closedGeometry} → ${openedGeometry}`);
  check(document.activeElement === card && getComputedStyle(card).animationName === "none" && trigger()?.getAttribute("aria-controls") === card.id, "Explicit keyboard opening focuses the card without an entrance animation");
}
async function wide() {
  await checkOpened(true);
  check(changes()?.querySelectorAll("li").length === 3 && delegateRows().length === 2 && plugin()?.querySelectorAll("li").length === 1 && notesGroup()?.querySelectorAll("li").length === 2, "Previews contain both recorded Tasks and every contributed group");
  check(!calls.some(c => c.channel === IPC.invoke.workspaceReviewChanges || c.channel === IPC.invoke.workspaceReviewTurns), "Preview loads only bounded metadata");
  const oldReads = reads().length;
  press(trigger()); check(!surface() && retainedSurface()?.hidden, "The first toggle hides the card but retains its component");
  press(trigger());
  check(surface() && !surface()!.hidden && changes() && delegates() && plugin() && !surface()?.querySelector('[role="status"]'), "Reopen immediately restores the complete card without a loading frame");
  await tick(); check(reads().length === oldReads, "Reopening unchanged context does not mint new plugin grants");
}
async function delegatePhase() {
  check(branch() && branch()!.tagName !== "BUTTON" && !branch()!.closest("button"), "The branch is context, not a history entry point");
  check(!group("Commit history") && !all(".session-context-group h3").some(h => /history/i.test(h.textContent ?? "")), "Commit history belongs to the File Manager plugin");
  const disclosure = button(delegates(), "Subagents")!;
  check(!button(delegates(), copy.allAction) && !delegates()!.querySelector(".session-context-more"), "Subagents have no All destination");
  const [failed, reviewer] = delegateRows();
  check(failed.dataset.status === "failed" && failed.querySelector(".session-context-delegate-status")?.textContent === "Failed"
    && failed.querySelector(".subagent-avatar")?.getAttribute("data-status") === "failed" && failed.textContent?.includes("5s"), "A failed delegate is named and keeps its run time");
  const text = reviewer.textContent ?? "";
  check(reviewer.dataset.status === "completed" && ["reviewer", "fixture/review", "1m 24s", "12.4K tokens", "5 tokens/s"].every(label => text.includes(label)),
    `Every row shows model, elapsed time, cumulative tokens and speed: ${text}`);
  check(text.includes("high") && reviewer.title.includes("high") && !failed.textContent?.includes("high"),
    "A recorded thinking level appears alongside its own model and in the tooltip");
  check(!reviewer.querySelector(".session-context-delegate-status") && reviewer.querySelector(".subagent-avatar-badge"), "Completion reads from the avatar badge");
  const list = delegateList()!, row = reviewer.getBoundingClientRect().height;
  check(Math.abs(list.clientHeight - 2 * row) < 1 && list.scrollHeight === list.clientHeight, "Two delegates take exactly their own height");
  const now = Date.now();
  flushSync(() => useAppStore.setState({ messages: [...demoMessages, ...runningTasks(7, now)], runningSessions: { [demo]: true } }));
  await until(() => delegateRows().length === 9, "Every delegate of the session is listed");
  check(Math.abs(list.clientHeight - 5.5 * row) < 1 && list.scrollHeight > list.clientHeight, "The list grows to five and a half rows, then scrolls in place");
  const running = delegateRows()[0];
  const level = running.querySelector<HTMLElement>(".session-context-delegate-thinking");
  check(level?.innerText.includes("medium") && level.clientWidth > 0 && level.getBoundingClientRect().right <= running.getBoundingClientRect().right,
    "A long model name leaves room for the running delegate's thinking level");
  const ring = getComputedStyle(running.querySelector(".subagent-avatar")!, "::before");
  check(running.dataset.status === "running" && ring.borderTopColor !== "rgba(0, 0, 0, 0)" && ring.animationName === "none",
    "Reduced motion keeps a closed running ring without spinning");
  check(/^1m \d+s$/.test(running.querySelector(".session-context-delegate-time")?.textContent ?? ""), "A running delegate's time counts from its start");
  press(disclosure); check(disclosure.getAttribute("aria-expanded") === "false" && !delegateList()?.querySelector("li") && changes()?.querySelector("li"), "The group still folds independently");
  press(disclosure);
  flushSync(() => useAppStore.setState({ messages: demoMessages, runningSessions: {} }));
  await until(() => delegateRows().length === 2, "Settled fixture restored");
}
/** Rows the card never reads stream every frame without re-rendering it. */
async function streamingQuiet() {
  await until(() => surface() && delegateRows().length === 2, "The open card lists the demo delegates");
  const reply = demoMessages.find(message => message.id === "reply")!;
  const delegate = demoMessages.find(message => message.id === "delegate-reply")!;
  const transcript = (replace: (message: UiMessage) => UiMessage) => demoMessages.map(replace);
  await tick();
  const commits = headerCommits, sourceReads = reads().length;
  for (let frame = 1; frame <= 30; frame++) {
    flushSync(() => useAppStore.setState({ messages: transcript(message =>
      message === reply ? { ...reply, status: "streaming", content: `${reply.content} ${"token ".repeat(frame)}` }
        : message === delegate ? { ...delegate, content: `${delegate.content} ${"step ".repeat(frame)}` } : message) }));
    await tick();
  }
  check(headerCommits === commits, `Streaming text re-rendered the context entry ${headerCommits - commits} times`);
  check(reads().length === sourceReads, "Streaming text re-read no context source");
  flushSync(() => useAppStore.setState({ messages: transcript(message => message === delegate
    ? { ...delegate, usage: { inputTokens: 24_000, outputTokens: 840, totalTokens: 0 } } : message) }));
  await until(() => delegateRows().some(row => row.textContent?.includes("24.8K tokens")), "A delegate's final usage still updates the card");
  flushSync(() => useAppStore.setState({ messages: demoMessages }));
  await until(() => delegateRows().some(row => row.textContent?.includes("12.4K tokens")), "Settled fixture restored");
}
async function collaboration() {
  showCollaborators = true;
  refreshPlugins();
  await until(() => group(collaborators.title), "Collaboration group loaded");
  const section = group(collaborators.title)!, list = section.querySelector("ul")!;
  const rows = () => [...list.querySelectorAll("li")];
  check(rows().length === 23 && !section.querySelector(".session-context-more"), "All 23 collaboration sessions are inline without an All action");
  check(rows()[0].textContent?.includes("Collaboration worker 21") && rows()[1].textContent?.includes("Worker session"), "Running is first, with the relationship shown");
  const rowHeight = rows()[0].getBoundingClientRect().height;
  check(rows()[0].querySelector(".session-context-collaboration-icon") && !rows()[0].querySelector(".subagent-avatar"), "A session is visually distinct from a subagent");
  flushSync(() => useAppStore.setState({ runningSessions: { "collaborator-20": false, "collaborator-2": true } }));
  await until(() => rows()[0].textContent?.includes("Collaboration worker 3") && rows()[0].dataset.status === "running", "Live execution supersedes the plugin snapshot");
  flushSync(() => useAppStore.setState({ runningSessions: {} }));
  await until(() => rows()[0].textContent?.includes("Collaboration worker 21"), "Snapshot order restored");
  check(Math.abs(list.clientHeight - 5.5 * rowHeight) < 1 && list.scrollHeight > list.clientHeight, "The collaboration list shows exactly five and a half rows before scrolling");
  list.scrollTop = list.scrollHeight;
  check(list.scrollTop > 0, "The list can scroll to the final collaboration session");
  const item = button(rows().at(-1), "Collaboration worker 23")!;
  press(item);
  await until(() => !item.disabled, "Collaboration session action settled");
  check(JSON.stringify(actions.at(-1)) === JSON.stringify({ sessionId: demo, pluginId: collaborators.pluginId, id: collaborators.id, generation, itemId: "collaborator-22" }),
    "The last row opens through the current session's plugin action");
  await inlinePresets();
  showCollaborators = false;
  refreshPlugins();
  await until(() => !group(collaborators.title) && !group(externalRoster.title) && notesGroup(), "Default contributions restored");
}
async function inlinePresets() {
  const rendered = [checks, inlineCompact, collaborators, externalRoster, inlineFiles, inlineActivity, inlineChecklist, inlineValues, notes];
  const titles = new Set(rendered.map(card => card.title));
  check(all(".session-context-group h3").map(el => el.textContent ?? "").filter(title => titles.has(title)).join("|") === [...titles].join("|"),
    "Inline and preview groups stay in the supplied plugin order");
  const list = (card: ContextCardGroup) => group(card.title)!.querySelector("ul")!;
  const rows = (card: ContextCardGroup) => [...list(card).querySelectorAll("li")];
  const compact = list(inlineCompact);
  check(compact.dataset.rowStyle === "compact" && rows(inlineCompact).length === 8 && group(inlineCompact.title)!.querySelectorAll("button").length === 1,
    "Compact is the inline default and actionless groups have no open affordance");
  check(Math.abs(compact.clientHeight - 5.5 * rows(inlineCompact)[0].getBoundingClientRect().height) < 1 && compact.scrollHeight > compact.clientHeight,
    "Default inline cap is five and a half rows, not the preview count");
  const roster = list(externalRoster);
  const rosterRows = () => rows(externalRoster);
  const expectedTitles = ["External running first", "External running second", "External idle", "External completed", "<em>Literal text</em>", "External last row"];
  const rosterTitles = () => rosterRows().map(row => row.querySelector(".session-context-inline-text > span")?.textContent).join("|");
  check(rosterTitles() === expectedTitles.join("|") && rosterRows()[0].querySelector(".session-context-collaboration-icon") && !roster.querySelector("em"),
    "The external collaboration preset keeps all rows, stable running-first order, and literal plugin text");
  check(Math.abs(roster.clientHeight - 3 * rosterRows()[0].getBoundingClientRect().height) < 1 && roster.scrollHeight > roster.clientHeight,
    "A custom inline cap bounds the scroll viewport without truncating data");
  flushSync(() => useAppStore.setState({ runningSessions: { "collaborator-2": true, "collaborator-20": false },
    pendingPermissions: { "collaborator-7": [{ sessionId: "collaborator-7", requestId: "fixture-request", toolCallId: "fixture-call",
      toolName: "Edit", argsPreview: {}, risk: "low", reason: "Fixture permission" }] } }));
  await until(() => rows(collaborators).some(row => row.dataset.status === "waiting_permission"), "Official collaborators still overlay pending permissions");
  check(rosterTitles() === expectedTitles.join("|") && rosterRows().map(row => row.dataset.status ?? "").join("|") === "running|running|idle|completed||",
    "Matching third-party row IDs cannot read live host running or pending-permission state");
  flushSync(() => useAppStore.setState({ runningSessions: {}, pendingPermissions: {} }));
  const [file, partial] = rows(inlineFiles);
  check(file.querySelector(".session-context-inline-file") && file.querySelector(".diff-count-add")?.textContent === "+0"
    && file.querySelector(".diff-count-del")?.textContent === "−2" && partial.querySelector(".diff-count-add")?.textContent === "+5"
    && !partial.querySelector(".diff-count-del"), "File changes show the supplied counts, including zero, without inventing missing counts");
  const activity = rows(inlineActivity)[0];
  check(activity.querySelector(".session-context-inline-activity") && activity.textContent?.includes("Search project"), "Activity has a timeline marker and detail");
  const [checked, unchecked] = rows(inlineChecklist);
  check(checked.querySelector(".session-context-inline-check svg") && unchecked.querySelector(".session-context-inline-check")
    && !unchecked.querySelector(".session-context-inline-check svg") && !list(inlineChecklist).querySelector("input, button"),
    "Checklist state is data-only, not an editable control");
  check(list(inlineValues).querySelector(".session-context-inline-value")?.textContent === "read-only", "Key/value rows use the supplied value");

  roster.scrollTop = roster.scrollHeight;
  check(roster.scrollTop > 0, "The last external row is reachable by scrolling");
  const section = group(externalRoster.title)!, disclosure = button(section, externalRoster.title)!;
  const action = button(section, copy.openGroup.replace("{{group}}", externalRoster.title))!;
  const last = button(rosterRows().at(-1), "External last row")!;
  const count = actions.length, request = { sessionId: demo, pluginId: externalRoster.pluginId, id: externalRoster.id, generation };
  const itemReply = holdNext(IPC.invoke.pluginContextCardAction);
  press(last);
  check(last.disabled && action.disabled, "The external row and group action share the current grant's pending state");
  itemReply(ok(undefined)); await until(() => !last.disabled, "External row action settled");
  press(disclosure);
  check(roster.hidden && !roster.children.length && !action.disabled, "Inline collapse hides only the rows, not the separate group action");
  check(!button(section, copy.allAction) && !action.closest("h3"), "The inline destination is an Open action, separate from disclosure and not All");
  press(action); await until(() => !action.disabled, "External group action settled");
  check(surface() && !dialog() && JSON.stringify(actions.slice(count)) === JSON.stringify([{ ...request, itemId: "external:record-6" }, request]),
    "Both external actions send only host grant identifiers, and keep the card open");
  press(disclosure); check(!roster.hidden && rosterRows().length === 6 && plugin()?.querySelectorAll("li").length === 1,
    "Reopening restores all inline rows without changing a legacy preview");
}
async function contributions() {
  await open(); const count = actions.length, itemGeneration = generation, finish = holdNext(IPC.invoke.pluginContextCardAction);
  const item = button(plugin(), "Index tests")!, more = button(plugin(), copy.allAction)!;
  check(more.textContent?.trim() === copy.allAction, "A group with its own destination does not claim a host count");
  press(item); check(item.disabled && more.disabled, "Item and group actions disable while pending");
  item.click(); more.click(); check(actions.length === count + 1, "No duplicate dispatch while pending");
  finish(ok(undefined)); await until(() => surface() && !item.disabled, "Successful item action keeps the card open");
  checks.previewCount = 3; refreshPlugins(); await until(() => plugin()?.querySelectorAll("li").length === 3, "Updated registration"); const groupGeneration = generation;
  const preview = plugin()!.querySelector("ul")!;
  check(preview.scrollWidth <= preview.clientWidth, "Long titles do not widen the card");
  const pending = holdNext(IPC.invoke.pluginContextCardAction);
  press(button(plugin(), copy.allAction));
  check(surface() && !dialog() && button(plugin(), copy.allAction)?.disabled, "All runs the declared group action directly, without a host list");
  pending(ok(undefined)); await until(() => !button(plugin(), copy.allAction)?.disabled, "Declared group action settled");
  const request = { sessionId: demo, pluginId: checks.pluginId, id: checks.id };
  check(JSON.stringify(actions.slice(count)) === JSON.stringify([{ ...request, generation: itemGeneration, itemId: "unit" }, { ...request, generation: groupGeneration }]), "Only identifiers from the latest displayed generation are dispatched");
  await open(); const failed = holdNext(IPC.invoke.pluginContextCardAction);
  press(button(plugin(), "Index tests")); failed(failure());
  await until(() => useAppStore.getState().toasts.some(t => t.message === copy.actionFailed), "Current action failure is reported");
  check(!plugin() && changes() && delegates() && notesGroup(), "Failed group does not remove its peers");
  checks.previewCount = 1; delete checks.onAction; fullList = true; refreshPlugins();
  await until(() => button(plugin(), "All 58"), "New generation replaces failed group");
  const actionCount = actions.length; press(button(plugin(), "All 58"));
  const list = first(".session-context-full-list")!, scroller = first(".session-context-dialog-scroll")!;
  check(surface() && list.children.length === 58 && actions.length === actionCount && !button(list, "Style checks"), "A passive group's All preserves the card; passive records are not buttons");
  check(scroller.scrollWidth <= scroller.clientWidth && scroller.scrollHeight > scroller.clientHeight, "Long fallback list scrolls without horizontal overflow");
  check(!dialog()?.querySelector("footer"), "The data-only overview has no action footer");
  press(button(list, "Index tests")); await until(() => !button(list, "Index tests")?.disabled, "Overview item action settled"); await closeModal();
  check(actions.length === actionCount + 1 && JSON.stringify(actions.at(-1)) === JSON.stringify({ ...request, generation, itemId: "unit" }), "Fallback row retains its current host grant");
  fullList = false; checks.onAction = "openChecks";
  await open(); const twoGroups = holdNext(IPC.invoke.pluginContextCardsRead); refreshPlugins();
  twoGroups(ok([{ ...checks, generation: crypto.randomUUID() }, { ...checks, id: "archives", title: "Archives", generation: crypto.randomUUID() }]));
  await until(() => group("Archives"), "Independent contributed groups");
  const firstAction = holdNext(IPC.invoke.pluginContextCardAction); press(button(plugin(), "Index tests"));
  const lastAction = holdNext(IPC.invoke.pluginContextCardAction); press(button(group("Archives"), "Index tests"));
  firstAction(ok(undefined)); await tick();
  check(surface() && button(group("Archives"), "Index tests")?.disabled, "An earlier completion cannot dismiss a newer group's pending action");
  lastAction(ok(undefined)); await until(() => surface() && !button(group("Archives"), "Index tests")?.disabled, "Both independent actions keep the card open");
  refreshPlugins(); await until(() => notesGroup(), "Default contributions restored");
}
async function reviewAndDelegate() {
  manyFiles = true; flushSync(() => useAppStore.setState({ runningSessions: { [demo]: true } }));
  await until(() => button(changes(), "All 87"), "Recorded file total includes files beyond the preview");
  const card = surface(); press(button(changes(), "All 87"));
  await until(() => first('.demo-dock .review-history[aria-busy="false"] .review-history-file'), "All opens the right-side Review tab directly");
  check(useAppStore.getState().activeWorkPanelTabId === "review" && surface() === card && !dialog(), "No intermediate modal or card dismissal");
  manyFiles = false; press(button(changes(), "src/index.ts"));
  await until(() => first('.review-history-file.open [data-snapshot-id="snap-2"]'), "Review expanded the latest round's snapshots");
  const focus = currentReviewFocusRequest();
  check(surface() === card && focus?.sessionId === demo && focus.snapshotIds.join(",") === "snap-1,snap-2" && !first('[data-snapshot-id="snap-5"]'), "A file opens the owning session's recorded changes, not an older round");
  const command = "node scripts/pi-ui-demo.mjs <input.json> <output-directory> [--html-only] [--browser <path>]";
  const report = ["<summary>Done</summary>", "<changes>", `\`${command}\``, "</changes>", "", "- [x] verified"].join("\n");
  const showReply = (content: string) => flushSync(() => useAppStore.setState({
    messages: demoMessages.map(message => message === delegateReply ? { ...message, content } : message),
  }));
  showReply(report);
  press(delegateRows().find(row => row.textContent?.includes("reviewer")));
  await until(() => first(".subagent-transcript-tab")?.textContent?.includes("Check index ordering"), "A delegate row opens its transcript");
  check(surface() === card && !dialog() && useAppStore.getState().activeWorkPanelTabId === "subagent:worker-1", "A delegate opens in the panel without dismissing the card");
  const tab = first(".subagent-transcript-tab")!;
  check(tab.textContent?.includes(command) && tab.querySelector("summary"), "The delegate's raw HTML report keeps the command readable");
  check(tab.querySelectorAll("input").length === 1 && tab.querySelector('input[type="checkbox"]:checked:disabled'), "Only the real task renders a checkbox");
  const deep = `<changes>\n${"<b>".repeat(10_000)}still readable`;
  showReply(deep);
  await until(() => tab.querySelector("pre")?.textContent === deep, "A parser failure shows the original source as inert text");
  const fallback = tab.querySelector("pre")!.parentElement!;
  check(fallback.querySelector('[role="status"]')?.textContent === en.chat.markdownRenderFailed &&
    fallback.dataset.sourceStart === "0" && fallback.dataset.sourceEnd === String(deep.length), "The fallback explains the failure and retains the full source range");
  check(tab.isConnected && tab.textContent?.includes("Check index ordering") && surface() === card, "The panel and neighboring content survive a bad reply");
  showReply("**Recovered**");
  await until(() => tab.querySelector("strong")?.textContent === "Recovered", "The same reply recovers rich text after a source change");
  showReply(delegateReply.content);
  dockClose(); check(surface() === card, "Closing the work panel also leaves the card open");
  press(trigger()); check(!cardOpen() && retainedSurface()?.hidden, "Explicitly collapse before the narrow keyboard test");
}
async function narrowBaseline() {
  await until(() => first(".main-pane")!.clientWidth <= 800 && Number(first(".chat-width-handle")?.getAttribute("aria-valuemax")) <= 800, "Narrow pane and resize handles settled");
  closedGeometry = geometry(); trigger()!.focus();
}
async function dismissal() {
  const toggle = trigger()!;
  check(document.activeElement?.matches(".session-context-surface button:focus-visible") && getComputedStyle(document.activeElement).outlineStyle !== "none", "Native Tab enters the card with a visible ring");
  press(button(surface(), en.common.close)); check(!surface() && retainedSurface()?.hidden && document.activeElement === toggle, "Close hides while retaining ownership and returns focus");
  await open(); escape(); await tick(); check(surface(), "Escape does not close the card");
  const outside = first('.ct-actions button[aria-label="Search"]')!;
  outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); outside.focus(); await tick();
  check(surface() && document.activeElement === outside, "Outside click and focus movement leave the card open");
  press(toggle); check(!surface() && retainedSurface()?.hidden, "The header toggle collapses the card");
  press(toggle); await until(() => surface() && !surface()!.hidden, "The header toggle reopens the snapshot");
  outside.focus(); await tick(); check(surface() && document.activeElement === outside, "Moving focus does not close the card");
  press(toggle); await until(() => retainedSurface()?.hidden, "The final step restores the collapsed state");
}
async function ownership() {
  failGit = true; failReview = true; flushSync(() => useAppStore.setState({runningSessions: {}})); press(trigger()); await until(() => plugin() && first(".session-context-read-error"), "Independent source failures are explicit");
  check(!branch() && !changes() && delegates(), "Failed native groups leave other sources usable");
  failGit = false; failReview = false; failPlugin = true; press(button(surface(), en.panel.review.retryHistory));
  await until(() => branch() && changes() && first(".session-context-read-error"), "Retry reloads native groups");
  check(!plugin(), "Failed plugin never paints a stale generation");
  failPlugin = false; const staleRead = holdNext(IPC.invoke.pluginContextCardsRead); refreshPlugins();
  await until(() => !holds.has(IPC.invoke.pluginContextCardsRead), "First read is pending"); refreshPlugins();
  await until(() => plugin(), "Second read wins"); staleRead(ok([{ ...checks, title: "Stale checks", generation: "obsolete" }])); await tick();
  check(plugin() && !group("Stale checks"), "Older request cannot replace the latest result in the same session");
  const staleAction = holdNext(IPC.invoke.pluginContextCardAction), oldGeneration = generation;
  press(button(plugin(), "Index tests")); refreshPlugins();
  await until(() => plugin() && generation !== oldGeneration && !button(plugin(), "Index tests")?.disabled, "New generation has independent controls");
  staleAction(ok(undefined)); await tick(); check(surface() && plugin(), "Obsolete action completion cannot close the refreshed card");
  const fromPreview = holdNext(IPC.invoke.pluginContextCardAction); press(button(plugin(), "Index tests")); press(button(notesGroup(), "All 2"));
  fromPreview(ok(undefined)); await tick(); check(first(".session-context-full-list"), "Older action cannot close the user's newer dialog");
  await closeModal(); await open();
  const late = holdNext(IPC.invoke.sessionGitContext); flushSync(() => window.dispatchEvent(new Event("focus")));
  check(surface() && !surface()!.hidden && branch() && changes() && !surface()?.querySelector('[role="status"]'), "A pending refresh leaves the complete native snapshot visible");
  await until(() => !holds.has(IPC.invoke.sessionGitContext), "Session read is pending");
  select(empty); check(!surface() && !dialog(), "Switching closes context");
  await until(() => reads().some(call => call.input.sessionId === empty), "The new session reads independently");
  late(ok(git)); await tick(); await tick(); check(!branch() && !trigger() && !surface(), "The old reply cannot restore a card in the empty session");
  select(demo); await open(); press(button(notesGroup(), "All 2"));
  flushSync(() => useAppStore.setState({ selectingSessionId: empty })); const switching = reads().length;
  refreshPlugins(); await tick(); check(!dialog() && !trigger() && reads().length === switching, "Cold switch dismisses dialog and suspends reads");
  for (const id of ["remote:example", "native", "native-pi:legacy", "remote-project-session"]) {
    select(id); await tick(); check(!trigger() && !reads().some(c => c.input.sessionId === id), `No local context for ${id}`);
  }
  select(demo); await open(); press(button(notesGroup(), "All 2"));
  flushSync(() => useAppStore.setState({ page: "plugins" }));
  check(!trigger() && !dialog(), "Leaving chat unmounts even the modal portal");
}
async function autoReveal() {
  select(demo);
  await until(() => trigger() && retainedSurface(), "Historical entry and snapshot are ready");
  const outside = first('.ct-actions button[aria-label="Search"]')!;
  outside.focus();
  const hint = () => contextListener?.({ sessionId: demo, cards: [{ pluginId: notes.pluginId, id: notes.id }] });
  const original = generation;
  hint(); await until(() => generation !== original, "A duplicate hint reads the snapshot");
  await tick(); await tick(); check(!surface(), "A refresh without new items does not open");
  newNote = true; hint(); await until(surface, "A genuinely new plugin item opens the card");
  check(document.activeElement === outside, "Automatic reveal preserves focus");
  press(trigger()); newNote = false; hint(); await tick(); await tick();
  newNote = true; hint(); await until(() => trigger()?.dataset.newContent === "true", "Manual collapse stays closed with new content");
  check(!surface(), "Manual collapse does not replay the popup");
  newNote = false; select(empty); await tick(); select(demo);
  await until(() => trigger() && retainedSurface(), "Reentered historical session snapshot is ready");
  const editor = document.createElement("textarea"); document.body.append(editor); editor.focus();
  newNote = true; hint();
  await until(() => trigger()?.dataset.newContent === "true", "Typing receives only the new-content indicator");
  check(!surface(), "Typing does not open the card");
  editor.remove(); outside.focus(); await tick(); check(!surface(), "Do not replay a suppressed automatic reveal");
  select(empty); await tick(); await tick();
  check(!trigger(), "An empty conversation has no context entry");
  freshFile = true;
  const edited = recorded("fresh", "fresh.ts").message as UiMessage;
  flushSync(() => useAppStore.setState({ messages: [...talk, edited] }));
  await until(() => trigger()?.dataset.newContent === "true", "A new file in another session is flagged unread");
  check(!surface(), "Switching sessions does not override a manual close");
  press(trigger());
  await until(() => surface() && changes()?.textContent?.includes("fresh.ts"), "The toolbar reopens the card in the new session");
  freshFile = false; flushSync(() => useAppStore.setState({ messages: talk }));
  await until(() => !trigger() && !surface(), "Removing all content clears the card and entry");
}
async function switchClose() {
  // A manual close must survive a session switch: after switching back, with
  // focus in the toolbar (not a text field, which suppresses reveals on its
  // own), a new context item keeps the card closed and shows the unread mark.
  newNote = false;
  select(demo);
  await until(() => trigger() && retainedSurface(), "The demo session context is ready");
  const hint = () => contextListener?.({ sessionId: demo, cards: [{ pluginId: notes.pluginId, id: notes.id }] });
  press(trigger()); await until(surface, "The toggle reopens the card before this sequence owns the close");
  press(trigger()); await until(() => retainedSurface()?.hidden, "The manual close under test is recorded");
  select(empty); await tick(); select(demo);
  await until(() => trigger() && retainedSurface(), "The session remounts after the round trip");
  const toggle = trigger()!;
  check(!surface() && retainedSurface()?.hidden, "The remounted session honors the earlier close");
  toggle.focus();
  check(document.activeElement === toggle, "Focus sits on the toolbar entry, not a text field");
  newNote = true; hint();
  await until(() => toggle.dataset.newContent === "true", "New content is flagged unread after the switch");
  check(!surface() && retainedSurface()?.hidden, "Toolbar focus does not replay a manually closed card");
}
/** Sidebar switch that keeps the maximized preview mounted: the new session
 * inherits the open panel, so the main pane has not remounted yet. */
function switchSessionWhileMaximized(id: string) {
  const ids = [id, id === demo ? empty : demo];
  flushSync(() => useAppStore.setState({ activeSessionId: id, selectingSessionId: undefined, retainedSessionIds: ids,
    sessions: ids.map(value => ({ id: value, title: "Search index", createdAt: when, updatedAt: when, mode: "agent", messageCount: 4,
      thinkingLevel: "off", permissionMode: "inherit", projectPath: "/demo/project" })),
    messages: id === demo ? demoMessages : talk, workPanelOpen: true }));
}

/** A Work panel opened from the toolbar, menu or shortcut must fold a narrow
 * pane's card exactly like the card's own actions. */
async function externalPanel() {
  await until(() => trigger() && retainedSurface(), "Narrow session context is ready");
  check(!surface() && retainedSurface()?.hidden, "The card stays collapsed before the external entry");
  press(trigger());
  await until(() => surface() && !surface()!.hidden, "The toggle opens the card on the narrow pane");
  // The same store action as the toolbar toggle and toggleWorkPanel shortcut.
  flushSync(() => useAppStore.getState().toggleWorkPanel());
  await until(() => first(".demo-dock") && retainedSurface()?.hidden && !cardOpen(),
    "An external Work panel open folds the card once the narrow layout settles");
  check(useAppStore.getState().workPanelOpen && !surface(), "The Work panel stays open while only the card folds");
  press(first("#close-dock"));
  await until(() => !useAppStore.getState().workPanelOpen && !first(".demo-dock"), "The panel closes from its own control");
  check(!surface() && retainedSurface()?.hidden, "Closing the panel does not reopen the folded card");
}

/** The same external entry on a wide pane keeps an open card in place. */
async function widePanel() {
  await until(() => first(".main-pane") && first(".main-pane")!.clientWidth >= 900, "The wide main pane is laid out");
  await until(() => trigger() && retainedSurface(), "Wide session context is ready");
  if (trigger()?.getAttribute("aria-expanded") !== "true") press(trigger());
  await until(() => surface() && !surface()!.hidden, "The card opens on the wide pane");
  flushSync(() => useAppStore.getState().toggleWorkPanel());
  await until(() => first(".demo-dock") && useAppStore.getState().workPanelOpen, "The wide Work panel opened");
  await tick(); await tick(); await tick();
  check(surface() && !surface()!.hidden && cardOpen(), "A wide main pane keeps the card open when Work panel opens externally");
  press(first("#close-dock"));
  await until(() => !useAppStore.getState().workPanelOpen, "The wide panel closed");
  check(surface() && !surface()!.hidden, "Closing the wide panel leaves the open card untouched");
  press(trigger());
  await until(() => retainedSurface()?.hidden && !cardOpen(), "The card is collapsed before the maximize phase");
}

/** Switching sessions while maximized must discard the old card, not restore it
 * when that session is visited again later. */
async function maximizeSwitch() {
  select(demo);
  await until(() => trigger() && retainedSurface(), "Demo context is ready before maximize");
  press(trigger());
  await until(() => surface() && !surface()!.hidden, "The card is manually open before maximize");
  flushSync(() => useAppStore.getState().toggleWorkPanel());
  await until(() => first(".demo-dock") && useAppStore.getState().workPanelOpen, "The Work panel opened before maximize");
  press(first("#maximize-dock"));
  await until(() => !first(".main-pane"), "Maximize unmounts the main pane preview");
  switchSessionWhileMaximized(empty);
  await until(() => useAppStore.getState().activeSessionId === empty, "The sidebar selected another session during maximize");
  check(!first(".main-pane") && useAppStore.getState().workPanelOpen, "The preview stays maximized while the selection moves");
  press(first("#maximize-dock"));
  await until(() => first(".main-pane") && useAppStore.getState().activeSessionId === empty && !trigger(), "Restoring the preview mounts the new session");
  check(useAppStore.getState().workPanelOpen, "The Work panel is still open after restore");
  select(demo);
  await until(() => trigger() && retainedSurface(), "The old session remounts after the round trip");
  await tick(); await tick();
  check(!surface() && retainedSurface()?.hidden && !cardOpen(), "Returning after a switch during maximize does not restore the old card");
  const focused = document.activeElement as HTMLElement | null;
  check(!focused?.closest(".session-context-surface") && !dialog(), "The old card does not steal focus on return");
  check(!useAppStore.getState().workPanelOpen && !first(".demo-dock"), "The panel closes with the session that owned it");
}
/** Typing a prompt and submitting it through the real Composer must not consume
 * the one-shot auto reveal: the cleared editor is idle, not still being typed. */
async function composerSubmit() {
  newNote = false;
  // A ready model lets the real Composer accept Enter and clear its draft.
  flushSync(() => useAppStore.setState({
    providers: [{ id: "demo-provider", name: "Demo", enabled: true, authKind: "none", hasSecret: false, hasOauth: false,
      models: [{ id: "demo-model", contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: [], defaultThinkingLevel: null }] }],
  }));
  // Re-read the baseline without the new item so the reveal snapshot is current.
  const baseline = generation;
  contextListener?.({ sessionId: demo, cards: [{ pluginId: notes.pluginId, id: notes.id }] });
  await until(() => generation !== baseline, "The baseline context snapshot reads before the submit");
  await tick(); await tick();
  const editor = first(".composer-input");
  check(editor && trigger() && retainedSurface(), "The real Composer and the context entry are mounted");
  check(!surface() && retainedSurface()?.hidden, "The card is closed before the composer submit");
  editor.focus();
  editor.textContent = "ship the fix";
  setEditorCaret(editor, "ship the fix".length);
  editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "ship the fix" }));
  check(document.activeElement === editor && editor.textContent?.includes("ship the fix"), "Typing leaves a focused draft in the real Composer");
  // Enter and the context arrival stay in the same task as typing, so the whole
  // sequence runs inside the Composer's two-second typing idle window.
  const enter = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true });
  editor.dispatchEvent(enter);
  check(enter.defaultPrevented, "The Composer claims Enter as a prompt submission");
  const cleared = (editor.textContent ?? "").trim() === "" && document.activeElement === editor;
  newNote = true;
  contextListener?.({ sessionId: demo, cards: [{ pluginId: notes.pluginId, id: notes.id }] });
  check(cleared, "The submitted prompt cleared the still-focused Composer");
  await until(() => surface() && !surface()!.hidden, "A context arrival right after submitting still opens the card");
  check(cardOpen(), "Submitting a typed prompt does not consume the one-shot auto reveal");
  newNote = false;
  refreshPlugins();
  flushSync(() => useAppStore.setState({ providers: [] }));
  await tick();
}
function goalDock() {
  const session = { sessionId: demo, createdAt: when, updatedAt: when, revision: 1, maxTurns: null, maxTokens: null, tokensUsed: 0 };
  const objective = "Verify the search index";
  const snapshot: SessionTodoSnapshot = { sessionId: demo, revision: 1, updatedAt: started, todos: [
    { content: "Build the index", status: "completed", priority: "high" },
    { content: "Check ordering", status: "in_progress", priority: "high" },
  ] };
  flushSync(() => useAppStore.getState().applyTodosChanged(snapshot));
  press(first(".dock-toggle"));
  press(first(".dock-filter-btn"));
  flushSync(() => {
    applySessionGoal(demo, { ...session, objective, status: "active", acceptance: null, acceptanceRevision: 0,
      turnsUsed: 0, elapsedMs: 0, nextDueAt: null, lastRunId: "goal-run", lastNote: null });
    applyModeRun(demo, { ...session, id: "goal-run", modeId: "goal", input: objective, stageId: "execute",
      state: "running", snapshotHash: "fixture", roundsCompleted: 0, artifactPaths: {} });
  });
  const dock = first('[data-testid="task-dock"]'), goal = first('[data-testid="goal-bar"]');
  check(dock && goal?.dataset.runState === "running" && dock.getBoundingClientRect().bottom <= goal.getBoundingClientRect().top,
    "TaskDock stays above the running Goal in the real Composer");
  check(first(".dock-toggle")?.getAttribute("aria-expanded") === "true" && !dock.textContent?.includes("Build the index"),
    "Starting Goal preserves the open checklist and its completed-item filter");
  press(first(".goal-bar [aria-expanded]"));
  press(first(".dock-toggle"));
  check(first(".goal-bar-details") && first(".dock-toggle")?.getAttribute("aria-expanded") === "false", "Collapsing TaskDock leaves Goal open");
  press(first(".dock-toggle"));
  press(first(".dock-filter-btn"));
  check(dock.textContent?.includes("Build the index") && first(".goal-bar-details"), "TaskDock expands and restores completed items independently");
  flushSync(() => useAppStore.getState().applyTodosChanged({ ...snapshot, revision: 2, todos: [] }));
  check(!first('[data-testid="task-dock"]') && first(".goal-bar-details"), "An empty dock disappears without closing Goal");
  press(first(".goal-bar [aria-expanded]"));
  flushSync(() => useAppStore.getState().applyTodosChanged({ ...snapshot, revision: 3 }));
  check(first(".dock-todo-panel") && !first(".goal-bar-details"), "New tasks appear above the collapsed Goal");
}
Object.assign(window, { contextProbe: { begin, wide, delegates: delegatePhase, streamingQuiet, collaboration, contributions, reviewAndDelegate, narrowBaseline, narrow: () => checkOpened(false), dismissal, externalPanel, widePanel, maximizeSwitch, composerSubmit, ownership, autoReveal, switchClose, goalDock } });
