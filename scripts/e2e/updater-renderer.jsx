import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { SettingsPage } from "../../apps/desktop/src/features/settings/SettingsPage";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { api } from "../../apps/desktop/src/lib/api";

await i18n.use(initReactI18next).init({
  lng: "en",
  keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});
useAppStore.setState({ settings: await api.getSettings(), settingsTab: "about", page: "settings" });
flushSync(() => createRoot(document.getElementById("root")).render(<SettingsPage />));

function waitFor(predicate, message) {
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timer = setTimeout(() => { observer.disconnect(); reject(new Error(message)); }, 5_000);
    function check() {
      const result = predicate();
      if (!result) return;
      observer.disconnect();
      clearTimeout(timer);
      resolve(result);
    }
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    check();
  });
}

const trigger = () => document.querySelector('button[aria-label="Update behavior"]');
window.updateProbe = {
  async preference(label) {
    await waitFor(() => trigger()?.textContent.includes(label), `Expected ${label} preference`);
  },
  async choose(label) {
    const button = await waitFor(
      () => trigger() && !trigger().disabled && trigger(),
      "Update behavior must stay enabled during downloads",
    );
    flushSync(() => button.click());
    const option = await waitFor(
      () => [...document.querySelectorAll('[role="option"]')].find((node) => node.textContent.trim() === label),
      `Missing ${label} option`,
    );
    if (option.disabled) throw new Error(`${label} must be selectable`);
    flushSync(() => option.click());
    await waitFor(
      () => !trigger().disabled && trigger().textContent.includes(label) &&
        useAppStore.getState().settings.updatePreference === label.toLowerCase(),
      `Could not save ${label} preference`,
    );
  },
  async check() {
    const button = await waitFor(
      () => [...document.querySelectorAll(".about-update-actions button")]
        .find((node) => !node.disabled && node.textContent.includes("Check for updates")),
      "Missing update check action",
    );
    button.click();
  },
  async downloaded() {
    await waitFor(
      () => [...document.querySelectorAll(".about-update-actions button")]
        .some((node) => node.textContent.includes("Restart to update")),
      "Expected the downloaded update action",
    );
  },
  async manualAvailable() {
    await waitFor(
      () => !document.querySelector('[role="progressbar"]') &&
        [...document.querySelectorAll(".about-update-actions button")]
          .some((node) => node.textContent.includes("View release")),
      "Manual delivery must clear progress and offer the release page",
    );
  },
  install() {
    const button = [...document.querySelectorAll(".about-update-actions button")]
      .find((node) => !node.disabled && node.textContent.includes("Restart to update"));
    if (!button) throw new Error("Missing restart-to-update action");
    button.click();
  },
};
window.dispatchEvent(new Event("update-probe-ready"));
