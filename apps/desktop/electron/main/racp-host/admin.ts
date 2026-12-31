/**
 * Settings of this installation for its owner's devices. Every operation names
 * one fixed Desktop handler. Secrets travel inward only.
 */
import { RacpError } from "@pi-desktop/agent-host";
import type { AttachmentUploads } from "@pi-desktop/host-runtime";
import type { RacpAdminAccess } from "@pi-desktop/racp";
import {
  IPC, redactNetworkProxy, restoreNetworkProxy,
  type AppSettings, type CommandShellCatalog, type JevKeyCheckResult, type NetworkProxySettings, type RacpModelCatalogStatus,
} from "@pi-desktop/shared";

import { createBrowserOperations, type RemoteBrowser } from "./browser";
import { createCapabilityOperations } from "./capabilities";
import { createLiveVoiceOperations, type RemoteLiveVoice } from "./live-voice";
import type { RemotePluginUi } from "../plugin-remote-ui";
import { createPluginUiOperations } from "./plugin-ui";
import { createMcpLogins } from "./mcp-login";
import { createPluginOperations } from "./plugins";
import { createAgentWorkOperations } from "./agent-work";
import { createConversationOperations, createLocalSessions } from "./conversations";
import { createProjectOperations } from "./projects";
import { createScheduledOperations } from "./scheduled";
import { createSyncOperations } from "./sync";
import { createSystemOperations } from "./system";
import { createVendorLogins } from "./vendor-login";

/** Files a device uploaded for the Host itself. */
export type HostUploads = Pick<AttachmentUploads, "consume" | "resolve">;
type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;

function scrub<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") return secrets.reduce<string>((text, secret) => text.replaceAll(secret, "***"), value) as T;
  if (Array.isArray(value)) return value.map((entry) => scrub(entry, secrets)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, scrub(entry, secrets)])) as T;
  return value;
}

/** A service's reply or a handler's error may quote the key it was just given. */
async function withholding<T>(secret: string | undefined, run: () => Promise<T>): Promise<T> {
  if (!secret) return run();
  try {
    return scrub(await run(), [secret]);
  } catch (error) {
    const { code, message } = error as RacpError;
    throw new RacpError(code ?? "INTERNAL", scrub(message ?? "the request failed", [secret]));
  }
}

/** Where the snapshot lives is this computer's business. */
const status = ({ catalogPath: _path, ...rest }: RacpModelCatalogStatus & { catalogPath?: string }): RacpModelCatalogStatus => rest;

