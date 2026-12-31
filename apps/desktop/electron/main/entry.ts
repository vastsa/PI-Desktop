import { app, BrowserWindow } from "electron";
import { defaultDataDir, hasSingleInstanceLock, isDevelopmentBuild, singleInstanceRequired } from "./installation";
import { portableLauncherDirectory } from "./windows-distribution";
import { prepareStorage } from "./storage/bootstrap";

// Do not top-level-await Electron readiness: module evaluation gates the ready event.
// The full composition root is imported only after offline maintenance has finished.
if (hasSingleInstanceLock) {
  let booted = false;
  app.on("second-instance", () => {
    if (booted) return;
    const window = BrowserWindow.getAllWindows()[0];
    window?.show();
    window?.focus();
  });
  const launcherDir = process.platform === "win32" && !isDevelopmentBuild && singleInstanceRequired
    ? portableLauncherDirectory(app.getAppPath(), process.execPath, process.env) : undefined;
  void prepareStorage(defaultDataDir, !singleInstanceRequired, launcherDir)
    .then((storage) => {
      if (storage?.agentDir && !process.env.PI_CODING_AGENT_DIR) {
        process.env.PI_CODING_AGENT_DIR = storage.agentDir;
      }
      if (storage?.agentsDir && !process.env.PI_DESKTOP_AGENTS_DIR) {
        process.env.PI_DESKTOP_AGENTS_DIR = storage.agentsDir;
      }
      booted = true;
      return import("./index");
    })
    .catch((error: unknown) => {
      console.error("Storage startup failed", error instanceof Error ? error.message : String(error));
      app.exit(1);
    });
}
