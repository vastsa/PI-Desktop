import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { IPC } from "@pi-desktop/shared";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { Markdown } from "../../apps/desktop/src/components/Markdown";
import { FilesTab } from "../../apps/desktop/src/components/workpanel/FilesTab";
import { LinkifiedText, FileRefChip } from "../../apps/desktop/src/features/chat/transcript/shared";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { FILE_MANAGER_LOCATION_PREFIX } from "../../apps/desktop/src/lib/file-manager-location";
import { useOpenChatFileRef } from "../../apps/desktop/src/hooks/use-preview-target";

function AttachmentFixture() {
  const open = useOpenChatFileRef();
  return <FileRefChip name="attachment.txt" path={`attachments/${"a".repeat(64)}`} mimeType="text/plain" onOpen={open} />;
}

const targetPath = "src/ProductCatalogService.java";
const windowsScratch = String.raw`C:\Users\Alice\.pi-desktop\scratch\fixture-session\report.md`;
const targetLine = 311;
const content = Array.from({ length: 360 }, (_, index) => `// line ${index + 1}`).join("\n");
const readPaths: string[] = [];
const pluginEnableCalls: string[] = [];
let views: Array<{ pluginId: string; viewId: string }> = [];
let plugin = { id: "pi.file-manager", version: "0.14.0-pi.2", bundled: true, enabled: false,
  permissions: ["ui.view", "fs.read"], scope: { mode: "global", projects: [] as string[] } };
let pauseResolve: (() => void) | undefined;

window.piDesktop = {
  platform: "darwin", channels: IPC, on: () => () => {},
  async invoke(channel, ...args) {
    const input = args[0] as Record<string, unknown> | undefined;
    if (channel === IPC.invoke.fsResolveRef) {
      const ref = String(input?.ref ?? "");
      if (ref === "late.java") await new Promise<void>((resolve) => { pauseResolve = resolve; });
      const absolute = ref.startsWith("/") || ref === windowsScratch;
      const external = absolute || ref.startsWith("attachments/");
      const absolutePath = external ? absolute ? ref : `/scratch/${ref}` : `/workspace/${ref}`;
      return { ok: true, data: { match: { root: external ? "scratch" : "workspace", relativePath: ref,
        absolutePath, matchedBy: "exact-relative", sessionScratch: external,
        ...(!external ? { projectRoot: { path: "/workspace", name: "Fixture", primary: true } } : {}) } } };
    }
    if (channel === IPC.invoke.pluginViews) return { ok: true, data: views };
    if (channel === IPC.invoke.pluginList) return { ok: true, data: { plugins: [plugin] } };
    if (channel === IPC.invoke.pluginEnable) {
      pluginEnableCalls.push(String(args[0]));
      plugin = { ...plugin, enabled: true };
      views = [{ pluginId: plugin.id, viewId: "manager" }];
      return { ok: true, data: undefined };
    }
    if (channel === IPC.invoke.fsList) return { ok: true, data: { entries: [] } };
    if (channel === IPC.invoke.fsRead) {
      readPaths.push(String(input?.path));
      return { ok: true, data: { kind: "text", content, size: content.length } };
    }
    throw new Error(`Unexpected file viewer IPC: ${channel}`);
  },
};
useAppStore.setState({ workspace: { path: "/workspace", name: "Fixture" }, activeSessionId: "fixture-session",
  pluginViews: [], workPanelOpen: false, workPanelTabs: [], activeWorkPanelTabId: null, workPanelFileRequest: null });

