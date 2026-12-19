import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { Sidebar } from "../../src/components/Sidebar";
import { useAppStore } from "../../src/stores/app-store";
import "../../src/styles/globals.css";

const project = "/studio", other = "/notes";
const session = (id, title, minute, projectPath = project) => {
  const at = new Date(Date.UTC(2026, 0, 1, 12, minute)).toISOString();
  return { id, title, projectPath, createdAt: at, updatedAt: at, messageCount: 1, mode: "agent", providerId: "fixture", modelId: "fixture" };
};
const moreWorkers = Array.from({ length: 19 }, (_, index) => session(`worker-${index + 5}`, `Worker ${index + 5}`, index - 40));
const sessions = [
  session("parent", "Prepare release", 1), session("waiting", "Check keyboard navigation", 12),
  session("failed", "Review release notes", 11), session("failed2", "Verify links", 10),
  session("idle", "Check translations", 9), session("otherParent", "Meeting notes", 8, other),
  session("otherWorker", "Edit outline", 7, other), session("tempParent", "Quick research", 6, null),
  session("tempWorker", "Compare options", 5, null),
  ...moreWorkers,
];
const ref = (sessionId) => ({ sessionId, title: sessions.find((s) => s.id === sessionId).title });
const group = (p, workers) => [
  { ...ref(p), status: "idle", createdSessions: workers.map(([id]) => ref(id)) },
  ...workers.map(([id, status]) => ({ ...ref(id), status, createdBySession: ref(p) })),
];
const list = { sessions: [
  ...group("parent", [["waiting", "waiting_permission"], ["failed", "failed"], ["failed2", "failed"], ["idle", "idle"],
    ...moreWorkers.map(({ id }) => [id, "idle"])]),
  ...group("otherParent", [["otherWorker", "idle"]]), ...group("tempParent", [["tempWorker", "idle"]]),
] };
const scoped = { id: "fixture.team", enabled: true, sessionCollaborationSidebar: true, scope: { mode: "projects", projects: [project] } };
const ok = (data) => ({ ok: true, data });
let reads = 0, delayNext = false, rejectNext = false, finishRead;
const listeners = new Set();
window.piDesktop = {
  platform: document.documentElement.dataset.platform, channels: IPC,
  on(channel, listener) {
    if (channel === IPC.event.sessionsChanged) listeners.add(listener);
    return () => listeners.delete(listener);
  },
  async invoke(channel, payload) {
    if (channel === IPC.invoke.sessionCollaborationList) {
      reads++;
      if (delayNext) {
        delayNext = false;
        await new Promise((resolve) => { finishRead = resolve; });
      }
      if (rejectNext) { rejectNext = false; throw new Error("Fixture list unavailable"); }
      return ok(structuredClone(list));
    }
    if (channel === IPC.invoke.sessionGet) {
      const s = sessions.find((item) => item.id === payload.id);
      return ok({ session: { ...s, messages: [{ id: "msg-" + s.id, role: "user", content: s.title, createdAt: s.createdAt }] } });
    }
    if (channel === IPC.invoke.plansPending) return ok({ plans: [] });
    if (channel === IPC.invoke.pendingInteractive) return ok({ permissions: [], asks: [] });
    throw new Error("Unexpected fixture IPC: " + channel);
  },
};

const $ = (selector, root = document) => root.querySelector(selector);
const projectList = () => $(`[data-sidebar-project-group="${project}"]`);
const recent = () => $('[data-sidebar-session-section="temporary"]');
const row = (id, list) => $(`[data-sidebar-session-row="${id}"]`, list);
const creator = (id, list) => $(`[data-collaboration-group="${id}"]`, list);
const toggle = (list = projectList()) => $('.sidebar-collaboration-toggle', creator("parent", list));
const parentRow = () => row("parent", projectList());
const main = (r) => $(".thread-item-main", r);
const more = (r = parentRow()) => $('[data-action="session-menu"]', r);
const count = (status) => $(`button[data-attention="${status}"]`, parentRow());
const picker = () => $('.sidebar-collaboration-picker[role="menu"]');
const isExpanded = () => toggle().getAttribute("aria-expanded") === "true";
const selected = () => useAppStore.getState().activeSessionId;
const frame = () => new Promise(requestAnimationFrame);
const settle = async () => { await frame(); await frame(); };
const check = (condition, msg) => { if (!condition) throw new Error(msg); };
async function waitFor(predicate, msg) {
  const deadline = performance.now() + 5000;
  while (!predicate()) { if (performance.now() > deadline) throw new Error(msg); await frame(); }
}
const set = (patch) => flushSync(() => useAppStore.setState(patch));
const click = (el) => { check(el, "Expected an actionable element"); flushSync(() => el.click()); };
const opened = (id) => waitFor(() => selected() === id && useAppStore.getState().messages[0]?.content === ref(id).title,
  "Did not open the durable transcript for " + id);
