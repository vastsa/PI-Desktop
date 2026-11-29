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
const sessions = [
  session("parent", "Prepare release", 1), session("waiting", "Check keyboard navigation", 12),
  session("failed", "Review release notes", 11), session("failed2", "Verify links", 10),
  session("idle", "Check translations", 9), session("otherParent", "Meeting notes", 8, other),
  session("otherWorker", "Edit outline", 7, other), session("tempParent", "Quick research", 6, null),
  session("tempWorker", "Compare options", 5, null),
];
const ref = (sessionId) => ({ sessionId, title: sessions.find((s) => s.id === sessionId).title });
const group = (p, workers) => [
  { ...ref(p), status: "idle", createdSessions: workers.map(([id]) => ref(id)) },
  ...workers.map(([id, status]) => ({ ...ref(id), status, createdBySession: ref(p) })),
];
const list = { sessions: [
  ...group("parent", [["waiting", "waiting_permission"], ["failed", "failed"], ["failed2", "failed"], ["idle", "idle"]]),
  ...group("otherParent", [["otherWorker", "idle"]]), ...group("tempParent", [["tempWorker", "idle"]]),
] };
const scoped = { id: "fixture.team", enabled: true, sessionCollaborationSidebar: true, scope: { mode: "projects", projects: [project] } };
const ok = (data) => ({ ok: true, data });
let reads = 0, delayNext = false, rejectNext = false, finishRead;
window.piDesktop = {
  platform: document.documentElement.dataset.platform, channels: IPC, on: () => () => {},
  async invoke(channel, payload) {
    if (channel === IPC.invoke.sessionCollaborationList) {
      reads++;
      if (delayNext) {
        delayNext = false;
        await new Promise((resolve) => { finishRead = resolve; });
      }
      if (rejectNext) { rejectNext = false; throw new Error("Fixture list unavailable"); }
      return ok(list);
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
const frame = () => new Promise(requestAnimationFrame);
const settle = async () => { await frame(); await frame(); };
const check = (condition, msg) => { if (!condition) throw new Error(msg); };
async function waitFor(predicate, msg) {
  const deadline = performance.now() + 5000;
  while (!predicate()) { if (performance.now() > deadline) throw new Error(msg); await frame(); }
}
const set = (patch) => flushSync(() => useAppStore.setState(patch));
const click = (el) => { check(el, "Expected an actionable element"); flushSync(() => el.click()); };
const select = async (el, id) => {
  click(el);
  await waitFor(() => useAppStore.getState().activeSessionId === id && useAppStore.getState().messages[0]?.content === ref(id).title,
    "Did not open the durable transcript for " + id);
};
const refresh = () => set({ sessions: [...useAppStore.getState().sessions] });

async function flat() {
  await i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: catalogs.en } } });
  set({ sessions, openProjectPaths: [project, other], activeProjectPath: project, activeSessionId: null, page: "chat" });
  const root = createRoot($("#root"));
  flushSync(() => root.render(<div className="app-shell"><div className="app-shell-body">
    <Sidebar sidebarWidth={300} sidebarToggleShortcut="" onToggleSidebar={() => {}} onNewTask={() => {}}
      onWidthChange={() => {}} onWidthCommit={() => {}} onResizeCollapse={() => {}} />
  </div></div>));
  await settle();
  for (const plugin of [{ enabled: true }, { ...scoped, enabled: false }, { ...scoped, scope: { mode: "projects", projects: ["/elsewhere"] } }]) {
    set({ plugins: [plugin] }); await settle();
    check(reads === 0 && !creator("parent") && row("waiting", projectList()), "Absent, disabled or out-of-scope opt-in read or grouped rows");
  }
}

