import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { Sidebar } from "../../src/components/Sidebar";
import { useAppStore } from "../../src/stores/app-store";
import "../../src/styles/globals.css";

async function renderSidebar() {
  await i18n.use(initReactI18next).init({
    lng: "en",
    resources: {
      en: {
        translation: {
          notifications: { justNow: "Just now" },
          nav: {
            recentSessions: "Recent sessions",
            pinnedSessions: "Pinned",
            hoverCardTemporarySpace: "Temporary",
            sessionActions: "Session actions",
          },
        },
      },
    },
  });

  const now = Date.now();
  const old = "2020-01-01T00:00:00.000Z";
  const projectA = "/fixture/PI-Desktop";
  const projectB = "/fixture/apps";
  const projectLong = "/fixture/extremely-long-enterprise-workspace-project-name";
  const calls: string[] = [];

  const sessions = [
    {
      id: "pinned-project",
      title: "Pinned task",
      projectPath: projectA,
      createdAt: old,
      updatedAt: new Date(now - 1_000).toISOString(),
    },
    {
      id: "pinned-temp",
      title: "Pinned temp",
      projectPath: null,
      createdAt: old,
      updatedAt: new Date(now - 2_000).toISOString(),
    },
    {
      id: "recent-long-title",
      title: "A deliberately long session title that must ellipsize before crowding its project label",
      projectPath: projectB,
      createdAt: old,
      updatedAt: new Date(now - 3_000).toISOString(),
    },
    {
      id: "recent-long-project",
      title: "Short title",
      projectPath: projectLong,
      createdAt: old,
      updatedAt: new Date(now - 4_000).toISOString(),
    },
    {
      id: "recent-temp",
      title: "Temporary task",
      projectPath: null,
      createdAt: old,
      updatedAt: new Date(now - 5_000).toISOString(),
    },
    {
      id: "project-dated",
      title: "Dated project task",
      projectPath: projectA,
      createdAt: old,
      updatedAt: old,
    },
  ];

  useAppStore.setState({
    page: "chat",
    sessions,
    openProjectPaths: [projectA, projectB, projectLong],
    sessionMeta: {
      "pinned-project": { pinned: true },
      "pinned-temp": { pinned: true },
    },
    projectMeta: {},
    projectCollapsed: {},
    sessionView: { sort: "recent", archived: false },
    settings: { sidebarSessionTime: true },
    prefetchSession: async () => {},
    selectSession: async (id) => { calls.push(id); },
  });

  const root = createRoot(document.getElementById("root")!);
  flushSync(() => root.render(
    <div className="app-shell">
      <div className="app-shell-body">
        <Sidebar
          sidebarWidth={280}
          sidebarToggleShortcut=""
          onToggleSidebar={() => {}}
          onNewTask={() => {}}
          onWidthChange={() => {}}
          onWidthCommit={() => {}}
          onResizeCollapse={() => {}}
        />
      </div>
    </div>,
  ));
  return { calls, checkSessionTimes: () => checkSessionTimes(projectA) };
}

async function checkSessionTimes(projectPath: string) {
  const toggle = (sidebarSessionTime: boolean) =>
    flushSync(() => useAppStore.setState({ settings: { sidebarSessionTime } }));
  toggle(false);
  const realNow = Date.now;
  const { setInterval, clearInterval } = window;
  let now = new Date(2026, 9, 16, 23, 59, 30).getTime();
  const minutes = new Map<number, () => void>();
  let id = 0;
  Date.now = () => now;
  window.setInterval = (fn: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay !== 60_000 || typeof fn !== "function") return setInterval(fn, delay, ...args);
    minutes.set(--id, () => fn(...args));
    return id;
  };
  window.clearInterval = (timer?: number) => {
    if (timer === undefined || !minutes.delete(timer)) clearInterval(timer);
  };
  try {
    const updates = [
      now - 30_000, now - 5 * 60_000, now - 2 * 3_600_000,
      ...[1, 7, 8].map((days) => new Date(2026, 9, 16 - days, 12).getTime()),
    ];
    const sessions = updates.map((ms, i) => ({
      id: "time-" + i, title: "Session " + i, projectPath,
      createdAt: new Date(ms).toISOString(), updatedAt: new Date(ms).toISOString(),
    }));
    flushSync(() => useAppStore.setState({ sessions, openProjectPaths: [projectPath] }));
    const labels = () => Array.from(document.querySelectorAll(
      ".sidebar-session-groups .thread-item-last-reply",
    ), (el) => el.textContent);
    toggle(true);
    await new Promise(requestAnimationFrame);
    const before = labels();
    now += 60_000;
    flushSync(() => minutes.forEach((tick) => tick()));
    const after = labels();
    toggle(false);
    return { before, after, hidden: labels(), activeTimers: minutes.size };
  } finally {
    Date.now = realNow;
    window.setInterval = setInterval;
    window.clearInterval = clearInterval;
  }
}

Object.assign(window, { sidebarProbe: renderSidebar() });