const marker = (r) => getComputedStyle(main(r), "::before");
function checkOrdinary(r) {
  check(r && r.querySelectorAll("button").length === 2 && main(r) && more(r), "Flat rows must only have their normal actions");
  check(marker(r).content === "none", "Ordinary row has a creator marker");
}
const refresh = (reason = "session.collaboration") => listeners.forEach(listener => listener({ reason }));

async function flat() {
  await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: catalogs.en } } });
  set({ sessions, openProjectPaths: [project, other], activeProjectPath: project, activeSessionId: null, page: "chat" });
  const root = createRoot($("#root"));
  flushSync(() => root.render(<div className="app-shell"><div className="app-shell-body">
    <Sidebar sidebarWidth={300} sidebarToggleShortcut="" onToggleSidebar={() => {}} onNewTask={() => {}}
      onWidthChange={() => {}} onWidthCommit={() => {}} onResizeCollapse={() => {}} />
  </div></div>));
  await settle();
  checkOrdinary(parentRow()); checkOrdinary(row("waiting", projectList()));
  for (const plugin of [{ enabled: true }, { ...scoped, enabled: false }, { ...scoped, scope: { mode: "projects", projects: ["/elsewhere"] } }]) {
    set({ plugins: [plugin] }); await settle();
    check(reads === 0 && !creator("parent") && row("waiting", projectList()), "Absent, disabled or out-of-scope opt-in read or grouped rows");
    checkOrdinary(parentRow()); checkOrdinary(row("waiting", projectList()));
  }
}

async function grouped() {
  set({ plugins: [scoped] });
  await waitFor(() => creator("parent", projectList()), "Opt-in did not group the project");
  const initialReads = reads;
  set({ sessions: sessions.map(session => ({ ...session, updatedAt: new Date().toISOString() })) });
  refresh("plugin.session.rename");
  set({ sessions });
  set({ runningSessions: { otherWorker: true } });
  set({ runningSessions: {} });
  await settle();
  check(reads === initialReads, "Ordinary catalog updates must not refetch collaboration data");
  const worker = list.sessions.find(item => item.sessionId === "failed");
  set({ runningSessions: { failed: true } });
  worker.status = "completed";
  set({ runningSessions: {} });
  await waitFor(() => count("failed")?.textContent === "1", "A settled worker kept its old failure");
  worker.status = "failed";
  refresh();
  await waitFor(() => count("failed")?.textContent === "2", "Collaboration status without a session edit was lost");
  check(!creator("otherParent") && !creator("tempParent"), "Grouping leaked into another scope");
  check(creator("parent", recent()) && !row("waiting", recent()), "Recent must group the full eligible family before paging");
  const g = creator("parent", projectList()), parent = parentRow(), disclosure = toggle();
  check(!isExpanded() && !row("waiting", projectList()) && !row("idle", projectList()), "Workers not folded");
  check(more().nextElementSibling === disclosure && !disclosure.closest(".thread-item-main"), "More and disclosure must be sibling buttons inside the creator row");
  const rect = disclosure.getBoundingClientRect(), moreRect = more().getBoundingClientRect();
  check(rect.left >= moreRect.right && rect.top === moreRect.top, "Chevron must be right of More on the same line");
  check(g.offsetHeight === parent.offsetHeight && parent.offsetHeight === row("otherParent", recent()).offsetHeight, "Folded family uses one ordinary row");
  const disclosureLabel = disclosure.getAttribute("aria-label");
  check(!g.innerText.includes("Created sessions") && !disclosure.textContent && disclosureLabel.includes("Prepare release")
    && disclosureLabel.includes("Created sessions (23)"), "Creator/count belong to the disclosure's accessible name only");
  check(g.querySelectorAll("button").length === 5 && !document.getElementById(disclosure.getAttribute("aria-controls")).querySelector("button"), "Folded group has extra worker shortcuts");
  check(count("failed").textContent === "2" && count("failed").getAttribute("aria-label").includes("Failed: 2") && count("failed").getAttribute("aria-haspopup") === "menu", "Missing compact, labeled failure picker");
  check(count("permission").textContent === "1" && count("permission").getAttribute("aria-label").includes("Permission required: 1") && !count("permission").hasAttribute("aria-haspopup"), "Single permission count should directly open its worker");
  const running = (list) => Boolean($(".thread-item-status.running", row("parent", list)));
  set({ runningSessions: { "worker-23": true, idle: true } });
  check(running(projectList()) && running(recent()) && !isExpanded(), "Running workers mark the folded parent in both lists");
  check(parent.draggable && !useAppStore.getState().runningSessions.parent, "Aggregate activity does not turn the parent into a running session");
  set({ runningSessions: { "worker-23": true } });
  check(running(projectList()), "The parent stays running until the last worker ends");
  set({ runningSessions: {} });
  check(!running(projectList()) && !running(recent()), "The parent's running status clears when the last worker ends");
}

