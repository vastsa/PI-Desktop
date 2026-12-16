import { app } from "electron";
import { APP_ID, APP_NAME } from "@pi-desktop/shared";
import { applyDevelopmentUserData, desktopDataDir } from "./data-paths";
import { ignoreBrokenStdio } from "./logger";
import { hasGpuFallbackMarker } from "./renderer-crash-loop";
import { installMainProcessErrorHandlers } from "./main-process-errors";
import { applyPlatformChromiumSwitches } from "./chromium-switches";
import { installedDistribution } from "./login-startup";

// Complete identity and locking synchronously, before the ready promise or any writer.
ignoreBrokenStdio();
installMainProcessErrorHandlers();
export const isDevelopmentBuild = process.env.PI_DESKTOP_DEV === "1" || !app.isPackaged;
app.setName(APP_NAME);
applyDevelopmentUserData(app, isDevelopmentBuild);

// A managed restart inherits the root published for children, not an explicit profile override.
if (process.argv.includes("--pi-managed-storage")) delete process.env.PI_DESKTOP_DATA_DIR;
if (process.platform === "win32") {
  if (isDevelopmentBuild) {
    app.setAppUserModelId(APP_ID + ".dev");
  } else if (process.env.PI_DESKTOP_DATA_DIR?.trim() || app.commandLine.hasSwitch("user-data-dir")) {
    app.setAppUserModelId(APP_ID + ".isolated");
  } else {
    app.setAppUserModelId(APP_ID);
  }
}
export const singleInstanceRequired = !process.env.PI_DESKTOP_DATA_DIR;
// Capture the original profile before main publishes its data path to children.
export const supportsLoginStartup = process.platform === "win32" && !isDevelopmentBuild &&
  singleInstanceRequired && !app.commandLine.hasSwitch("user-data-dir") &&
  !process.env.PORTABLE_EXECUTABLE_FILE && installedDistribution(app);
export const hasSingleInstanceLock = singleInstanceRequired ? app.requestSingleInstanceLock() : true;
export const defaultDataDir = desktopDataDir(isDevelopmentBuild);
if (!hasSingleInstanceLock) app.quit();

// Preserve the existing Chromium accessibility crash workaround before ready,
// and enable macOS CADisplayLink VSync pacing before Chromium GPU startup.
applyPlatformChromiumSwitches(app.commandLine);
// A spent renderer crash-loop fallback (#2595) also covers manual launches;
// hardware acceleration can only be disabled before ready.
if (hasGpuFallbackMarker(app.getPath("userData"))) app.disableHardwareAcceleration();
