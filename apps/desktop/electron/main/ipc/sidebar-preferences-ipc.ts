import { IPC, type SidebarProjectRelocation } from "@pi-desktop/shared";
import type { IpcMainInvokeEvent } from "electron";
import type { HostProcess } from "../host-process";
import { readSidebarBackup, writeSidebarBackup } from "../sidebar-preferences";
import type { IpcRegistrar } from "./types";

function appliedRelocation(value: unknown): number {
  const sequence = (value as { projectRelocationSequence?: unknown } | null)?.projectRelocationSequence;
  return typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence > 0 ? sequence : 0;
}

export function registerSidebarPreferencesIpc({ registrar, dataDir, getHost, waitForProjectUpdates }: {
  registrar: Pick<IpcRegistrar, "handleWithEvent" | "assertMainWindowSender">;
  dataDir: string;
  getHost: () => Pick<HostProcess, "call"> | null;
  waitForProjectUpdates: () => Promise<unknown>;
}): void {
  let savedSequence: number | undefined;
  let acknowledgedSequence = 0;
  const assertSender = (event: IpcMainInvokeEvent) => {
    registrar.assertMainWindowSender(event);
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame
      || event.senderFrame.url !== event.sender.getURL()) {
      throw Object.assign(new Error("Sidebar preferences require the trusted Main top frame"), { errorCode: "PERMISSION_DENIED" });
    }
  };
  registrar.handleWithEvent(IPC.invoke.sidebarPreferencesGet, async (event, includeRelocations: unknown) => {
    assertSender(event);
    if (includeRelocations !== true) return readSidebarBackup(dataDir);
    await waitForProjectUpdates();
    const host = getHost();
    const { relocations } = host
      ? await host.call<{ relocations: SidebarProjectRelocation[] }>("project.sidebarRelocations.list")
      : { relocations: [] };
    const preferences = readSidebarBackup(dataDir);
    savedSequence = Math.max(savedSequence ?? 0, appliedRelocation(preferences));
    return { preferences, relocations };
  });
  registrar.handleWithEvent(IPC.invoke.sidebarPreferencesSet, async (event, value: unknown) => {
    assertSender(event);
    const sequence = appliedRelocation(value);
    savedSequence ??= appliedRelocation(readSidebarBackup(dataDir));
    if (sequence < savedSequence) throw new Error("Sidebar preferences predate a saved project relocation");
    writeSidebarBackup(dataDir, value);
    savedSequence = sequence;
    const host = getHost();
    if (host && sequence > acknowledgedSequence) {
      await host.call("project.sidebarRelocations.ack", { sequence });
      acknowledgedSequence = Math.max(acknowledgedSequence, sequence);
    }
  });
}
