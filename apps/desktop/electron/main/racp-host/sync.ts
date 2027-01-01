/** Configuration sync for the owner's devices. */
import { RacpError } from "@pi-desktop/agent-host";
import type { RacpAdminAccess } from "@pi-desktop/racp";
import { IPC, type ConfigSyncHistoryEntry, type ConfigSyncProgress } from "@pi-desktop/shared";
import type { Scrub } from "./login-mailbox";

type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;

/** Shorter values would blank ordinary words. */
const MIN_SECRET = 4;

export function createSyncOperations({ invoke, scrub }: { invoke: Invoke; scrub: Scrub }) {
  let progress: ConfigSyncProgress | null = null;
  /** A storage server or a remote machine may quote what it was just given. */
  const quiet = async <T>(values: ReadonlyArray<string | undefined>, run: () => Promise<T>): Promise<T> => {
    const secrets = values.filter((value): value is string => typeof value === "string" && value.length >= MIN_SECRET);
    try {
      return scrub(await run(), secrets);
    } catch (error) {
      const { code, message, details } = error as RacpError;
      throw new RacpError(code ?? "INTERNAL", scrub(message ?? "the request failed", secrets), details ? { details } : undefined);
    }
  };
  return {
    observe(channel: string, payload: unknown): void {
      if (channel === IPC.event.configSyncProgress) progress = payload as ConfigSyncProgress;
      if (channel === IPC.event.configSyncChanged) progress = null;
    },
    operations: {
      "configSync/getState": () => invoke(IPC.invoke.configSyncGetState),
      "configSync/progress": async () => ({ progress }),
      "configSync/configure": ({ input }) => quiet([input.secretAccessKey, input.sessionToken, input.backupPassword], () => invoke(IPC.invoke.configSyncConfigure, input)),
      "configSync/test": ({ input }) => quiet([input.secretAccessKey, input.sessionToken], () => invoke(IPC.invoke.configSyncTest, input)),
      "configSync/syncNow": () => invoke(IPC.invoke.configSyncSyncNow),
      "configSync/pause": (input) => invoke(IPC.invoke.configSyncPause, input),
      "configSync/unlock": (input) => quiet([input.backupPassword], () => invoke(IPC.invoke.configSyncUnlock, input)),
      "configSync/approve": ({ input }) => invoke(IPC.invoke.configSyncApprove, input),
      "configSync/reject": ({ input }) => invoke(IPC.invoke.configSyncReject, input),
      "configSync/mapProject": (input) => invoke(IPC.invoke.configSyncMapProject, input),
      "configSync/listHistory": async () => ({ history: await invoke<ConfigSyncHistoryEntry[]>(IPC.invoke.configSyncListHistory) }),
      "configSync/restore": ({ input }) => invoke(IPC.invoke.configSyncRestore, input),
      "configSync/changePassword": ({ input }) => quiet([input.currentPassword, input.newPassword], () => invoke(IPC.invoke.configSyncChangePassword, input)),
      "configSync/disconnect": () => invoke(IPC.invoke.configSyncDisconnect),
    } satisfies RacpAdminAccess,
  };
}