const i18n = createInstance();
void i18n.use(initReactI18next).init({ lng: "en", fallbackLng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } }, interpolation: { escapeValue: false } })
.then(() => {
  const root = createRoot(document.getElementById("root")!);
  flushSync(() => root.render(<I18nextProvider i18n={i18n}>
    <div className="fixture-chat"><LinkifiedText text={`Review ${targetPath}:${targetLine}-320.`} /></div>
    <div className="fixture-attachment"><AttachmentFixture /></div>
    <div className="fixture-markdown"><Markdown renderDiagrams={false} source={[
      "[核查报告.md](核查报告.md)", "[FilesTab.tsx](src/FilesTab.tsx:125:8)",
      "[scratch](/scratch/run.java:25)", "[worktree](/worktree/branch.java:33)",
      "[late](late.java:10)", `[page](page.html) [Windows report](${windowsScratch}:12:3)`,
    ].join("\n\n")} /></div>
    <FilesTab />
  </I18nextProvider>));
  window.fileRefLineScrollProbe = async () => {
    const until = async (predicate: () => boolean, label: string) => {
      for (let frame = 0; frame < 240; frame++) {
        if (predicate()) return;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      throw new Error(`${label}: ${JSON.stringify(useAppStore.getState().workPanelTabs)}`);
    };
    const tab = () => useAppStore.getState().workPanelTabs.find((entry) => entry.kind === "plugin" && entry.resource === "pi.file-manager/manager");
    const location = () => tab()?.location ?? "";
    const decode = () => JSON.parse(decodeURIComponent(location().slice(FILE_MANAGER_LOCATION_PREFIX.length)));
    const links = document.querySelectorAll<HTMLAnchorElement>(".fixture-markdown a");
    links[0].click();
    await until(() => location() === "核查报告.md", "plain Markdown did not start File Manager");
    await until(() => Boolean(document.querySelector(".chat-file-chip")), "verified reference did not render");
    const chip = document.querySelector<HTMLButtonElement>(".chat-file-chip")!;
    chip.click();
    await until(() => location().startsWith(FILE_MANAGER_LOCATION_PREFIX), "positioned chip did not open File Manager");
    const positioned = decode();
    chip.click();
    await until(() => decode().requestId !== positioned.requestId, "repeat click did not create a new request");
    const repeated = decode();
    links[1].click();
    await until(() => decode().path === "src/FilesTab.tsx", "filename-only label lost its href position");
    const markdown = decode();
    links[2].click();
    await until(() => decode().path === "/scratch/run.java", "scratch file did not open File Manager");
    const scratch = decode();
    links[6].click();
    await until(() => decode().path === windowsScratch, "Windows Markdown lost its scratch directory separator");
    const windows = decode();
    links[3].click();
    await until(() => decode().path === "/worktree/branch.java", "worktree path changed");
    const worktree = decode();
    const readsBeforeFallback = [...readPaths];
    document.querySelector<HTMLButtonElement>(".fixture-attachment .chat-file-chip")!.click();
    await until(() => decode().mimeType === "text/plain", "attachment MIME lost");
    const attachment = decode();
    flushSync(() => useAppStore.setState({ pluginViews: [...useAppStore.getState().pluginViews,
      { pluginId: "pi.browser", viewId: "browser", ref: "pi.browser/browser", title: "Browser", pluginName: "Browser", order: 1, placement: "work-panel", scope: "session" }] }));
    links[5].click();
    await until(() => useAppStore.getState().workPanelTabs.some((entry) => entry.resource === "pi.browser/browser" && entry.location === "/workspace/page.html"), "HTML browser route changed");

    links[4].click();
    await until(() => Boolean(pauseResolve), "delayed cross-component resolution did not start");
    const oldRequest = decode().requestId;
    chip.click();
    await until(() => decode().requestId !== oldRequest, "newer cross-component click did not open");
    const latestRequest = decode().requestId;
    pauseResolve!();
    pauseResolve = undefined;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const latestClickWon = decode().requestId === latestRequest;

    // Restore the existing host path for an installed plugin without v1 support.
    plugin.version = "0.14.0-pi.1";
    chip.click();
    await until(() => Boolean(document.querySelector('[data-line="311"]')) && readPaths.length > 0, "legacy fallback did not load");
    const viewer = document.querySelector<HTMLElement>(".file-viewer-body")!;
    await until(() => viewer.scrollTop > 0, "legacy fallback did not scroll");
    const lineRect = viewer.querySelector<HTMLElement>('[data-line="311"]')!.getBoundingClientRect();
    const viewerRect = viewer.getBoundingClientRect();
    const legacy = { request: useAppStore.getState().workPanelFileRequest,
      targetLineVisible: lineRect.top >= viewerRect.top && lineRect.bottom <= viewerRect.bottom };

    // Denied grants never get restored by an explicit file click.
    plugin.version = "0.14.0-pi.2";
    plugin.permissions = ["fs.read"];
    const priorReads = readPaths.length;
    links[1].click();
    await until(() => readPaths.length > priorReads, "missing-grant fallback did not complete");
    const denied = { permissions: [...plugin.permissions], enableCalls: [...pluginEnableCalls] };
    plugin.permissions = ["ui.view", "fs.read"];

    // A result from a previous session cannot open a file in the new session.
    links[4].click();
    await until(() => Boolean(pauseResolve), "delayed resolution did not start");
    const beforeSessionSwitch = JSON.stringify(useAppStore.getState().workPanelTabs);
    flushSync(() => useAppStore.setState({ activeSessionId: "next-session" }));
    pauseResolve!();
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const staleIgnored = beforeSessionSwitch === JSON.stringify(useAppStore.getState().workPanelTabs);
    return { positioned, repeated, markdown, scratch, windows, worktree, attachment, readsBeforeFallback, legacy, denied, staleIgnored,
      latestClickWon, pluginEnableCalls, readPaths };
  };
}).catch(console.error);

declare global {
  interface Window {
    piDesktop?: { platform: NodeJS.Platform; channels: typeof IPC;
      on: (channel: string, listener: (...args: unknown[]) => void) => () => void;
      invoke: (channel: string, ...args: unknown[]) => Promise<unknown> };
    fileRefLineScrollProbe: () => Promise<Record<string, unknown>>;
  }
}
