/**
 * Desktop's Settings pages for a paired browser, served at `/settings.html`.
 * The components are the Desktop ones; only the bridge differs.
 */
import "./lan-uuid";
import { StrictMode, Suspense, lazy, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next, useTranslation } from "react-i18next";
import { flattenCatalog } from "@pi-desktop/i18n/locale-info";
import { en } from "@pi-desktop/i18n/locales/en";
import { IPC, type UpdateState } from "@pi-desktop/shared";
import { connect } from "../../webui/racp";
import { ToastHost } from "../components/Toast";
import { Button } from "../components/ui";
import { RemoteFolderDialog } from "../components/remote/RemoteFolderDialog";
import { ComputerUseIndicator } from "../features/computer-use/ComputerUseIndicator";
import { ErrorBoundary } from "../features/app/chrome";
import { SettingsPage } from "../features/settings/SettingsPage";
import { api, settingsWritePayload } from "../lib/api";
import { initLanguageSync } from "../lib/app-language";
import type { SettingsTabId } from "../lib/settings-search";
import { lanEn, lanZh } from "../locales/lan";
import { remoteEn, remoteZh } from "../locales/remote";
import { useAppStore } from "../stores/app-store";
import { ProjectsPanel } from "./ProjectsPanel";
import { createRacpBridge } from "./racp-bridge";
import "../styles/globals.css";
import "./settings.css";

// Pages of their own: Settings does not wait for their code.
const PluginsPage = lazy(async () => ({ default: (await import("../pages/PluginsPage")).PluginsPage }));
const ScheduledPage = lazy(async () => ({ default: (await import("../pages/ScheduledPage")).ScheduledPage }));
const VoicePage = lazy(async () => ({ default: (await import("./VoicePage")).VoicePage }));

/** Pages whose operations a paired owner can use; more follow with their operations. */
const TABS: readonly SettingsTabId[] = ["agent", "chat", "behavior", "instructions", "skills", "mcp", "subagents", "projects", "system", "sync", "remoteHosts", "about"];
const REFRESH_GAP_MS = 300;
const openedFromChat = location.hash === "#from-chat";

function followSystemTheme() {
  const light = window.matchMedia("(prefers-color-scheme: light)");
  const apply = () => { document.documentElement.dataset.theme = light.matches ? "light" : "dark"; };
  light.addEventListener("change", apply);
  apply();
}

const pickFile = (accept: string) => new Promise<File | null>((resolve) => {
  const input = Object.assign(document.createElement("input"), { type: "file", accept });
  input.addEventListener("change", () => resolve(input.files?.[0] ?? null));
  input.addEventListener("cancel", () => resolve(null));
  input.click();
});

/** Set while the page is shown: asks for a folder on the computer. */
let askFolder: ((answer: (path: string | null) => void) => void) | null = null;
const pickFolder = () => new Promise<string | null>((resolve) => (askFolder ? askFolder(resolve) : resolve(null)));