export function createAdminOperations({ invoke, uploads, changed, sessionIds, projectPath, browser, liveVoice, pluginUi, shrink = (jpeg) => jpeg }: {
  invoke: Invoke; uploads: HostUploads; changed(): void; sessionIds(): Promise<ReadonlySet<string>>; projectPath(projectId: string): Promise<string>;
  liveVoice?: RemoteLiveVoice;
  /** Absent when this Host has no embedded browser to offer. */
  browser?: RemoteBrowser;
  pluginUi?: RemotePluginUi;
  /** Makes a picture of a page small enough for a phone's link. */
  shrink?(jpeg: Buffer): Buffer;
}) {
  const vendorLogins = createVendorLogins({ invoke, scrub, changed });
  const mcpLogins = createMcpLogins({ invoke, scrub });
  const plugins = createPluginOperations({ invoke, scrub, uploads });
  const sessions = createLocalSessions(sessionIds);
  const sync = createSyncOperations({ invoke, scrub });
  const settings = () => invoke<AppSettings>(IPC.invoke.settingsGet);
  const proxy = async (incoming: NetworkProxySettings): Promise<NetworkProxySettings> => {
    const restored = restoreNetworkProxy(incoming, (await settings()).networkProxy);
    if (!restored) throw new RacpError("INVALID_ARGUMENT", "enter the proxy password again after changing its address");
    return restored;
  };
  const changing = async <T>(work: Promise<T>): Promise<T> => {
    const result = await work;
    changed();
    return result;
  };
  const done = async (work: Promise<unknown>) => { await changing(work); return { ok: true }; };

  const operations: RacpAdminAccess = {
    ...vendorLogins.operations,
    ...mcpLogins.operations,
    ...plugins.operations,
    ...createScheduledOperations(invoke),
    ...createSystemOperations(invoke),
    ...sync.operations,
    ...createProjectOperations({ invoke, scrub }),
    ...createConversationOperations({ invoke, sessions, projectPath }),
    ...createAgentWorkOperations({ invoke, uploads, sessions, projectPath }),
    ...(browser ? createBrowserOperations({ browser, shrink, sessions }) : {}),
    ...(pluginUi ? createPluginUiOperations({ ui: pluginUi, shrink, sessions }) : {}),
    ...(liveVoice ? createLiveVoiceOperations(liveVoice) : {}),
    ...createCapabilityOperations({ invoke, scrub, uploads }),
    "provider/list": () => invoke(IPC.invoke.providersList),
    "provider/reorder": (input) => done(invoke(IPC.invoke.providersReorder, input)),
    "provider/create": (input) => withholding(input.secretValue, () => changing(invoke(IPC.invoke.providersCreate, input))),
    "provider/update": (input) => withholding(input.secretValue, () => changing(invoke(IPC.invoke.providersUpdate, input))),
    "provider/setModelContextPercent": (input) => changing(invoke(IPC.invoke.providersSetModelContextPercent, input)),
    "provider/delete": ({ id }) => done(invoke(IPC.invoke.providersDelete, id)),
    "provider/setSecret": (input) => withholding(input.secretValue, () => changing(invoke(IPC.invoke.providersSetSecret, input))),
    "provider/testConnection": ({ id }) => invoke(IPC.invoke.providersTest, id),
    "provider/listModels": (input) => withholding(input.apiKey, () => invoke(IPC.invoke.providersListModels, input)),
    "provider/lookupModel": (input) => invoke(IPC.invoke.providersLookupModel, input),
    "provider/refreshModelCatalog": async () => {
      const result = await invoke<{ refreshed: boolean; status: RacpModelCatalogStatus }>(IPC.invoke.providersRefreshModelCatalog);
      return { ...result, status: status(result.status) };
    },
    "provider/modelCatalogStatus": async () =>
      ({ status: status((await invoke<{ status: RacpModelCatalogStatus }>(IPC.invoke.providersModelCatalogStatus)).status) }),
    "plugin/providerCatalog": async () => ({ entries: await invoke(IPC.invoke.pluginProviderCatalog) }),
    "modelConfig/importScan": () => invoke(IPC.invoke.modelConfigImportScan),
    "modelConfig/importRun": ({ items }) => changing(invoke(IPC.invoke.modelConfigImportRun, items)),
    "setting/get": async () => {
      const current = await settings();
      return { settings: current.networkProxy ? { ...current, networkProxy: redactNetworkProxy(current.networkProxy) } : current };
    },
    "setting/set": async ({ patch }) =>
      done(invoke(IPC.invoke.settingsSet, patch.networkProxy ? { ...patch, networkProxy: await proxy(patch.networkProxy) } : patch)),
    "network/testProxy": async (input) => invoke(IPC.invoke.networkProxyTest, await proxy(input.settings)),
    "commandShell/list": () => invoke<CommandShellCatalog>(IPC.invoke.commandShellList),
    "secret/set": (input) => withholding(input.value, () => done(invoke(IPC.invoke.secretsSet, input))),
    "secret/delete": ({ secretRef }) => done(invoke(IPC.invoke.secretsDelete, secretRef)),
    "secret/has": async ({ secretRef }) => ({ has: (await invoke<{ has: boolean }>(IPC.invoke.secretsHas, secretRef)).has }),
    "jev/test": ({ apiKey }) => withholding(apiKey, () => invoke<JevKeyCheckResult>(IPC.invoke.jevTest, apiKey)),
  };
  return { operations, observeVendorLogin: vendorLogins.observe, observeMcpLogin: mcpLogins.observe, observeInstall: plugins.observe, observeSync: sync.observe };
}
