/**
 * `window.piDesktop` for the Settings pages in a browser. Desktop components
 * call one bridge with a channel name; here each channel they use maps to one
 * RACP operation. A channel without a mapping fails like an unavailable feature.
 */
import { IPC, type AppSettings, type OAuthLoginEvent, type Result } from "@pi-desktop/shared";
import type { RacpOperation, RacpParams, RacpResult } from "@pi-desktop/shared/racp";

export type RacpCall = <K extends RacpOperation>(operation: K, params: RacpParams<K>, idempotencyKey?: string) => Promise<RacpResult<K>>;
type Route = (call: RacpCall, ...args: never[]) => Promise<unknown>;

/** The common case: the channel's one argument is the operation's parameters. */
const same = <K extends RacpOperation>(operation: K): Route =>
  (call, params?: RacpParams<K>) => call(operation, (params ?? {}) as RacpParams<K>);
const byId = <K extends "provider/delete" | "provider/testConnection">(operation: K): Route =>
  (call, id: string) => call(operation, { id } as RacpParams<K>);
const nothing = (value: unknown): Route => async () => value;

const { invoke, event } = IPC;
const routes: Record<string, Route> = {
  [invoke.settingsGet]: async (call) => (await call("setting/get", {})).settings,
  [invoke.networkProxyTest]: (call, settings: NonNullable<AppSettings["networkProxy"]>) => call("network/testProxy", { settings }),
  [invoke.commandShellList]: same("commandShell/list"),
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
  // The shared store reads these beside services; the page shows none of them.
  [invoke.sessionList]: nothing({ sessions: [] }),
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

export function createRacpBridge(options: { call: RacpCall; savedSettings(): AppSettings | null | undefined; signInHint?(): string }) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const emit = (channel: string, payload: unknown) => { for (const listener of listeners.get(channel) ?? []) listener(payload); };

  /** Sign-ins this page started, by how many of their events it has shown. */
  const logins = new Map<string, number>();
  let reading: Promise<void> | null = null;
  let again = false;

  async function readLogins(): Promise<void> {
    for (const [loginId, seen] of logins) {
      const { events } = await options.call("provider/oauthEvents", { loginId, after: seen });
      logins.set(loginId, seen + events.length);
      for (const login of events) {
        if (login.kind === "done" || login.kind === "error" || login.kind === "cancelled") logins.delete(loginId);
        emit(event.providersOauth, forThisDevice(login));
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
  const forThisDevice = (login: OAuthLoginEvent): OAuthLoginEvent =>
    login.kind === "authUrl" && options.signInHint
      ? { ...login, instructions: [login.instructions, options.signInHint()].filter(Boolean).join(" ") } : login;

  async function run(channel: string, args: unknown[]): Promise<unknown> {
    if (channel === invoke.settingsSet) {
      const next = args[0] as AppSettings;
      const before = options.savedSettings();
      const patch = before ? changedSettings(next, before) : next;
      return Object.keys(patch).length ? options.call("setting/set", { patch }) : { ok: true };
    }
    if (channel === invoke.providersOauthStart) {
      const { loginId } = await options.call("provider/oauthStart", { vendorId: args[0] as string }, crypto.randomUUID());
      logins.set(loginId, 0);
      setTimeout(followLogins);
      return { loginId };
    }
    const route = Object.hasOwn(routes, channel) ? routes[channel]! : null;
    if (!route) throw Object.assign(new Error("This is only available on the computer."), { code: "CAPABILITY_UNAVAILABLE" });
    return (route as (call: RacpCall, ...input: unknown[]) => Promise<unknown>)(options.call, ...args);
  }

  return {
    /** A Host change notice, as the event Desktop's own pages listen for. */
    hostChanged(topic?: string) {
      if (!topic || topic === "provider") followLogins();
      if (topic === "plugin") emit(event.pluginChanged, {});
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
      platform: "linux" as NodeJS.Platform,
      locale: navigator.language,
    },
  };
}
