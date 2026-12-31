import { app, BrowserWindow, dialog } from "electron";
import { mkdirSync, existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";
import type { StorageProgress } from "@pi-desktop/shared";
import { resolveHostBinary } from "../host-process";
import { clearCaches, migrateFiles, removeBackups } from "./files";
import { readStoragePreferences, STORAGE_PREFERENCE_FILE, writeStoragePreferences, type StoragePreferences, type StorageRoots } from "./preferences";
import { recoverMissingDefaultStorage, sameStoragePath, sameStorageRoots } from "./startup-recovery";
import { commitPortableMigration, loadPortableStorage, otherProfileRoots, rebasePortableStorage, type PortableStorage } from "./portable";

export type StorageBootstrap = {
  file: string; anchor: string; managed: boolean; preferences: StoragePreferences;
  agentDir?: string; agentsDir?: string; reserved: string[];
};
class StorageRecoveryCancelled extends Error {}
let current: StorageBootstrap | null = null;
export function getStorageBootstrap(): StorageBootstrap {
  if (!current) throw new Error("Storage bootstrap is not initialized.");
  return current;
}
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);

async function relocate(flag: "--relocate-data" | "--rebase-portable-data", from: string, to: string) {
  await promisify(execFile)(resolveHostBinary(), [flag, from, to], { timeout: 30 * 60_000, maxBuffer: 1024 * 1024 });
}

/** Runs before creating any application service or writer. userData remains the stable lock anchor. */
export async function prepareStorage(defaultData: string, overridden: boolean, launcherDir?: string): Promise<StorageBootstrap> {
  const anchor = app.getPath("userData");
  mkdirSync(anchor, { recursive: true });
  let file = join(anchor, STORAGE_PREFERENCE_FILE);
  let portable: PortableStorage | undefined;
  const defaults = { data: defaultData, browser: anchor };
  let preferences: StoragePreferences;
  try {
    if (!overridden && launcherDir) portable = loadPortableStorage(launcherDir, defaults);
    if (portable) file = portable.file;
    const hasPersistedPreferences = existsSync(file);
    preferences = portable?.preferences ?? (overridden ? { version: 1, roots: defaults, backups: [] }
      : readStoragePreferences(file, defaults));
    const missingData = !overridden && !existsSync(preferences.roots.data);
    const missingBrowser = !overridden && !existsSync(preferences.roots.browser);
    if (missingData || missingBrowser) {
      const isDefaultStorage = sameStorageRoots(preferences.roots, defaults);
      const isFirstLaunch = !hasPersistedPreferences && !preferences.pending;
      const canRecoverMissingDefault = missingData && hasPersistedPreferences && !preferences.pending;
      const canResumeEmptyInstallMigration = missingData && !missingBrowser && preferences.pending?.kind === "migrate";
      if (!isDefaultStorage || !(isFirstLaunch || canRecoverMissingDefault || canResumeEmptyInstallMigration)) {
        throw new Error("The selected storage directory is unavailable. Reconnect its drive before starting PI-Desktop.");
      }
      if (canRecoverMissingDefault) {
        const recovered = await recoverMissingDefaultStorage(file, defaults, preferences);
        if (!recovered) throw new StorageRecoveryCancelled();
        preferences = recovered;
      }
    }
    if (portable && !sameStoragePath(portable.origin.data, preferences.roots.data)) {
      // sessionData must be selected synchronously, before the first await.
      app.setPath("sessionData", preferences.roots.browser);
      await rebasePortableStorage(portable, (from, to) => relocate("--rebase-portable-data", from, to));
      preferences = portable.preferences;
    } else if (!preferences.pending) {
      if (!portable) mkdirSync(preferences.roots.browser, { recursive: true });
      app.setPath("sessionData", preferences.roots.browser);
    }
  } catch (error) {
    if (error instanceof StorageRecoveryCancelled) {
      app.exit(0);
      return new Promise<StorageBootstrap>(() => {});
    }
    await app.whenReady();
    const copy = catalogs[resolveLocale(app.getLocale())].settings.storage;
    await dialog.showMessageBox({ type: "error", title: copy.failedTitle,
      message: copy.unavailableHint, detail: error instanceof Error ? error.message : String(error) });
    app.exit(1);
    return new Promise<StorageBootstrap>(() => {});
  }
  current = {
    file, anchor, managed: !overridden, preferences,
    agentDir: portable?.agentDir, agentsDir: portable?.agentsDir,
    reserved: portable ? [portable.agentDir, portable.agentsDir] : [],
  };
  if (!preferences.pending) return current;
  return runMaintenance(current, preferences.pending, defaults, portable);
}

