/**
 * `window.piDesktop` for the Settings pages in a browser. Desktop components
 * call one bridge with a channel name; here each channel they use maps to one
 * RACP operation. A channel without a mapping fails like an unavailable feature.
 */
import { IPC, type AppSettings, type AgentCapabilityQuery, type McpOAuthLoginEvent, type OAuthLoginEvent, type Result } from "@pi-desktop/shared";
import type { RacpOperation, RacpParams, RacpResult } from "@pi-desktop/shared/racp";
import { createLiveVoiceBridge } from "./live-voice-bridge";

export type RacpCall = <K extends RacpOperation>(operation: K, params: RacpParams<K>, idempotencyKey?: string, timeoutMs?: number) => Promise<RacpResult<K>>;
type Route = (call: RacpCall, ...args: never[]) => Promise<unknown>;

/** The common case: the channel's one argument is the operation's parameters. */
const same = <K extends RacpOperation>(operation: K): Route =>
  (call, params?: RacpParams<K>) => call(operation, (params ?? {}) as RacpParams<K>);
type ByIdOperation = "provider/delete" | "provider/testConnection" | "plugin/enable" | "plugin/disable" | "plugin/uninstall" | "plugin/settingsGet"
  | "plugin/reload" | "market/getDetail" | "scheduled/delete";
const byId = <K extends ByIdOperation>(operation: K): Route =>
  (call, id: string) => call(operation, { id } as RacpParams<K>);
/** As `same`, for an operation that must not run twice when a reply is lost. */
const once = <K extends RacpOperation>(operation: K): Route =>
  (call, params: RacpParams<K>) => call(operation, params, crypto.randomUUID());
const nothing = (value: unknown): Route => async () => value;

