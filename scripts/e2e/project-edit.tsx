import { createRoot } from "react-dom/client";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import { api } from "../../apps/desktop/src/lib/api";
import { ProjectsPage } from "../../apps/desktop/src/pages/ProjectsPage";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

declare global {
  var projectEditProbe: () => Promise<unknown>;
}

const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { translation: en } }, initImmediate: false });
const relocation = new URLSearchParams(location.search).get("relocation") === "true";
const oldProject = { path: "/fixture/website", name: "Website" };
const original = { path: "/fixture/original", name: "Original" };
const destination = "/fixture/replacement";
useAppStore.setState({
  sessions: relocation ? [{
    id: "existing-chat", title: "Existing chat", projectPath: original.path,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", mode: "agent",
    messageCount: 1, thinkingLevel: "off", permissionMode: "inherit",
  }] : [],
  workspace: relocation ? original : null,
  activeProjectPath: relocation ? original.path : undefined,
  activeSessionId: relocation ? "existing-chat" : undefined,
  openProjectPaths: [relocation ? original.path : oldProject.path],
  openProjects: relocation ? [original] : [],
  projectMeta: relocation ? { [original.path]: { pinned: true }, [destination]: { archived: true } } : {},
  runningSessions: { background: true },
});

function completeTask() {
  useAppStore.setState({ runningSessions: { background: false } });
  document.getElementById("background-status")!.textContent = "Background task completed";
}

createRoot(document.getElementById("root")!).render(
  <I18nextProvider i18n={i18n}>
    <aside className="fixture-controls">
      <strong>Project editor regression test</strong>
      <span id="background-status">Background task running</span>
      <button id="complete-background" onClick={completeTask}>Complete background task</button>
      <small>Real Settings → Projects UI · controlled background event</small>
    </aside>
    <main className="fixture-page"><ProjectsPage /></main>
  </I18nextProvider>,
);

async function until<T>(read: () => T | null | false, label: string): Promise<T> {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise(requestAnimationFrame);
  }
  throw new Error(`Timed out: ${label}`);
}

function button(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.textContent?.trim() === label || node.getAttribute("aria-label") === label,
  ) ?? null;
}

async function click(label: string) {
  (await until(() => button(label), label)).click();
}

function inputName(value: string) {
  const input = document.querySelector<HTMLInputElement>("#project-edit-name")!;
  input.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return input;
}

async function openEditor() {
  (await until(() => [...document.querySelectorAll<HTMLButtonElement>(".projects-row")]
    .find((row) => row.textContent?.includes("Website")) ?? null, "project row")).click();
  await click("Open actions for Website");
  (await until(() => document.querySelector<HTMLButtonElement>('[data-action="edit-project"]'), "edit action")).click();
  await until(() => {
    const input = document.querySelector<HTMLInputElement>("#project-edit-name");
    return input && !input.disabled && input.value === "Website" ? input : null;
  }, "loaded editor");
}

globalThis.projectEditProbe = async () => {
  await openEditor();
  if (relocation) {
    await click("Add folder");
    await click("Set as Primary folder: replacement");
    await click("Remove folder: website");
    await click("Save changes");
    await until(() => useAppStore.getState().toasts.some((toast) =>
      toast.message === "The replacement folder already has project data. No changes were saved.",
    ), "localized conflict");
    if (useAppStore.getState().workspace?.path !== original.path) return { ok: false, conflictMovedWorkspace: true };
    await until(() => button("Save changes")?.disabled === false, "retry enabled after conflict");
    // Removing the separate project's presentation data makes the retry safe.
    useAppStore.setState({ projectMeta: { [original.path]: { pinned: true } } });
    const before = useAppStore.getState().sessions;
    const staleList = Promise.withResolvers<Awaited<ReturnType<typeof api.listSessions>>>();
    let listCalls = 0;
    api.listSessions = () => listCalls++ === 0 ? staleList.promise : Promise.resolve({
      sessions: before.map((session) => ({ ...session, projectPath: destination })),
      runningSessionIds: [],
    });
    const refreshing = useAppStore.getState().refreshSessions();
    await click("Save changes");
    await until(() => !document.querySelector("#project-edit-name"), "saved relocation closed");
    staleList.resolve({ sessions: before, runningSessionIds: [] });
    await refreshing;
    const state = useAppStore.getState();
    const relocated = state.workspace?.path === destination &&
      state.activeProjectPath === destination &&
      state.openProjectPaths.length === 1 && state.openProjectPaths[0] === destination &&
      state.activeSessionId === "existing-chat" &&
      state.sessions[0]?.projectPath === destination &&
      state.projectMeta[destination]?.pinned === true &&
      JSON.parse(localStorage.getItem("pi.desktop.sidebarPreferences") ?? "{}").projectRelocationSequence === 2;
    return { ok: relocated, relocated, projectPath: state.workspace?.path, sessionPath: state.sessions[0]?.projectPath };
  }
  inputName("Website redesign");
  // Promoting a member folder makes it the primary row and the saved root order.
  await click("Set as Primary folder: assets");
  const primaryRow = await until(() => {
    const rows = [...document.querySelectorAll<HTMLElement>(".project-create-folder-row")];
    const first = rows[0];
    return first?.classList.contains("is-primary") && first.textContent?.includes("assets")
      ? first
      : null;
  }, "promoted primary row");
  const promoted = Boolean(primaryRow) &&
    !document.querySelector('[aria-label="Set as Primary folder: assets"]') &&
    Boolean(document.querySelector('[aria-label="Set as Primary folder: website"]'));
  await click("Remove folder: docs");
  await until(() => !document.querySelector('[aria-label="Remove folder: docs"]'), "removed extra folder");
  completeTask();
  // Let the update traverse the real ProjectsPage and any resulting IPC loads.
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const input = document.querySelector<HTMLInputElement>("#project-edit-name")!;
  const preserved = input.value === "Website redesign";
  const foldersPreserved = !document.querySelector('[aria-label="Remove folder: docs"]');
  const primaryPreserved = document
    .querySelector(".project-create-folder-row")
    ?.textContent?.includes("assets") === true;
  if (!preserved || !foldersPreserved || !primaryPreserved || !promoted) {
    return { ok: false, name: input.value, preserved, foldersPreserved, primaryPreserved, promoted };
  }
  await click("Save changes");
  await until(() => !document.querySelector("#project-edit-name"), "saved editor closed");
  await until(() => document.body.textContent?.includes("Website redesign"), "updated project visible");
  const { groups } = await api.listProjectGroups();
  const saved = groups[0]?.name === "Website redesign" &&
    groups[0]?.primaryPath === "/fixture/assets" &&
    groups[0]?.roots.length === 2 &&
    groups[0]?.roots[0]?.path === "/fixture/assets" &&
    groups[0]?.roots[1]?.path === "/fixture/website";
  return { ok: saved, preserved, foldersPreserved, primaryPreserved, promoted, saved };
};