async function runMaintenance(
  state: StorageBootstrap, job: NonNullable<StoragePreferences["pending"]>, defaults: StorageRoots, portable?: PortableStorage,
): Promise<never> {
  const { file, anchor, preferences } = state;
  // Chromium initializes the default session when the first window is created.
  // That must not land in the profile this job is about to copy or clean.
  const maintenanceSession = join(app.getPath("temp"), `pi-desktop-storage-${job.id}`);
  mkdirSync(maintenanceSession, { recursive: true });
  app.setPath("sessionData", maintenanceSession);
  await app.whenReady();
  const copy = catalogs[resolveLocale(job.language)].settings.storage;
  const window = new BrowserWindow({ width: 560, height: 330, resizable: false, closable: false,
    title: copy.progressTitle, webPreferences: { sandbox: true, contextIsolation: true,
      nodeIntegration: false, partition: `storage-maintenance-${job.id}` } });
  window.setMenu(null);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>body{font:15px system-ui;margin:36px;background:#17191d;color:#f0f1f3}h1{font-size:21px}p{line-height:1.6;color:#b8bdc7}progress{width:100%;height:12px;accent-color:#a3bffa}#detail{font-variant-numeric:tabular-nums}</style></head><body><h1>${escapeHtml(copy.progressTitle)}</h1><p>${escapeHtml(copy.progressHint)}</p><p id="stage" role="status" aria-live="polite"></p><progress aria-label="${escapeHtml(copy.progressTitle)}"></progress><p id="detail"></p></body></html>`)}`);
  let lastPaint = 0;
  let paint: Promise<unknown> = Promise.resolve();
  const report = (value: StorageProgress) => {
    if (Date.now() - lastPaint < 100 && !["complete", "failed", "relocating", "cleaning"].includes(value.stage)) return;
    lastPaint = Date.now();
    const label = copy.stages[value.stage];
    const detail = `${value.completedFiles} / ${value.totalFiles} · ${(value.completedBytes / 1048576).toFixed(1)} / ${(value.totalBytes / 1048576).toFixed(1)} MB`;
    paint = paint.then(() => {
      if (window.isDestroyed()) return;
      const measurable = value.totalBytes > 0 && ["copying", "verifying"].includes(value.stage);
      return window.webContents.executeJavaScript(`document.getElementById('stage').textContent=${JSON.stringify(label)};document.getElementById('detail').textContent=${JSON.stringify(detail)};${measurable ? `document.querySelector('progress').max=${value.totalBytes};document.querySelector('progress').value=${value.completedBytes};` : "document.querySelector('progress').removeAttribute('value');"}`);
    }).catch(() => { /* A closed maintenance surface cannot invalidate the safe on-disk job. */ });
  };
  try {
    if (job.kind === "migrate") {
      if (!job.target) throw new Error("Missing migration destination.");
      const next = await migrateFiles({ source: preferences.roots, target: job.target, anchor, id: job.id, progress: report,
        reserved: state.reserved,
        relocate: (from, to) => relocate("--relocate-data", from, to) });
      const migrated: StoragePreferences = { version: 1, roots: next,
        backups: [...preferences.backups, {
          data: existsSync(preferences.roots.data) ? await realpath(preferences.roots.data) : preferences.roots.data,
          browser: await realpath(preferences.roots.browser),
        }] };
      if (portable) commitPortableMigration(portable, migrated);
      else writeStoragePreferences(file, migrated);
    } else {
      report({ stage: "cleaning", completedBytes: 0, totalBytes: 0, completedFiles: 0, totalFiles: 0 });
      if (job.kind === "cache") await clearCaches(preferences.roots);
      else {
        const reserved = [...state.reserved, ...otherProfileRoots(defaults, preferences, portable)];
        await removeBackups(preferences.backups, preferences.roots, anchor, reserved);
      }
      writeStoragePreferences(file, { ...preferences, pending: undefined, lastError: undefined,
        backups: job.kind === "backup" ? [] : preferences.backups });
    }
    await paint;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // No pointer change took place. Leave partial destination data for a claimed-job retry.
    writeStoragePreferences(file, { ...preferences, pending: undefined, lastError: message, failedMigration: job.kind === "migrate" ? job : preferences.failedMigration });
    await dialog.showMessageBox(window, { type: "error", title: copy.failedTitle,
      message: copy.failedHint, detail: message, buttons: [copy.continueOriginal] });
  }
  app.relaunch();
  app.exit(0);
  // app.exit terminates the process; do not initialize writers even if a test double returns.
  return new Promise<never>(() => {});
}
