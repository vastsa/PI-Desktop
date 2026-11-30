import { IPC } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

/** Only shell chrome consumes this discovery snapshot. There is no renderer-selected operation or payload. */
export function registerSidebarCollaborationIpc(registrar: IpcRegistrar, getHost: () => HostProcess | null) {
  registrar.handleWithEvent(IPC.invoke.sessionCollaborationList, async (event) => {
    registrar.assertMainWindowSender(event);
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    return host.call("session.collaboration.list", {});
  });
}