async function moreOpened() {
  await waitFor(() => document.activeElement.closest('.sidebar-row-menu[role="menu"]'), "More did not focus its real row menu");
  check(more().getAttribute("aria-expanded") === "true" && !isExpanded() && !selected(), "More changed expansion or navigated");
}

async function expanded() {
  await waitFor(isExpanded, "Keyboard did not expand the disclosure");
  const controlled = document.getElementById(toggle().getAttribute("aria-controls"));
  check(document.activeElement === toggle() && !selected(), "Disclosure selected a session or lost focus");
  check(controlled.querySelectorAll(":scope > [data-sidebar-session-row]").length === 23 && row("worker-23", controlled), "All 23 workers, including the oldest, nest once");
  const child = row("idle", controlled), parentTitle = $(".thread-item-title", parentRow()).getBoundingClientRect();
  const indent = $(".thread-item-title", child).getBoundingClientRect().left - parentTitle.left;
  check(indent > 0 && indent <= 20 && marker(child).content === '\"\"' && marker(child).borderInlineStartStyle === "solid" && marker(child).borderBottomStyle === "solid", "Children must have just one decorative elbow indent");
  check(main(child).innerText === ref("idle").title && marker(parentRow()).content === "none", "Child repeats its creator, or parent carries a child marker");
  const rows = [...controlled.children];
  const pitch = rows[1].getBoundingClientRect().top - rows[0].getBoundingClientRect().top;
  const seventh = rows[6].getBoundingClientRect();
  const clip = controlled.getBoundingClientRect();
  check(Math.abs(clip.bottom - seventh.top - seventh.height / 2) < 1 && controlled.scrollHeight > controlled.clientHeight,
    `The seventh worker is half visible at the 6.5-row limit (${pitch}px pitch)`);
  controlled.scrollTop = controlled.scrollHeight;
  check(controlled.scrollTop > 0 && rows.at(-1).getBoundingClientRect().bottom <= clip.bottom + 1, "The last worker is reachable inside the list");
  controlled.scrollTop = 0;
  // A live permission or rerun supersedes the last host snapshot without a read.
  const before = reads;
  set({ pendingPermissions: { idle: [{ requestId: "pending-idle" }] }, runningSessions: { failed: true } });
  check(count("failed").textContent === "1" && count("permission").textContent === "2" && reads === before, "Stale counts on live activity");
  check($(".thread-item-status.running", parentRow()), "A running child marks the expanded parent even when another child is waiting");
  set({ pendingPermissions: {}, runningSessions: {} });
}

async function collapsed() {
  await waitFor(() => !isExpanded(), "Space did not collapse the group");
  check(document.activeElement === toggle() && !selected(), "Folding changed focus or selected the creator");
  count("permission").focus();
}

async function singleOpened() {
  await opened("waiting");
  check(isExpanded() && $("[aria-current=page]", row("waiting", projectList())) && !picker(), "Single count did not directly reveal its worker");
  click(toggle()); count("failed").focus();
}