async function grouped() {
  set({ plugins: [scoped] });
  await waitFor(() => creator("parent", projectList()), "Opt-in did not group the project");
  check(!creator("otherParent") && !creator("tempParent"), "Grouping leaked into another scope");
  check(!row("parent", recent()) && row("waiting", recent()), "Recent lost a worker whose parent is beyond the page");
  const g = creator("parent", projectList());
  check(toggle().getAttribute("aria-expanded") === "false" && !row("waiting", projectList()) && !row("idle", projectList()), "Workers not folded");
  check(toggle().getAttribute("aria-label").includes("Prepare release") && toggle().innerText.includes("4"), "Missing creator/count in disclosure");
  check(g.innerText.includes("Failed: 2") && g.innerText.includes("Permission required: 1"), "Counts need visible status words");
  check(g.querySelectorAll(".sidebar-collaboration-shortcut").length === 3, "Not every affected worker has a shortcut");
  check(!toggle().closest("[data-sidebar-session-row]"), "Disclosure is nested in the navigation target");
}

async function interact() {
  // Electron sent Enter to the focused native disclosure.
  await waitFor(() => toggle().getAttribute("aria-expanded") === "true", "Keyboard did not expand the disclosure");
  const controlled = document.getElementById(toggle().getAttribute("aria-controls"));
  check(document.activeElement === toggle() && !useAppStore.getState().activeSessionId, "Disclosure selected a session or lost focus");
  check(controlled.querySelectorAll("[data-sidebar-session-row]").length === 4 && row("idle", controlled), "Incomplete expanded list");
  // A new live permission or rerun supersedes the last host snapshot without a read.
  set({ pendingPermissions: { idle: [{ requestId: "pending-idle" }] }, runningSessions: { failed: true } });
  const counts = document.getElementById(toggle().getAttribute("aria-describedby"));
  check(counts.innerText.includes("Failed: 1") && counts.innerText.includes("Permission required: 2"), "Stale counts on live activity");
  set({ pendingPermissions: {}, runningSessions: {} });
  click(toggle());
  const shortcut = (name) => [...creator("parent", projectList()).querySelectorAll(".sidebar-collaboration-shortcut")]
    .find((el) => el.getAttribute("aria-label").includes(name));
  await select(shortcut("Check keyboard navigation"), "waiting");
  check(toggle().getAttribute("aria-expanded") === "true" && $("[aria-current=page]", row("waiting", projectList())), "Selected worker not revealed");
  click(toggle()); await select(shortcut("Verify links"), "failed2");
  await select($(".thread-item-main", row("parent", projectList())), "parent");
  // A project page boundary does not hide the worker when the parent is off-page.
  const fillers = Array.from({ length: 6 }, (_, i) => session(`older-${i}`, `Audit ${i}`, 2));
  set({ sessions: [...sessions, ...fillers] });
  check(!creator("parent", projectList()) && row("waiting", projectList()), "Off-page project creator swallowed workers");
  click($(".sidebar-load-more", projectList()));
  await waitFor(() => creator("parent", projectList()), "Loading project history did not restore the group");
  set({ sessions });
  click($("[data-action=recent-sessions-load-more]", recent()));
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
  set({ plugins: [scoped] });
  await waitFor(() => creator("parent") && !creator("tempParent") && !creator("otherParent"), "Reduced scope kept foreign groups");
  rejectNext = true; refresh(); await waitFor(() => !creator("parent"), "A failed read kept stale groups");
  refresh(); await waitFor(() => creator("parent"), "Catalog refresh did not recover grouping");
  delayNext = true; refresh(); await waitFor(() => finishRead, "Expected a pending refresh");
  const beforeDisable = reads;
  set({ plugins: [] }); finishRead(); await settle(); refresh(); await settle();
  check(reads === beforeDisable && !creator("parent") && row("idle", projectList()), "An old reply regrouped disabled rows or disabling issued a read");
  check($("[aria-current=page]", row("parent", projectList())), "Disabling grouping lost the selected session");

  set({ settings: { sidebarModules: { sessions: false } } });
  click($("[data-action=toggle-project-collapse]", projectList()));
  set({ plugins: [scoped] }); await settle();
  check(reads === beforeDisable, "Inert project rows triggered a scoped read with Recent hidden");
}
window.sidebarCollaborationProbe = { flat, grouped, focusToggle: () => toggle().focus(), interact };
