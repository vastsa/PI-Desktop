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
useAppStore.setState({
  sessions: [],
  workspace: null,
  openProjectPaths: ["/fixture/website"],
  projectMeta: {},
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

async function openEditor(name = "Website") {
  const row = await until(() =>
    [...document.querySelectorAll<HTMLButtonElement>(".projects-row")]
      .find((node) => node.textContent?.includes(name)) ?? null, "project row");
  if (!document.querySelector('[aria-label="Open actions for ' + name + '"]')) row.click();
  await click("Open actions for " + name);
  (await until(() => document.querySelector<HTMLButtonElement>('[data-action="edit-project"]'), "edit action")).click();
  await until(() => {
    const input = document.querySelector<HTMLInputElement>("#project-edit-name");
    return input && !input.disabled && input.value === name ? input : null;
  }, "loaded editor");
}

function editorText() {
  return document.querySelector(".project-edit-dialog")?.textContent ?? "";
}

function hasSecondaryFolderAccessHint() {
  return editorText().includes(en.project.secondaryFolderAccess);
}

globalThis.projectEditProbe = async () => {
  await openEditor();
  if (hasSecondaryFolderAccessHint()) {
    throw new Error("Saved secondary folders should not show the access hint");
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
  const updated = groups.find(({ id }) => id === "website");
  const saved = updated?.name === "Website redesign" &&
    updated.primaryPath === "/fixture/assets" &&
    updated.roots.length === 2 &&
    updated.roots[0]?.path === "/fixture/assets" &&
    updated.roots[1]?.path === "/fixture/website";

  await openEditor("Website redesign");
  await click("Add folder");
  await until(() => {
    const content = editorText();
    return content.includes("Primary folder of Shared owner") &&
      content.includes("Also used as an additional folder by Other borrower") &&
      hasSecondaryFolderAccessHint();
  }, "shared folder and write access labels");
  await click("Remove folder: shared");
  await until(() => !hasSecondaryFolderAccessHint(), "access hint removed with the new folder");
  await click("Add folder");
  await until(hasSecondaryFolderAccessHint, "access hint restored for the new folder");
  const refusals: Array<[string, string, string]> = [
    ["INDEPENDENT_OWNER", "Shared owner", en.project.secondaryFolderIndependentOwner],
    ["SECONDARY_WITHOUT_OWNER", "Shared owner", en.project.secondaryFolderNeedsPrimaryOwner],
    ["SHARED_ROOT_IN_USE", "Other borrower", en.project.sharedRootStillOwnsChats],
  ];
  let refusalsVerified = 0;
  const bridge = window.piDesktop;
  if (!bridge) throw new Error("piDesktop preload bridge unavailable in the probe");
  for (const [reason, ownerName, template] of refusals) {
    const expected = template.replace("{{name}}", ownerName);
    const injected = await bridge.invoke("probe/set-save-failure", { reason, ownerName });
    if (!injected) throw new Error("probe could not inject the " + reason + " refusal");
    await click("Save changes");
    await until(() => useAppStore.getState().toasts.some((toast) => toast.message === expected),
      "localized refusal toast for " + reason + ": " +
        JSON.stringify(useAppStore.getState().toasts.map((toast) => toast.message)));
    if (!document.querySelector("#project-edit-name")) throw new Error("editor closed after " + reason);
    refusalsVerified += 1;
    useAppStore.setState({ toasts: [] });
  }
  await click("Set as Primary folder: shared");
  await until(() => !hasSecondaryFolderAccessHint(), "access hint hidden when the new folder is primary");
  await click("Save changes");
  await until(() => useAppStore.getState().toasts.some(
    (toast) => toast.message.includes("Shared owner already uses this as its primary folder"),
  ), "localized ownership conflict");
  await click("Set as Primary folder: assets");
  await until(hasSecondaryFolderAccessHint, "access hint restored for the shared secondary folder");
  await click("Save changes");
  await until(() => !document.querySelector("#project-edit-name"), "shared root saved");
  const final = (await api.listProjectGroups()).groups.find(({ id }) => id === "website");
  const shared = final?.primaryPath === "/fixture/assets" &&
    final.roots.length === 3 &&
    final.roots.some((root) => root.path === "/fixture/website") &&
    final.roots.some((root) => root.path === "/fixture/shared" && root.position > 0);
  await openEditor("Website redesign");
  if (hasSecondaryFolderAccessHint() || !editorText().includes("Primary folder of Shared owner")) {
    throw new Error("Reopening should show membership without the access hint");
  }
  return { ok: saved && shared && refusalsVerified === refusals.length, refusalsVerified, preserved, foldersPreserved, primaryPreserved, promoted, saved, shared };
};
