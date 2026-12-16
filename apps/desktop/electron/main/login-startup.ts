import type { App } from "electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type LoginMode = "off" | "window" | "tray";
type LoginItems = Pick<App, "getLoginItemSettings" | "setLoginItemSettings">;
const name = "net.aiuo.pi-desktop";
const trayArgument = "--pi-login-tray";

// ZIPs have no stable installation path and may coexist with the installed copy.
export function installedDistribution(app: Pick<App, "getAppPath">): boolean {
  try {
    const manifest = readFileSync(join(app.getAppPath(), "package.json"), "utf8");
    return JSON.parse(manifest)?.piDistribution === "installed";
  } catch {
    return false;
  }
}

// Read the actual Windows entry, including changes made in Task Manager.
// Never persist an executable or arguments supplied by the renderer.
export function getLoginMode(app: LoginItems): LoginMode {
  const entry = app.getLoginItemSettings({ path: process.execPath }).launchItems.find(
    (item) => item.name === name && item.scope === "user" &&
      item.path.toLowerCase() === process.execPath.toLowerCase(),
  );
  if (!entry?.enabled) return "off";
  return entry.args.includes(trayArgument) ? "tray" : "window";
}

export function setLoginMode(app: LoginItems, mode: unknown): LoginMode {
  if (mode !== "off" && mode !== "window" && mode !== "tray") {
    throw new Error("Invalid login mode");
  }
  app.setLoginItemSettings({
    name,
    path: process.execPath,
    args: mode === "tray" ? [trayArgument] : [],
    openAtLogin: mode !== "off",
    enabled: mode !== "off",
  });
  const actual = getLoginMode(app);
  if (actual !== mode) throw new Error("Windows did not apply the login setting");
  return actual;
}

export function startHidden(platform: string, args: string[], hasTray: boolean) {
  return platform === "win32" && hasTray && args.includes(trayArgument);
}
