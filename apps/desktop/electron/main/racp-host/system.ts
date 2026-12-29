/** Updates, stored data and the work browser's cookies for the owner's devices. */
import { RacpError } from "@pi-desktop/agent-host";
import type { RacpAdminAccess } from "@pi-desktop/racp";
import { IPC, type UpdateState } from "@pi-desktop/shared";

type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;
/** Long enough for the answer to leave before the app does. */
const RESTART_DELAY_MS = 300;

export function createSystemOperations(invoke: Invoke) {
  const accepted = async (work: Promise<unknown>) => { await work; return { accepted: true as const }; };
  const ok = async (work: Promise<unknown>) => { await work; return { ok: true }; };
  return {
    "update/getState": () => invoke(IPC.invoke.updatesGetState),
    "update/check": () => invoke(IPC.invoke.updatesCheck),
    "update/download": () => invoke(IPC.invoke.updatesDownload),
    "update/install": async () => {
      const { mode, status } = await invoke<UpdateState>(IPC.invoke.updatesGetState);
      if (mode !== "in-app" || status !== "downloaded") throw new RacpError("CONFLICT", "no downloaded update to install");
      setTimeout(() => void invoke(IPC.invoke.updatesInstall).catch(() => undefined), RESTART_DELAY_MS);
      return { accepted: true as const };
    },
    "update/dismiss": () => ok(invoke(IPC.invoke.updatesDismiss)),
    "storage/get": () => invoke(IPC.invoke.storageGet),
    "storage/clearCache": (input) => accepted(invoke(IPC.invoke.storageClearCache, input)),
    "storage/removeBackup": (input) => accepted(invoke(IPC.invoke.storageRemoveBackup, input)),
    "browserCookie/status": () => invoke(IPC.invoke.browserCookiesStatus),
    "browserCookie/import": (input) => invoke(IPC.invoke.browserCookiesImport, input),
    "browserCookie/clear": () => ok(invoke(IPC.invoke.browserCookiesClear)),
  } satisfies RacpAdminAccess;
}
