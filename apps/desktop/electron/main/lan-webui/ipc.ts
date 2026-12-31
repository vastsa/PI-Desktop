import { nativeImage } from "electron";
import { APP_VERSION, IPC, type LanAdminAction } from "@pi-desktop/shared";
import type { AgentHost } from "@pi-desktop/agent-host";
import type { EncryptionPort } from "../remote/remote-host-registry";
import { onConfirmedQuit } from "../bootstrap/confirmed-quit";
import type { IpcRegistrar } from "../ipc/types";
import { createDesktopRacpHost } from "../racp-host";
import type { RemotePluginUi } from "../plugin-remote-ui";
import type { RemoteBrowser } from "../racp-host/browser";
import type { RemoteLiveVoice } from "../racp-host/live-voice";
import { setRacpObserver } from "../racp-host/tap";
import { lanWebUiAssets } from "./assets";
import { createLanWebUiService } from "./service";
import type { LanWorkspaceDeps } from "@pi-desktop/host-runtime";

const PICTURE_WIDTH = 1280;
/** A picture from a high-density screen carries more pixels than a phone shows. */
function shrinkPicture(jpeg: Buffer): Buffer {
  const image = nativeImage.createFromBuffer(jpeg);
  return image.getSize().width > PICTURE_WIDTH ? image.resize({ width: PICTURE_WIDTH }).toJPEG(60) : jpeg;
}

/** Desktop-only administration of the LAN WebUI (Settings → System). */
export function registerLanWebUiIpc(options: {
  registrar: Pick<IpcRegistrar, "handleWithEvent" | "assertMainWindowSender">;
  dataDir: string;
  workspace: Omit<LanWorkspaceDeps, "organization" | "notifyDesktop" | "log">;
  getAgentHost(): AgentHost | null;
  encryption: EncryptionPort;
  browser: RemoteBrowser;
  pluginUi: RemotePluginUi;
  liveVoice?: RemoteLiveVoice;
  sendToRenderer(channel: string, payload: unknown): void;
  log(level: "info" | "warn" | "error", message: string, data?: unknown): void;
}): void {
  const service = createLanWebUiService({
    workspace: options.workspace,
    dataDir: options.dataDir,
    assets: lanWebUiAssets,
    sendToRenderer: options.sendToRenderer,
    log: options.log,
    createRacpHost: (access) => {
      const host = createDesktopRacpHost({
        ...access,
        dataDir: options.dataDir,
        version: APP_VERSION,
        encryption: options.encryption,
        liveVoice: options.liveVoice,
        browser: options.browser,
        pluginUi: options.pluginUi,
        shrink: shrinkPicture,
        getAgentHost: options.getAgentHost,
        getHost: options.workspace.getHost,
        invoke: (channel, args) => options.workspace.invoke(channel, [...args]),
        sendToRenderer: options.sendToRenderer,
        log: options.log,
      });
      setRacpObserver(host);
      return { ...host, dispose: () => { setRacpObserver(null); host.dispose(); } };
    },
  });
  options.registrar.handleWithEvent(IPC.invoke.lanWebUiAdmin, async (event, action: LanAdminAction) => {
    options.registrar.assertMainWindowSender(event);
    return service.admin(action);
  });
  onConfirmedQuit(() => {
    void service.dispose().catch(() => options.log("warn", "lan webui disposal failed"));
  });
}
