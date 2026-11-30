import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { en } from "../../../../packages/i18n/src/locales/en";
import { IPC, type ContextCardGroup, type UiMessage } from "@pi-desktop/shared";
import { Composer } from "../../src/components/Composer";
import { ConversationTopbar } from "../../src/components/ConversationTopbar";
import { ConversationWidthHandles } from "../../src/components/ConversationWidthHandles";
import { SessionPane } from "../../src/components/SessionPane";
import { FilesTab } from "../../src/components/workpanel/FilesTab";
import { ReviewTab } from "../../src/components/workpanel/ReviewTab";
import { SubagentTranscriptTab } from "../../src/components/workpanel/SubagentTranscriptTab";
import { currentReviewFocusRequest } from "../../src/lib/review-focus-request";
import { useAppStore } from "../../src/stores/app-store";

const demo = "demo-session", empty = "empty-session";
const when = "2026-10-12T10:12:00Z";
const talk: UiMessage[] = [
  { id: "prompt", role: "user", content: "Can you review the search index changes?", createdAt: when },
  { id: "reply", role: "assistant", content: "The search index now keeps the original file paths. I checked how the reader handles moved files and added a regression test for the new behavior.", createdAt: when },
];
const task: UiMessage = { id: "task-1", role: "tool", toolCallId: "call-1", toolName: "Task", toolStatus: "success", toolArgs: { agent: "reviewer", task: "Check index ordering" }, toolResult: { details: { agent: "reviewer", delegationId: "worker-1", status: "completed", modelId: "fixture/review" } }, createdAt: when, content: "" };
const failedTask: UiMessage = { id: "task-2", role: "tool", toolCallId: "call-2", toolName: "Task", toolStatus: "error", toolArgs: { agent: "test-runner", task: "Run the search index tests" }, toolResult: { details: { agent: "test-runner", delegationId: "worker-2", status: "failed", modelId: "fixture/tests" } }, createdAt: when, content: "" };
const demoMessages = [talk[0], task, failedTask, { id: "delegate-reply", parentToolCallId: "call-1", agentName: "reviewer", role: "assistant" as const, content: "Checked the ordering regression.", createdAt: when }, talk[1]];
const commits = ["Keep original paths in the index", "Read moved files from the cache", "Add a regression test", "Document index ordering", "Track deleted paths", "Initialize the search index"].map((subject, n) => ({
  hash: (0x92c874a0 - n * 0x532f98).toString(16).repeat(5), subject, author: "Demo author", date: when, body: `Details for ${subject}.\n\nThis commit belongs to the isolated checkout.`,
}));
const git = { branch: "feature/search-index", head: commits[0].hash, commits: commits.slice(0, 4), truncated: true };
const filename = "src/index [1].txt", removed = "src/old.txt";
const patch = "@@ -1 +1 @@\n-old index\n+<em>stable paths</em>";
const currentText = "Current checkout contents, not the historical patch.";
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
const longList = Array.from({ length: 55 }, (_, n) => ({ id: `passive-${n}`, title: `Check ${n + 1}` }));
let fullList = false, manyFiles = false, failGit = false, failPlugin = false, failReview = false;
let generation = "";
const ok = (data: unknown) => ({ ok: true, data });
const failure = () => ({ ok: false, error: { code: "FIXTURE_ERROR", message: "Demo source unavailable" } });
type Payload = { sessionId?: string; turnId?: string; snapshotId?: string; before?: number; offset?: number; hash?: string; head?: string; path?: string };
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
Object.defineProperty(window, "piDesktop", { value: { on: () => () => {}, invoke: async (channel: string, arg?: Payload | string) => {
  const input = typeof arg === "string" ? { sessionId: arg } : arg ?? {};
  const { sessionId: id } = input;
  calls.push({ channel, input });
  if (channel === IPC.invoke.pluginContextCardAction) actions.push(arg);
  const held = holds.get(channel);
  if (held) { holds.delete(channel); return held; }
  switch (channel) {
    case IPC.invoke.sessionGitContext: return failGit ? failure() : ok(id === demo ? git : null);
    case IPC.invoke.sessionGitHistory:
      return id === demo && input.head === git.head && input.offset === git.commits.length ? ok({ commits: commits.slice(input.offset), truncated: false }) : failure();
    case IPC.invoke.sessionGitCommit:
      return id === demo && input.head === git.head && commits.some(c => c.hash === input.hash) ? ok({ files: [
        { path: removed, status: "D", canLocate: false }, { path: filename, status: "M", canLocate: true },
      ], truncated: false }) : failure();
    case IPC.invoke.sessionGitDiff:
      if (id !== demo || input.head !== git.head || input.hash !== commits[4].hash) return failure();
      return input.path === filename ? ok({ text: patch, truncated: false }) : input.path === removed ? ok({ text: "-removed file", truncated: false }) : failure();
    case IPC.invoke.fsList: return ok({ entries: [] });
    case IPC.invoke.fsRead: return id === demo && input.path === filename ? ok({ kind: "text", content: currentText, size: currentText.length }) : failure();
    case IPC.invoke.pluginContextCardsRead:
      generation = crypto.randomUUID();
      return failPlugin ? failure() : ok(id === demo ? [{ ...checks, generation, items: fullList ? [...checks.items, ...longList] : checks.items }] : []);
    case IPC.invoke.pluginContextCardAction: return ok(undefined);
    case IPC.invoke.sessionContextFiles: {
      if (failReview) return failure();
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
function Harness() {
  const ids = useAppStore(s => s.retainedSessionIds);
  const chat = useAppStore(s => s.page === "chat");
  const open = useAppStore(s => s.workPanelOpen);
  const tab = useAppStore(s => s.workPanelTabs.find(item => item.id === s.activeWorkPanelTabId));
  return chat ? <div className="demo-workspace"><main className="main-pane">
    <ConversationTopbar sidebarCollapsed={false} onToggleSidebar={() => {}} onNewTask={() => {}} onOpenSearch={() => {}} />
    <div className="chat-surface"><ConversationWidthHandles /><div className="session-panes">{ids.map((id, n) => <SessionPane key={id} sessionId={id} visible={n === 0} />)}</div><Composer variant="docked" /></div>
    </main>{open && <aside className="demo-dock"><button id="close-dock" onClick={() => useAppStore.getState().collapseWorkPanel()}>Close panel</button>
      {tab?.kind === "review" ? <ReviewTab /> : tab?.kind === "subagent" && tab.resource ? <SubagentTranscriptTab delegationId={tab.resource} /> : tab?.kind === "file" ? <FilesTab /> : null}
    </aside>}</div> : null;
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
  if (trigger()?.getAttribute("aria-expanded") !== "true") press(trigger());
  await until(() => surface() && history() && changes() && delegates() && plugin(), "Demo session sources settled");
}
async function closeModal() { escape(); await until(() => !dialog() && surface()?.contains(document.activeElement), "Modal dismisses back to its card control"); }
const copy = en.chat.contextCard;
const history = () => group(copy.history), changes = () => group(copy.changes), delegates = () => group("Subagents"), plugin = () => group(checks.title);
const branch = () => surface()?.querySelector<HTMLButtonElement>(".session-context-branch");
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
  const releaseEmpty = holdNext(IPC.invoke.sessionGitContext);
  flushSync(() => createRoot(document.getElementById("root")!).render(<Harness />));
  await until(() => cardOpen() && !holds.has(IPC.invoke.sessionGitContext), "Missing preference defaults to open");
  const outside = first('.ct-actions button[aria-label="Search"]')!;
  outside.focus(); await tick();
  check(!surface(), "Do not paint a partial snapshot while the first Git read is pending");
  releaseEmpty(ok(null)); await until(() => surface()?.textContent?.includes(copy.empty), "Default-open empty session settled");
  check(document.activeElement === outside && !surface()!.querySelector(".session-context-group"), "Automatic opening does not steal focus or invent groups");
  const initialSurface = surface();
  flushSync(() => useAppStore.setState(s => ({ settings: { ...s.settings, sessionContextDefaultOpen: false } })));
  check(surface() === initialSurface && cardOpen(), "Changing the entry preference does not dismiss the current card");
  press(trigger()); check(!cardOpen() && !surface() && retainedSurface() === initialSurface && retainedSurface()?.hidden, "Explicit close retains the complete snapshot");
  select(demo); await tick();
  check(trigger()?.getAttribute("aria-expanded") === "false" && !surface() && !reads().some(c => c.input.sessionId === demo), "A new owner with the saved closed preference stays closed without context reads");
  closedGeometry = geometry(); trigger()!.focus();
}
async function checkOpened(wide: boolean) {
  await until(() => surface() && !surface()!.hidden && all(".session-context-group").length === 4, "History, recorded changes, Task delegates and contributed Checks");
  check(trigger()?.getAttribute("aria-expanded") === "true" && !surface()!.hidden && history() && changes() && delegates() && plugin() && branch()?.textContent === git.branch, "Branch and group snapshot are visible when the nav state is open");
  const card = surface()!, pane = first('[data-visible="true"]')!, band = pane.querySelector(".thread-content")!.getBoundingClientRect();
  const box = card.getBoundingClientRect(), bounds = pane.getBoundingClientRect();
  check(card.parentElement === pane && box.top >= bounds.top && box.right <= bounds.right && box.right > bounds.right - 30, "Card belongs to the visible pane's upper right");
  check(box.top >= first(".conversation-topbar")!.getBoundingClientRect().bottom + 10 && box.width >= 339 && box.width <= 411, "Card clears the toolbar and uses the wider reading size");
  check(wide || box.left < band.right, "Narrow layout overlays instead of resizing the transcript");
  const openedGeometry = geometry();
  check(openedGeometry === closedGeometry, `Band, prose, composer or resize handles moved: ${closedGeometry} → ${openedGeometry}`);
  check(document.activeElement === card && getComputedStyle(card).animationName === "none" && trigger()?.getAttribute("aria-controls") === card.id, "Explicit keyboard opening focuses the card without an entrance animation");
}
async function wide() {
  await checkOpened(true);
  check(history()?.querySelectorAll("li").length === 3 && changes()?.querySelectorAll("li").length === 3 && delegates()?.querySelectorAll("li").length === 2 && plugin()?.querySelectorAll("li").length === 1, "Native and declared previews contain both recorded Tasks");
  check(!calls.some(c => [IPC.invoke.workspaceReviewChanges, IPC.invoke.workspaceReviewTurns, IPC.invoke.sessionGitCommit, IPC.invoke.sessionGitDiff].some(channel => channel === c.channel)), "Preview loads only bounded metadata");
  const oldReads = reads().length;
  press(trigger()); check(!surface() && retainedSurface()?.hidden, "The first toggle hides the card but retains its component");
  press(trigger());
  check(surface() && !surface()!.hidden && history() && changes() && delegates() && plugin() && !surface()?.querySelector('[role="status"]'), "Reopen immediately restores the complete card without a loading frame");
  await tick(); check(reads().length === oldReads, "Reopening unchanged context does not mint new plugin grants");
}
async function gitNavigation() {
  const disclosure = button(history(), copy.history)!;
  press(disclosure); press(button(delegates(), "Subagents"));
  check(disclosure.getAttribute("aria-expanded") === "false" && !history()?.querySelector("li") && !delegates()?.querySelector("li") && changes()?.querySelector("li"), "Single- and multi-row disclosure are independent");
  press(disclosure); check(history()?.querySelectorAll("li").length === 3 && !delegates()?.querySelector("li"), "Re-expansion restores just the preview");
  press(button(delegates(), "Subagents")); press(branch());
  await until(() => first(".session-context-history"), "Branch opens native history");
  check(dialog()?.contains(document.activeElement), "Modal focus moved off the disappearing branch badge");
  check(surface() && !first(".session-context-history")!.textContent?.includes("Demo author") && getComputedStyle(first(".session-context-subject")!).whiteSpace === "nowrap", "History keeps card mounted and shows only short revisions and single-line subjects");
  press(button(dialog(), copy.loadMore)); await until(() => button(dialog(), commits[4].subject), "Older commits available");
  const missingParent = holdNext(IPC.invoke.sessionGitCommit);
  press(button(dialog(), commits[4].subject));
  missingParent({ ok: false, error: { code: "WORKTREE_SHALLOW_BOUNDARY", message: "Parent commit is missing" } });
  await until(() => dialog()?.textContent?.includes(copy.shallowBoundary), "Shallow history explains why changes are unavailable");
  check(!dialog()?.textContent?.includes(copy.noFiles) && !first(".session-context-file"), "Missing history shows neither an empty diff nor false file changes");
  press(button(dialog(), en.panel.review.retryHistory));
  await until(() => button(dialog(), removed), "Retry displays the real changes after more history is fetched");
  check(dialog()?.textContent?.includes(commits[4].hash) && dialog()?.textContent?.includes(commits[4].body), "Commit hash and message belong to the selected revision");
  const latePatch = holdNext(IPC.invoke.sessionGitDiff);
  press(button(dialog(), removed)); check(!button(dialog(), copy.locate), "Removed file never offers location");
  press(button(dialog(), filename)); await until(() => first(".session-context-patch")?.textContent === patch, "Exact commit and filename open a literal patch");
  latePatch(ok({ text: "obsolete removed-file patch", truncated: false })); await tick();
  check(first(".session-context-patch")?.textContent === patch && !first(".session-context-patch em"), "One file's late response cannot replace another file's text");
  press(button(dialog(), copy.locate));
  await until(() => first(".file-viewer-body")?.textContent?.includes(currentText), "Native Files tab read the current file for the owning session");
  check(surface() && !dialog() && first(".file-viewer-path")?.textContent === filename && useAppStore.getState().activeWorkPanelTabId === `file:${filename}`, "Locate opens the current file without dismissing the card");
  dockClose(); await open(); press(button(history(), commits[2].subject));
  check(dialog()?.textContent?.includes(commits[2].hash) && surface(), "Commit navigation keeps the card mounted");
  press(button(dialog(), copy.history)); check(first(".session-context-history") && surface(), "Back returns to history without closing the card"); await closeModal();
  await open(); press(button(history(), copy.history)); press(button(history(), copy.more));
  check(first(".session-context-history") && surface(), "More navigates while leaving the card open"); await closeModal();
}
async function contributions() {
  await open(); const count = actions.length, itemGeneration = generation, finish = holdNext(IPC.invoke.pluginContextCardAction);
  const item = button(plugin(), "Index tests")!, more = button(plugin(), "All 3")!;
  press(item); check(item.disabled && more.disabled, "Item and group actions disable while pending");
  item.click(); more.click(); check(actions.length === count + 1, "No duplicate dispatch while pending");
  finish(ok(undefined)); await until(() => surface() && !item.disabled, "Successful item action keeps the card open");
  checks.previewCount = 3; refreshPlugins(); await until(() => plugin()?.querySelectorAll("li").length === 3, "Updated registration"); const groupGeneration = generation;
  check(plugin()?.querySelectorAll("li").length === 3, "Group action remains available even when all items fit");
  const preview = plugin()!.querySelector("ul")!;
  check(preview.scrollWidth <= preview.clientWidth, "Long titles do not widen the card");
  press(button(plugin(), "All 3")); check(surface() && dialog()?.textContent?.includes("Search indexing suite"), "All shows the contributed details before invoking anything");
  press(button(dialog(), "Open Checks")); await until(() => !button(dialog(), "Open Checks")?.disabled, "Declared group action settled"); await closeModal();
  const request = { sessionId: demo, pluginId: checks.pluginId, id: checks.id };
  check(JSON.stringify(actions.slice(count)) === JSON.stringify([{ ...request, generation: itemGeneration, itemId: "unit" }, { ...request, generation: groupGeneration }]), "Only identifiers from the latest displayed generation are dispatched");
  await open(); const failed = holdNext(IPC.invoke.pluginContextCardAction);
  press(button(plugin(), "Index tests")); failed(failure());
  await until(() => useAppStore.getState().toasts.some(t => t.message === copy.actionFailed), "Current action failure is reported");
  check(!plugin() && history() && changes() && delegates(), "Failed group does not remove its peers");
  checks.previewCount = 1; delete checks.onAction; fullList = true; refreshPlugins();
  await until(() => button(plugin(), "All 58"), "New generation replaces failed group");
  const actionCount = actions.length; press(button(plugin(), "All 58"));
  const list = first(".session-context-full-list")!, scroller = first(".session-context-dialog-scroll")!;
  check(surface() && list.children.length === 58 && actions.length === actionCount && !button(list, "Style checks"), "All preserves the card; passive records are not buttons");
  check(scroller.scrollWidth <= scroller.clientWidth && scroller.scrollHeight > scroller.clientHeight, "Long fallback list scrolls without horizontal overflow");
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
  press(button(delegates(), "All 2"));
  const summary = dialog()?.querySelector(".session-context-statuses");
  const list = dialog()?.querySelector(".session-context-full-list");
  check(summary?.querySelector(".session-context-status-total")?.textContent === i18n.t("chat.subagentCount", { count: 2 }) && summary.querySelector(".badge-success")?.textContent === "Completed · 1" && summary.querySelector(".badge-error")?.textContent === "Failed · 1", "The overview reports real mixed outcome totals with semantic badges");
  check(list?.children.length === 2 && ["Check index ordering", "fixture/review", "Completed", "Run the search index tests", "fixture/tests", "Failed"].every(label => list.textContent?.includes(label)), "Both rows show their task, recorded model and status");
  press(button(list, "reviewer")); await until(() => first(".subagent-transcript-tab")?.textContent?.includes("Check index ordering"), "Recorded Task opens its transcript");
  check(surface() === card && !dialog() && useAppStore.getState().activeWorkPanelTabId === "subagent:worker-1", "A delegate opens in the panel without dismissing the card");
  dockClose(); check(surface() === card, "Closing the work panel also leaves the card open");
  press(trigger()); check(!cardOpen() && retainedSurface()?.hidden, "Explicitly close before the narrow keyboard test");
}
async function narrowBaseline() {
  await until(() => first(".main-pane")!.clientWidth <= 800 && Number(first(".chat-width-handle")?.getAttribute("aria-valuemax")) <= 800, "Narrow pane and resize handles settled");
  closedGeometry = geometry(); trigger()!.focus();
}
async function dismissal() {
  const toggle = trigger()!;
  check(document.activeElement?.matches(".session-context-surface button:focus-visible") && getComputedStyle(document.activeElement).outlineStyle !== "none", "Native Tab enters the card with a visible ring");
  press(button(surface(), en.common.close)); check(!surface() && retainedSurface()?.hidden && document.activeElement === toggle, "Card close hides while retaining ownership and returns focus");
  await open(); escape(); await tick(); check(surface(), "Escape does not close the card");
  const outside = first('.ct-actions button[aria-label="Search"]')!;
  outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); outside.focus(); await tick();
  check(surface() && document.activeElement === outside, "Outside click and focus movement leave the card open");
  press(toggle); check(!surface() && retainedSurface()?.hidden, "The header toggle closes the card");
  press(toggle); await until(() => surface() && !surface()!.hidden, "The header toggle reopens the snapshot");
  outside.focus(); await tick(); check(surface() && document.activeElement === outside, "Moving focus does not close the card");
  press(toggle); await until(() => retainedSurface()?.hidden, "The final step restores the closed state");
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
  const fromPreview = holdNext(IPC.invoke.pluginContextCardAction); press(button(plugin(), "Index tests")); press(branch());
  fromPreview(ok(undefined)); await tick(); check(first(".session-context-history"), "Older action cannot close the user's newer dialog");
  await closeModal(); await open();
  const late = holdNext(IPC.invoke.sessionGitContext); flushSync(() => window.dispatchEvent(new Event("focus")));
  check(surface() && !surface()!.hidden && history() && changes() && !surface()?.querySelector('[role="status"]'), "A pending refresh leaves the complete native snapshot visible");
  await until(() => !holds.has(IPC.invoke.sessionGitContext), "Session read is pending");
  select(empty); check(!surface() && !dialog(), "Switching closes context");
  press(trigger()); await until(() => surface()?.textContent?.includes(copy.empty), "New session resolves independently");
  late(ok(git)); await tick(); check(!branch() && !history() && surface()?.textContent?.includes(copy.empty), "Late session result is ignored");
  select(demo); await open(); press(branch());
  flushSync(() => useAppStore.setState({ selectingSessionId: empty })); const switching = reads().length;
  refreshPlugins(); await tick(); check(!dialog() && !trigger() && reads().length === switching, "Cold switch dismisses dialog and suspends reads");
  for (const id of ["remote:example", "native", "native-pi:legacy", "remote-project-session"]) {
    select(id); await tick(); check(!trigger() && !reads().some(c => c.input.sessionId === id), `No local context for ${id}`);
  }
  select(demo); await open(); press(branch());
  flushSync(() => useAppStore.setState({ page: "plugins" }));
  check(!trigger() && !dialog(), "Leaving chat unmounts even the modal portal");
}
Object.assign(window, { contextProbe: { begin, wide, gitNavigation, contributions, reviewAndDelegate, narrowBaseline, narrow: () => checkOpened(false), dismissal, ownership } });