/** Pages beside Settings, as on Desktop, by their hash. */
const readPage = () => (/^#voice(=|$)/.test(location.hash) ? "voice" : location.hash === "#plugins" ? "plugins" : location.hash === "#scheduled" ? "scheduled" : "settings");

/** The conversation a call works for: `#voice=<session>`. */
const voiceSession = () => decodeURIComponent(location.hash.split("=")[1] ?? "") || undefined;

function Shell({ state, interrupt }: { state: "loading" | "ready" | "offline" | "denied"; interrupt(sessionId: string): Promise<void> }) {
  const { t } = useTranslation();
  const tab = useAppStore((store) => store.settingsTab);
  const [page, setPage] = useState(readPage);
  useEffect(() => {
    const follow = () => setPage(readPage());
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  const [choosing, setChoosing] = useState<((path: string | null) => void) | null>(null);
  useEffect(() => {
    askFolder = (answer) => setChoosing(() => answer);
    return () => { askFolder = null; };
  }, []);
  const chosen = (path: string | null) => { choosing?.(path); setChoosing(null); };
  // On a phone the destinations are a row that scrolls sideways.
  useEffect(() => {
    document.querySelector(".settings-nav-item.active")?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [tab, state, page]);
  return (
    <div className="webui-settings">
      <header className="webui-settings-bar">
        <a className="webui-settings-back" href="/" onClick={() => { if (openedFromChat) window.close(); }}>{t("lan:web.back")}</a>
        {state === "denied" || page === "voice" ? null : (
          <nav className="webui-settings-pages" aria-label={t("settings.title")}>
            <a href="#settings" aria-current={page === "settings" ? "page" : undefined}>{t("settings.title")}</a>
            <a href="#plugins" aria-current={page === "plugins" ? "page" : undefined}>{t("plugins.title")}</a>
            <a href="#scheduled" aria-current={page === "scheduled" ? "page" : undefined}>{t("scheduled.title")}</a>
          </nav>
        )}
        {state === "offline" ? <span role="status">{t("lan:web.offline")}</span> : null}
      </header>
      {state === "ready" ? <ComputerUseIndicator sessionId={undefined} abort={interrupt} /> : null}
      {state === "denied" ? (
        <div className="webui-settings-notice" role="alert">
          <p>{t("lan:web.ownerOnly")}</p>
          <Button variant="secondary" onClick={() => location.assign("/")}>{t("lan:web.back")}</Button>
        </div>
      ) : state === "loading" ? <div className="webui-settings-notice" role="status">{t("common.loading")}</div> : <ErrorBoundary key={page}><Suspense fallback={<div className="webui-settings-notice" role="status">{t("common.loading")}</div>}>{page === "plugins" ? <PluginsPage /> : page === "scheduled" ? <ScheduledPage /> : page === "voice" ? <VoicePage sessionId={voiceSession()} /> : <SettingsPage tabs={TABS} projects={<ProjectsPanel />} />}</Suspense></ErrorBoundary>}
      {choosing ? <RemoteFolderDialog hostKey="" hostLabel={t("project.createComputer")} initialPath="" onChoose={chosen} onClose={() => chosen(null)} /> : null}
      <ToastHost />
    </div>
  );
}

/**
 * The shared store reads every conversation with the services. No page here
 * shows that list from the store, and it can hold thousands.
 */
let catalogRead = 0;
async function refreshProviders(): Promise<void> {
  const mine = ++catalogRead;
  const [{ providers }, settings] = await Promise.all([api.listProviders(), api.getSettings()]);
  if (mine === catalogRead) useAppStore.setState({ providers, providerModels: {}, liveContextWindows: {}, settings });
}

async function start() {
  followSystemTheme();
  await i18n.use(initReactI18next).init({
    lng: "en", fallbackLng: "en", interpolation: { escapeValue: false },
    resources: {
      en: { remote: remoteEn, lan: lanEn, translation: flattenCatalog(en as unknown as Record<string, unknown>) },
      "zh-CN": { remote: remoteZh, lan: lanZh }, "zh-TW": { remote: remoteZh, lan: lanZh },
    },
  });
  // A signed-out browser belongs on the pairing page.
  const session = await fetch("/session", { credentials: "same-origin" }).catch(() => null);
  if (session?.status === 401) return location.replace("/");

  let timer: number | undefined;
  const refresh = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void useAppStore.getState().refreshProviders().catch(() => undefined), REFRESH_GAP_MS);
  };
  const root = createRoot(document.getElementById("root")!);
  let ready = false;
  let restarting = false;
  let lost = false;
  let failed = false;
  const interrupt = async (sessionId: string) => {
    const { activeTurnId } = await link.call("session/conversation", { sessionId });
    if (activeTurnId) await link.call("turn/interrupt", { turnId: activeTurnId });
  };
  const render = (state: Parameters<typeof Shell>[0]["state"]) => root.render(<StrictMode><Shell state={state} interrupt={interrupt} /></StrictMode>);
  const link = connect({
    onChange: ({ topic, sessionId }) => {
      if (!sessionId) host.hostChanged(topic);
      if (!sessionId && (!topic || topic === "plugin")) void useAppStore.getState().refreshPlugins().catch(() => undefined);
      if (topic === "setting" || topic === "provider" || (!topic && !sessionId)) refresh();
    },
    onState: (state) => {
      if (state !== "connected") lost = true;
      // The Host is back from a restart this page asked for, or was away when the page opened.
      else if (failed || (restarting && lost)) return location.reload();
      if (ready) render(state === "connected" ? "ready" : "offline");
    },
  });
  const host = createRacpBridge({
    call: link.call,
    pickFolder,
    async uploadPicked(accept) {
      const file = await pickFile(accept);
      if (!file) return null;
      useAppStore.getState().showToast(i18n.t("lan:web.uploading", { name: file.name }), { variant: "info" });
      return link.uploadToHost(file);
    },
    restarting: () => { restarting = true; lost = false; },
    signInHint: () => i18n.t("lan:web.signIn"),
    // Compared with what Desktop's own save would write for the same snapshot.
    savedSettings: () => { const { settings } = useAppStore.getState(); return settings && settingsWritePayload(settings); },
  });
  window.piDesktop = host.bridge;
  render("loading");
  await link.open().catch((error: unknown) => { failed = true; throw error; });
  if (!link.supports("setting/set")) return render("denied");
  useAppStore.setState({
    settingsTab: TABS[0], ready: true, refreshProviders,
    // A call may move to another conversation; this page only has to follow it.
    selectSession: async (sessionId: string) => { useAppStore.setState({ activeSessionId: sessionId }); },
  });
  void window.piDesktop.invoke<UpdateState>(IPC.invoke.updatesGetState).then((update) => {
    if (update.ok) useAppStore.setState({ version: { name: "PI-Desktop", version: update.data.currentVersion, protocolVersion: 0, platform: "", arch: "" } });
  });
  await Promise.all([refreshProviders().then(initLanguageSync), useAppStore.getState().refreshPlugins()]);
  ready = true;
  render("ready");
}

void start().catch((error: unknown) => {
  console.error("Settings failed to start", error);
  const notice = document.createElement("p");
  notice.className = "webui-settings-notice";
  notice.setAttribute("role", "alert");
  notice.textContent = i18n.t("lan:web.failed");
  document.getElementById("root")?.replaceChildren(notice);
});