const { invoke, event } = IPC;
const routes: Record<string, Route> = {
  [invoke.settingsGet]: async (call) => (await call("setting/get", {})).settings,
  [invoke.networkProxyTest]: (call, settings: NonNullable<AppSettings["networkProxy"]>) => call("network/testProxy", { settings }),
  [invoke.commandShellList]: same("commandShell/list"),
  [invoke.liveVoiceStatus]: same("voice/liveStatus"),
  [invoke.providersList]: same("provider/list"),
  [invoke.providersReorder]: same("provider/reorder"),
  [invoke.providersCreate]: (call, input: RacpParams<"provider/create">) => call("provider/create", input, crypto.randomUUID()),
  [invoke.providersUpdate]: same("provider/update"),
  [invoke.providersSetSecret]: same("provider/setSecret"),
  [invoke.providersSetModelContextPercent]: same("provider/setModelContextPercent"),
  [invoke.providersDelete]: byId("provider/delete"),
  [invoke.providersTest]: byId("provider/testConnection"),
  [invoke.providersListModels]: (call, input?: string | RacpParams<"provider/listModels">) =>
    call("provider/listModels", typeof input === "string" ? { providerId: input } : input ?? {}),
  [invoke.providersLookupModel]: same("provider/lookupModel"),
  [invoke.providersRefreshModelCatalog]: same("provider/refreshModelCatalog"),
  [invoke.providersModelCatalogStatus]: same("provider/modelCatalogStatus"),
  [invoke.pluginProviderCatalog]: async (call) => (await call("plugin/providerCatalog", {})).entries,
  [invoke.modelConfigImportScan]: same("modelConfig/importScan"),
  [invoke.modelConfigImportRun]: (call, items: RacpParams<"modelConfig/importRun">["items"]) =>
    call("modelConfig/importRun", { items }, crypto.randomUUID()),
  [invoke.secretsSet]: same("secret/set"),
  [invoke.secretsDelete]: (call, secretRef: RacpParams<"secret/delete">["secretRef"]) => call("secret/delete", { secretRef }),
  [invoke.secretsHas]: (call, secretRef: RacpParams<"secret/has">["secretRef"]) => call("secret/has", { secretRef }),
  [invoke.jevTest]: (call, apiKey: string) => call("jev/test", { apiKey }),
  [invoke.projectGroupList]: same("projectGroup/list"),
  // The folders project-level lists can name.
  [invoke.projectList]: async (call) => ({
    projects: (await call("projectGroup/list", {})).groups.filter((group) => !group.remote)
      .flatMap((group) => group.roots.map(({ path, name }) => ({ path, name: path === group.primaryPath ? group.name : name }))),
  }),
  [invoke.mcpList]: same("mcp/list"),
  [invoke.mcpUpsert]: (call, server: RacpParams<"mcp/upsert">["server"]) => call("mcp/upsert", { server }),
  [invoke.mcpRemove]: same("mcp/remove"),
  [invoke.mcpSetEnabled]: same("mcp/setEnabled"),
  [invoke.mcpSetScope]: same("mcp/setScope"),
  [invoke.mcpTransfer]: once("mcp/transfer"),
  [invoke.mcpTest]: same("mcp/test"),
  [invoke.mcpOauthRespond]: same("mcp/oauthRespond"),
  [invoke.mcpOauthCancel]: same("mcp/oauthCancel"),
  [invoke.mcpMarketSearch]: same("mcp/marketSearch"),
  [invoke.mcpImportScan]: same("mcp/importScan"),
  [invoke.mcpImportRun]: once("mcp/importRun"),
  [invoke.skillList]: same("skill/list"),
  [invoke.skillBuiltinList]: same("skill/builtinList"),
  [invoke.skillBuiltinSetEnabled]: same("skill/builtinSetEnabled"),
  [invoke.skillRead]: same("skill/read"),
  [invoke.skillCreate]: (call, skill: RacpParams<"skill/create">["skill"]) => call("skill/create", { skill }, crypto.randomUUID()),
  [invoke.skillUpdate]: (call, { id, ...skill }: { id: string } & RacpParams<"skill/update">["skill"]) => call("skill/update", { id, skill }),
  [invoke.skillRemove]: same("skill/remove"),
  [invoke.skillSetEnabled]: same("skill/setEnabled"),
  [invoke.skillSetScope]: same("skill/setScope"),
  [invoke.skillTransfer]: once("skill/transfer"),
  [invoke.skillMarketSearch]: same("skill/marketSearch"),
  [invoke.skillMarketFetch]: same("skill/marketFetch"),
  [invoke.skillImportScan]: same("skill/importScan"),
  [invoke.skillImportRun]: once("skill/importRun"),
  [invoke.subagentList]: async (call) => call("subagent/list", {}),
  [invoke.subagentCatalog]: same("subagent/catalog"),
  [invoke.subagentRead]: (call, id: string) => call("subagent/read", { id }),
  [invoke.subagentCreate]: (call, subagent: RacpParams<"subagent/create">["subagent"]) => call("subagent/create", { subagent }, crypto.randomUUID()),
  [invoke.subagentUpdate]: (call, { id, ...subagent }: { id: string } & RacpParams<"subagent/update">["subagent"]) => call("subagent/update", { id, subagent }),
  [invoke.subagentRemove]: (call, id: string) => call("subagent/remove", { id }),
  [invoke.subagentSetEnabled]: same("subagent/setEnabled"),
  [invoke.subagentSetBuiltinEnabled]: same("subagent/setBuiltinEnabled"),
  [invoke.subagentSetScope]: same("subagent/setScope"),
  [invoke.agentInstructionsGet]: same("agent/instructionsGet"),
  [invoke.agentInstructionsSave]: same("agent/instructionsSave"),
  [invoke.pluginList]: same("plugin/list"),
  [invoke.pluginServices]: async (call) => (await call("plugin/services", {})).services,
  [invoke.pluginEnable]: byId("plugin/enable"),
  [invoke.pluginDisable]: byId("plugin/disable"),
  [invoke.pluginUninstall]: byId("plugin/uninstall"),
  [invoke.pluginSetAutoUpdate]: same("plugin/setAutoUpdate"),
  [invoke.pluginSetScope]: same("plugin/setScope"),
  [invoke.pluginSettingsGet]: byId("plugin/settingsGet"),
  [invoke.pluginSettingsSet]: same("plugin/settingsSet"),
  [invoke.pluginReload]: byId("plugin/reload"),
  [invoke.pluginReloadConfirm]: same("plugin/reloadConfirm"),
  [invoke.marketRefresh]: same("market/refresh"),
  [invoke.marketSearch]: same("market/search"),
  [invoke.marketBrowse]: (call, query: RacpParams<"market/browse">["query"]) => call("market/browse", { query }),
  [invoke.marketGetDetail]: byId("market/getDetail"),
  [invoke.marketCancelInstall]: same("market/cancelInstall"),
  [invoke.marketCheckUpdates]: same("market/checkUpdates"),
  [invoke.marketApplyUpdates]: once("market/applyUpdates"),
  [invoke.marketReviewSummaries]: same("market/reviewSummaries"),
  [invoke.marketReviewTickers]: same("market/reviewTickers"),
  [invoke.marketReviews]: (call, query: RacpParams<"market/reviews">["query"]) => call("market/reviews", { query }),
  [invoke.browserOpenExternal]: async (_call, { url = "" }: { url?: string } = {}) => {
    if (/^https?:\/\//i.test(url)) window.open(url, "_blank", "noopener,noreferrer");
    return { ok: true };
  },
  [invoke.updatesGetState]: same("update/getState"),
  [invoke.updatesCheck]: same("update/check"),
  [invoke.updatesDownload]: same("update/download"),
  [invoke.updatesDismiss]: same("update/dismiss"),
  [invoke.updatesOpenReleases]: async (call) => { window.open((await call("update/getState", {})).releasesUrl, "_blank", "noopener,noreferrer"); return { ok: true }; },
  [invoke.storageGet]: same("storage/get"),
  [invoke.browserCookiesStatus]: same("browserCookie/status"),
  [invoke.browserCookiesImport]: once("browserCookie/import"),
  [invoke.browserCookiesClear]: same("browserCookie/clear"),
  [invoke.computerCapabilities]: same("computer/capabilities"),
  [invoke.computerRequestPermission]: same("computer/requestPermission"),
  [invoke.computerGrantDescribe]: same("computer/grantDescribe"),
  [invoke.computerGrantRevoke]: (call) => call("computer/grantRevoke", {}),
  [invoke.configSyncGetState]: same("configSync/getState"),
  [invoke.configSyncSyncNow]: same("configSync/syncNow"),
  [invoke.configSyncPause]: same("configSync/pause"),
  [invoke.configSyncUnlock]: same("configSync/unlock"),
  [invoke.configSyncDisconnect]: same("configSync/disconnect"),
  [invoke.composerCommands]: same("composer/commands"),
  [invoke.configSyncMapProject]: same("configSync/mapProject"),
  [invoke.configSyncListHistory]: async (call) => (await call("configSync/listHistory", {})).history,
  [invoke.configSyncConfigure]: (call, input: RacpParams<"configSync/configure">["input"]) => call("configSync/configure", { input }),
  [invoke.configSyncTest]: (call, input: RacpParams<"configSync/test">["input"]) => call("configSync/test", { input }),
  [invoke.configSyncApprove]: (call, input: RacpParams<"configSync/approve">["input"]) => call("configSync/approve", { input }),
  [invoke.configSyncReject]: (call, input: RacpParams<"configSync/reject">["input"]) => call("configSync/reject", { input }),
  [invoke.configSyncRestore]: (call, input: RacpParams<"configSync/restore">["input"]) => call("configSync/restore", { input }),
  [invoke.configSyncChangePassword]: (call, input: RacpParams<"configSync/changePassword">["input"]) => call("configSync/changePassword", { input }),
  [invoke.remoteHostList]: same("remoteHost/list"),
  [invoke.remoteHostReconnect]: same("remoteHost/reconnect"),
  [invoke.remoteHostRemove]: same("remoteHost/remove"),
  [invoke.remoteHostPair]: (call, input: RacpParams<"remoteHost/pair">["input"]) => call("remoteHost/pair", { input }, crypto.randomUUID()),
  [invoke.remoteHostBootstrap]: (call, input: RacpParams<"remoteHost/bootstrap">["input"]) => call("remoteHost/bootstrap", { input }, crypto.randomUUID()),
  [invoke.projectGroupCreate]: once("projectGroup/create"),
  [invoke.projectGroupRename]: same("projectGroup/rename"),
  [invoke.projectGroupUpdate]: same("projectGroup/update"),
  [invoke.projectGroupMemoryGet]: same("projectGroup/memoryGet"),
  [invoke.projectGroupMemorySave]: same("projectGroup/memorySave"),
  [invoke.projectGroupInstructionsGet]: same("projectGroup/instructionsGet"),
  [invoke.projectGroupInstructionsSave]: same("projectGroup/instructionsSave"),
  [invoke.projectMemoryGet]: same("project/memoryGet"),
  [invoke.projectMemorySave]: same("project/memorySave"),
  [invoke.projectRemove]: same("project/remove"),
  [invoke.projectCloneCheckout]: once("project/clone"),
  // The folder dialog was made for a machine this one controls; here it shows the computer itself.
  [invoke.remoteHostBrowseProjects]: (call, { path }: { path?: string }) => call("project/browse", path ? { path } : {}),
  [invoke.scheduledList]: same("scheduled/list"),
  [invoke.scheduledCreate]: once("scheduled/create"),
  [invoke.scheduledUpdate]: same("scheduled/update"),
  [invoke.scheduledDelete]: byId("scheduled/delete"),
  [invoke.scheduledExecute]: (call, id: string) => call("scheduled/execute", { id }, crypto.randomUUID()),
  [invoke.scheduledListRuns]: same("scheduled/listRuns"),
  /** The text of a conversation, as the page of a scheduled run shows it. */
  [invoke.sessionGet]: async (call, { id: sessionId }: { id: string }) => {
    const { messages } = await call("session/conversation", { sessionId });
    return { session: { id: sessionId, messages: messages.items.map(({ id, role, text }) => ({ id, role, content: text })), hasMoreBefore: messages.nextCursor !== null } };
  },
  // The shared store reads these beside services; the page shows none of them.
  [invoke.appGetOnboarding]: nothing({ showChecklist: false, steps: [] }),
  [invoke.pluginScenicThemesDestinations]: nothing([]),
  [invoke.providersOauthVendors]: same("provider/oauthVendors"),
  [invoke.providersOauthRespond]: same("provider/oauthRespond"),
  [invoke.providersOauthCancel]: (call, loginId: string) => call("provider/oauthCancel", { loginId }),
  [invoke.providersOauthDelete]: (call, providerId: string) => call("provider/oauthDelete", { providerId }),
};

/** Fields this save changed. The rest may be newer on the Host than here. */
export function changedSettings(next: AppSettings, before: AppSettings): Partial<AppSettings> {
  return Object.fromEntries(Object.entries(next).filter(([key, value]) =>
    JSON.stringify(value) !== JSON.stringify(before[key as keyof AppSettings])));
}

/** These reach a service, a program or a download, which the client's own limit would cut short. */
const REQUEST_MS = 60_000;
const INSTALL_MS = 15 * 60_000;
const TARGETS_MS = 60_000;
/** Downloads, and an import that waits for the computer's keychain prompt. */
const LONG = new Set<RacpOperation>(["market/applyUpdates", "update/download", "browserCookie/import",
  "configSync/configure", "configSync/syncNow", "configSync/restore", "configSync/changePassword", "remoteHost/bootstrap", "project/clone"]);
/** The Host answers, then restarts. */
const RESTARTS = new Map<string, RacpOperation>([
  [invoke.updatesInstall, "update/install"], [invoke.storageClearCache, "storage/clearCache"], [invoke.storageRemoveBackup, "storage/removeBackup"],
]);

export function createRacpBridge({ call: request, ...options }: { call: RacpCall; savedSettings(): AppSettings | null | undefined; signInHint?(): string;
  /** The Host has agreed to restart; what the page shows is out of date once it is back. */
  restarting?(): void;
  /** Let the user choose a folder on the computer; `null` when they do not. */
  pickFolder?(): Promise<string | null>;
  /** Let the user choose a file on this device and upload it; `null` when they do not. */
  uploadPicked?(accept: string): Promise<string | null>;
}) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const emit = (channel: string, payload: unknown) => { for (const listener of listeners.get(channel) ?? []) listener(payload); };

  const call: RacpCall = (operation, params, key, timeoutMs) =>
    request(operation, params, key, timeoutMs ?? (LONG.has(operation) ? INSTALL_MS : REQUEST_MS));
  const liveVoice = createLiveVoiceBridge({ call, emit });
  /** Installs this page is waiting for. */
  const installing = new Set<string>();
  async function followInstalls(): Promise<void> {
    for (const id of installing) {
      const { progress } = await call("market/installProgress", { id });
      if (progress && installing.has(id)) emit(event.pluginInstallProgress, progress);
    }
  }
  /** Sign-ins this page started, by how many of their events it has shown. */
  const logins = new Map<string, { seen: number; kind: "provider" | "mcp" }>();
  let reading: Promise<void> | null = null;
  let again = false;

  async function readLogins(): Promise<void> {
    for (const [loginId, { seen, kind }] of logins) {
      const { events } = await call(`${kind}/oauthEvents`, { loginId, after: seen });
      logins.set(loginId, { seen: seen + events.length, kind });
      for (const login of events) {
        if (login.kind === "done" || login.kind === "error" || login.kind === "cancelled") logins.delete(loginId);
        emit(kind === "mcp" ? event.mcpOauth : event.providersOauth, forThisDevice(login));
      }
    }
  }
  /** One read at a time, so events keep their order; a notice during one asks for another. */
  function followLogins(): void {
    if (!logins.size) return;
    if (reading) { again = true; return; }
    reading = readLogins().catch(() => undefined).finally(() => {
      reading = null;
      if (again) { again = false; followLogins(); }
    });
  }
  /** The vendor sends the browser back to the computer, which this device cannot reach. */
  const forThisDevice = <T extends OAuthLoginEvent | McpOAuthLoginEvent>(login: T): T =>
    login.kind === "authUrl" && options.signInHint
      ? { ...login, instructions: [login.instructions, options.signInHint()].filter(Boolean).join(" ") } : login;

  /** The scheduled page asks for both lists every few seconds, and they rarely change. */
  let targets: { at: number; read: Promise<RacpResult<"scheduled/targets">> } | null = null;
  const readTargets = () => {
    if (!targets || Date.now() - targets.at > TARGETS_MS) {
      const read = call("scheduled/targets", {});
      targets = { at: Date.now(), read };
      read.catch(() => { targets = null; });
    }
    return targets.read;
  };

  async function run(channel: string, args: unknown[]): Promise<unknown> {
    if (channel === invoke.projectPickFolders && options.pickFolder) {
      const folder = await options.pickFolder();
      return { folders: folder ? [folder] : [], canceled: !folder };
    }
    if (liveVoice.handles(channel)) return liveVoice.invoke(channel, args[0] as Record<string, unknown>);
    const restart = RESTARTS.get(channel);
    if (restart) {
      const result = await call(restart, (args[0] ?? {}) as RacpParams<typeof restart>);
      options.restarting?.();
      return result;
    }
    if (channel === invoke.sessionList) return { sessions: (await readTargets()).sessions };
    if (channel === invoke.projectList) return { projects: (await readTargets()).projects };
    if (channel === invoke.settingsSet) {
      const next = args[0] as AppSettings;
      const before = options.savedSettings();
      const patch = before ? changedSettings(next, before) : next;
      return Object.keys(patch).length ? call("setting/set", { patch }) : { ok: true };
    }
    if (channel === invoke.marketInstall) {
      const input = args[0] as RacpParams<"market/install">;
      installing.add(input.id);
      try {
        return await call("market/install", input, crypto.randomUUID(), INSTALL_MS);
      } catch (error) {
        // The last report names the mirrors that were tried.
        await followInstalls().catch(() => undefined);
        throw error;
      } finally {
        installing.delete(input.id);
      }
    }
    if (options.uploadPicked && (channel === invoke.pluginInstallFromPackage || channel === invoke.skillImport)) {
      const { level, projectPath, sourceKind } = (args[0] ?? {}) as AgentCapabilityQuery & { sourceKind?: string };
      if (sourceKind !== "dir") {
        const plugin = channel === invoke.pluginInstallFromPackage;
        // iOS greys out files whose extension it does not know, so a package is not filtered.
        const attachmentId = await options.uploadPicked(plugin ? "" : ".md,.markdown,text/markdown,text/plain");
        if (!attachmentId) return { canceled: true };
        return plugin
          ? call("plugin/installFromPackage", { attachmentId }, crypto.randomUUID(), INSTALL_MS)
          : call("skill/import", { attachmentId, ...(level ? { level } : {}), ...(projectPath ? { projectPath } : {}) }, crypto.randomUUID());
      }
    }
    if (channel === invoke.providersOauthStart) {
      const { loginId } = await call("provider/oauthStart", { vendorId: args[0] as string }, crypto.randomUUID());
      logins.set(loginId, { seen: 0, kind: "provider" });
      setTimeout(followLogins);
      return { loginId };
    }
    if (channel === invoke.mcpOauthStart) {
      const { loginId } = await call("mcp/oauthStart", args[0] as { id: string } & Partial<AgentCapabilityQuery>, crypto.randomUUID());
      logins.set(loginId, { seen: 0, kind: "mcp" });
      setTimeout(followLogins);
      return { ok: true, loginId };
    }
    const route = Object.hasOwn(routes, channel) ? routes[channel]! : null;
    if (!route) throw Object.assign(new Error("This is only available on the computer."), { code: "CAPABILITY_UNAVAILABLE" });
    return (route as (call: RacpCall, ...input: unknown[]) => Promise<unknown>)(call, ...args);
  }

  return {
    /** A Host change notice, as the event Desktop's own pages listen for. */
    hostChanged(topic?: string) {
      if (!topic || topic === "provider" || topic === "mcp") followLogins();
      if (topic === "pluginInstall") void followInstalls().catch(() => undefined);
      if (!topic || topic === "project") targets = null;
      if (!topic || topic === "update") void call("update/getState", {}).then((state) => emit(event.updatesState, state)).catch(() => undefined);
      if (!topic || topic === "configSync") void call("configSync/getState", {}).then((state) => emit(event.configSyncChanged, state)).catch(() => undefined);
      if (topic === "configSyncProgress") void call("configSync/progress", {}).then(({ progress }) => progress && emit(event.configSyncProgress, progress)).catch(() => undefined);
      if (!topic || topic === "remoteHost" || topic === "project") emit(event.sessionsChanged, {});
      if (!topic || topic === "computer") void call("computer/grantDescribe", {}).then((state) => emit(event.computerGrantChanged, state)).catch(() => undefined);
      if (!topic || topic === "plugin") emit(event.pluginChanged, {});
    },
    bridge: {
      async invoke<T>(channel: string, ...args: unknown[]): Promise<Result<T>> {
        try {
          return { ok: true, data: await run(channel, args) as T };
        } catch (error) {
          const { code, message } = error as { code?: string; message?: string };
          return { ok: false, error: { code: code ?? "INTERNAL", message: message ?? String(error), retriable: false } } as Result<T>;
        }
      },
      on(channel: string, listener: (...args: unknown[]) => void) {
        const set = listeners.get(channel) ?? new Set();
        listeners.set(channel, set.add(listener));
        return () => { set.delete(listener); };
      },
      channels: IPC,
      remote: true,
      platform: "linux" as NodeJS.Platform,
      locale: navigator.language,
    },
  };
}