async function pickerOpened() {
  await waitFor(() => picker() && document.activeElement === $('[role="menuitem"]', picker()), "Failure picker did not focus its first option");
  const names = [...picker().querySelectorAll('[role="menuitem"]')].map((item) => item.innerText);
  check(names.join(",") === [ref("failed").title, ref("failed2").title].join(","), "Picker must only list the matching workers");
  check(!isExpanded() && selected() === "waiting", "Choosing among workers should not select the creator or expand its group");
}

async function multipleOpened() {
  await opened("failed2");
  check(!picker() && isExpanded() && $("[aria-current=page]", row("failed2", projectList())), "Choosing a worker did not reveal its row");
  main(parentRow()).focus();
}

async function interact() {
  await opened("parent");
  check(isExpanded(), "Opening the creator should reveal the group, not toggle it");
  click(toggle());
  click(count("permission")); await opened("waiting");
  check(isExpanded() && $("[aria-current=page]", row("waiting", projectList())), "Clicking a single attention count must open and reveal its worker");
  click(toggle()); click(count("failed"));
  const options = picker(); await waitFor(() => options, "Clicking the failure count did not open its picker");
  click(options.querySelector('[aria-label*="Verify links"]')); await opened("failed2");
  check(!picker() && isExpanded() && $("[aria-current=page]", row("failed2", projectList())), "Clicking a picker option did not open its worker");
  click(main(parentRow())); await opened("parent");
  const workers = row("worker-5", projectList()).parentElement;
  const lateWorker = row("worker-5", workers);
  workers.scrollTop = 0;
  check(lateWorker.getBoundingClientRect().top >= workers.getBoundingClientRect().bottom, "A late worker starts below the viewport");
  await useAppStore.getState().selectSession("worker-5"); await opened("worker-5");
  check(workers.scrollTop > 0 && lateWorker.getBoundingClientRect().bottom <= workers.getBoundingClientRect().bottom + 1,
    "Selecting a worker from outside the list reveals it without focusing or scrolling the sidebar");
  click(main(parentRow())); await opened("parent");
  const fillers = Array.from({ length: 15 }, (_, i) => session(`older-${i}`, `Audit ${i}`, -i - 10));
  set({ sessions: [...sessions, ...fillers] });
  for (const list of [projectList(), recent()]) {
    const visible = [...list.querySelectorAll('[data-sidebar-session-row]')];
    check(visible.filter(r => !r.closest('.sidebar-collaboration-workers')).length === 10, "Page contains 9 other roots plus this creator");
    check(visible.filter(r => r.closest('.sidebar-collaboration-workers')).length === 23, "All 23 workers accompany the parent outside the quota");
  }
  click($(".sidebar-load-more", projectList()));
  click($("[data-action=recent-sessions-load-more]", recent()));
  check(projectList().querySelectorAll('[data-sidebar-session-row]').length === 39, "Project loads remaining roots, without duplicating their children");
  check(recent().querySelectorAll('[data-sidebar-session-row]').length === 43, "Recent loads remaining roots, without duplicating children");
  set({ sessions });
  const recentGroup = creator("parent", recent());
  check(recentGroup && toggle(recent()).getAttribute("aria-expanded") === "true", "Loading the parent in Recent lost the active group");
  check(toggle(recent()).getAttribute("aria-controls") !== toggle().getAttribute("aria-controls"), "Lists share a disclosure target");
  for (const list of [recent(), projectList()]) check(list.querySelectorAll('[data-sidebar-session-row="waiting"]').length === 1, "Worker duplicated within a list");

  // Pin the parent from its actual row menu, then unpin from the global shortcut.
  const pin = async (from) => {
    click($("[data-action=session-menu]", row("parent", from)));
    click($("[data-action=toggle-session-pin]")); await settle();
  };
  await pin(projectList());
  check(!creator("parent") && row("waiting", projectList()) && row("waiting", recent()), "Pinning the parent swallowed a worker");
  check(document.querySelectorAll('[data-sidebar-session-row="parent"]').length === 1, "Pin is duplicated");
  await pin($('[data-sidebar-session-section="pinned"]'));
  await waitFor(() => creator("parent", projectList()), "Unpinned parent did not return");

  // With Recent hidden, a folded worker is not in a Shift-click range in Projects.
  set({ settings: { sidebarModules: { sessions: false } } });
  click(toggle());
  const modifiedClick = (el, modifier) => flushSync(() => el.dispatchEvent(new MouseEvent("click", { bubbles: true, [modifier]: true })));
  modifiedClick($(".thread-item-main", row("parent", projectList())), "ctrlKey");
  modifiedClick($(".thread-item-main", row("otherWorker")), "shiftKey");
  check(row("otherWorker").classList.contains("selected"), "Range did not reach its visible end");
  click(toggle());
  check(!row("idle", projectList()).classList.contains("selected"), "Range selected a folded worker");
  set({ settings: {} });

  set({ plugins: [{ ...scoped, scope: { mode: "global", projects: [] } }] });
  await waitFor(() => creator("otherParent") && creator("tempParent", recent()), "Global opt-in did not reach temporary/second project rows");
  const quiet = creator("otherParent", $(`[data-sidebar-project-group="${other}"]`));
  check(quiet.offsetHeight === row("otherParent", quiet).offsetHeight && quiet.querySelectorAll("button").length === 3 && !$("[data-attention]", quiet), "Idle group added a summary row, a status count or a hidden worker button");
  set({ plugins: [scoped] });
  await waitFor(() => creator("parent") && !creator("tempParent") && !creator("otherParent"), "Reduced scope kept foreign groups");
  rejectNext = true; refresh(); await waitFor(() => !creator("parent"), "A failed read kept stale groups");
  refresh(); await waitFor(() => creator("parent"), "Catalog refresh did not recover grouping");
  delayNext = true; refresh(); await waitFor(() => finishRead, "Expected a pending refresh");
  click(count("failed")); await waitFor(picker, "Expected an open picker before unload");
  const beforeDisable = reads;
  set({ plugins: [] }); finishRead(); await settle(); refresh(); await settle();
  check(listeners.size === 0, "Disabled collaboration left an event subscription behind");
  check(reads === beforeDisable && !creator("parent") && row("idle", projectList()), "An old reply regrouped disabled rows or disabling issued a read");
  check(!picker() && !$(".sidebar-collaboration-toggle"), "Unload left orphaned controls");
  checkOrdinary(parentRow()); checkOrdinary(row("waiting", projectList()));
  check($("[aria-current=page]", row("parent", projectList())), "Disabling grouping lost the selected session");

  set({ settings: { sidebarModules: { sessions: false } } });
  click($("[data-action=toggle-project-collapse]", projectList()));
  set({ plugins: [scoped] }); await settle();
  check(reads === beforeDisable, "Inert project rows triggered a scoped read with Recent hidden");
}
async function deleteFeedback() {
  let release;
  const calls = [];
  set({
    plugins: [], settings: {}, activeSessionId: null,
    async deleteSession(id) {
      calls.push(id);
      await new Promise((resolve) => { release = resolve; });
      set({ sessions: useAppStore.getState().sessions.filter((s) => s.id !== id) });
    },
  });
  flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
  const pending = () => row("otherWorker");
  await waitFor(pending, "The fixture session is missing");
  click(more(pending()));
  const danger = () => $("[data-submenu-trigger=session-danger]");
  await waitFor(danger, "The session menu did not open its Danger zone");
  click(danger());
  const deleteEntry = () => $("[data-action=delete-session]");
  await waitFor(deleteEntry, "The session menu did not reveal Delete");
  click(deleteEntry());
  click(deleteEntry());
  await waitFor(() => more(pending()).getAttribute("aria-disabled") === "true", "Delete did not disable the session menu");
  check(pending().textContent.includes("Deleting Edit outline"), "The pending row has no deleting label");
  click(more(pending()));
  flushSync(() => pending().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
  check(calls.length === 1 && !deleteEntry(), "The pending row reopened its delete action");
  release();
  await waitFor(() => !pending(), "The row survived the successful deletion");
}

window.sidebarCollaborationProbe = {
  flat, grouped, expanded, collapsed, singleOpened, pickerOpened, multipleOpened, interact, deleteFeedback,
  focusMore: () => more().focus(), moreOpened,
  moreClosed: () => waitFor(() => !$('.sidebar-row-menu') && document.activeElement === more(), "Escape did not return to More"),
  onChevron: () => waitFor(() => document.activeElement === toggle(), "Tab from More must focus the disclosure"),
  pickerClosed: () => waitFor(() => !picker() && document.activeElement === count("failed"), "Escape did not return to the status count"),
  secondOption: () => waitFor(() => document.activeElement === picker()?.querySelectorAll('[role="menuitem"]')[1], "ArrowDown did not focus the second failed worker"),
};
