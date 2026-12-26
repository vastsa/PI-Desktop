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
  return { calls };
}

Object.assign(window, { sidebarProbe: renderSidebar() });
