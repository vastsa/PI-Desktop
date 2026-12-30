/** Installed plugins and the marketplace for the owner's devices. */
import { RacpError } from "@pi-desktop/agent-host";
import type { RacpAdminAccess } from "@pi-desktop/racp";
import {
  IPC, REDACTED_VALUE, type PluginInstallProgress, type PluginInstallResult, type PluginPermissionReview, type PluginScenicThemesDestinationMeta, type PluginServiceStatus, type PluginTheme, type PluginSettingDefinition,
  type PluginSummary,
} from "@pi-desktop/shared";
import type { HostUploads } from "./admin";
import type { Scrub } from "./login-mailbox";

type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;

/** Manifests do not mark credentials, so the setting's own name has to. */
const CREDENTIAL = /(api|access|private|secret|auth)[-_ ]?key|token|secret|passw(or)?d|passphrase|credential|cookie|密钥|令牌|密码/i;
const isCredential = ({ key, title, type }: PluginSettingDefinition) =>
  (type === "string" || type === "json") && (CREDENTIAL.test(key) || CREDENTIAL.test(title ?? ""));
const isSet = (value: unknown) => value !== undefined && value !== null && value !== "";

const redact = (settings: PluginSettingDefinition[]): PluginSettingDefinition[] =>
  settings.map((setting) => isCredential(setting) && isSet(setting.value) ? { ...setting, value: REDACTED_VALUE } : setting);
/** A plugin record carries its settings wherever it appears. */
const clean = <T extends { settings?: PluginSettingDefinition[] } | undefined>(plugin: T): T =>
  plugin?.settings ? { ...plugin, settings: redact(plugin.settings) } : plugin;
const cleanResult = (result: PluginInstallResult): PluginInstallResult => ({ ...result, plugin: clean(result.plugin) });

export function createPluginOperations({ invoke, scrub, uploads }: { invoke: Invoke; scrub: Scrub; uploads: HostUploads }) {
  const progress = new Map<string, PluginInstallProgress>();
  const ok = async (work: Promise<unknown>) => { await work; return { ok: true }; };
  const settingsOf = async (id: string) => (await invoke<{ settings: PluginSettingDefinition[] }>(IPC.invoke.pluginSettingsGet, id)).settings;

  return {
    observe(event: PluginInstallProgress): void {
      progress.set(event.pluginId, event);
    },
    operations: {
      "plugin/list": async () => ({ plugins: (await invoke<{ plugins: PluginSummary[] }>(IPC.invoke.pluginList)).plugins.map(clean) }),
      "plugin/services": async () => ({ services: await invoke<PluginServiceStatus[]>(IPC.invoke.pluginServices) }),
      "plugin/themes": async () => ({ themes: await invoke<PluginTheme[]>(IPC.invoke.pluginThemes) }),
      "plugin/scenicThemesDestinations": async () => ({ destinations: await invoke<PluginScenicThemesDestinationMeta[]>(IPC.invoke.pluginScenicThemesDestinations) }),
      "plugin/scenicThemesSetBlur": (input) => ok(invoke(IPC.invoke.pluginScenicThemesSetBlur, input)),
      "plugin/enable": ({ id }) => ok(invoke(IPC.invoke.pluginEnable, id)),
      "plugin/disable": ({ id }) => ok(invoke(IPC.invoke.pluginDisable, id)),
      "plugin/uninstall": ({ id }) => ok(invoke(IPC.invoke.pluginUninstall, id)),
      "plugin/setAutoUpdate": (input) => ok(invoke(IPC.invoke.pluginSetAutoUpdate, input)),
      "plugin/setScope": (input) => ok(invoke(IPC.invoke.pluginSetScope, input)),
      "plugin/settingsGet": async ({ id }) => ({ settings: redact(await settingsOf(id)) }),
      "plugin/settingsSet": async ({ id, settings }) => {
        const saved = await settingsOf(id);
        const next = Object.fromEntries(Object.entries(settings).map(([key, value]) => {
          const known = saved.find((setting) => setting.key === key);
          return [key, value === REDACTED_VALUE && known && isCredential(known) ? known.value : value];
        }));
        const secrets = saved.filter(isCredential).flatMap(({ key, value }) => [value, next[key]])
          .filter((value): value is string => typeof value === "string" && value.length >= 8);
        try {
          return { settings: redact((await invoke<{ settings: PluginSettingDefinition[] }>(IPC.invoke.pluginSettingsSet, { id, settings: next })).settings) };
        } catch (error) {
          const { code, message } = error as RacpError;
          throw new RacpError(code ?? "INTERNAL", scrub(message ?? "the request failed", secrets));
        }
      },
      "plugin/reload": async ({ id }) => {
        const { review } = await invoke<{ review?: PluginPermissionReview }>(IPC.invoke.pluginReload, id);
        return review ? { review } : {};
      },
      "plugin/reloadConfirm": (input) => ok(invoke(IPC.invoke.pluginReloadConfirm, input)),
      "plugin/installFromPackage": ({ attachmentId }, { subject }) => uploads.consume(attachmentId, subject, async (uploadPath) => (
        { result: cleanResult((await invoke<{ result: PluginInstallResult }>(IPC.invoke.pluginInstallFromPackage, { uploadPath })).result) })),

      "market/refresh": (input) => invoke(IPC.invoke.marketRefresh, input),
      "market/search": (input) => invoke(IPC.invoke.marketSearch, input),
      "market/browse": ({ query }) => invoke(IPC.invoke.marketBrowse, query),
      "market/getDetail": ({ id }) => invoke(IPC.invoke.marketGetDetail, id),
      "market/install": async (input) => {
        progress.delete(input.id);
        return { result: cleanResult((await invoke<{ result: PluginInstallResult }>(IPC.invoke.marketInstall, input)).result) };
      },
      "market/installProgress": async ({ id }) => ({ progress: progress.get(id) ?? null }),
      "market/cancelInstall": (input) => invoke(IPC.invoke.marketCancelInstall, input),
      "market/checkUpdates": async (input) => {
        const result = await invoke<{ updates: unknown[]; plugins: PluginSummary[] }>(IPC.invoke.marketCheckUpdates, input);
        return { ...result, plugins: (result.plugins ?? []).map(clean) };
      },
      "market/applyUpdates": async (input) => {
        const result = await invoke<{ results: PluginInstallResult[]; plugins: PluginSummary[] }>(IPC.invoke.marketApplyUpdates, input);
        return { ...result, results: (result.results ?? []).map(cleanResult), plugins: (result.plugins ?? []).map(clean) };
      },
      "market/reviewSummaries": (input) => invoke(IPC.invoke.marketReviewSummaries, input),
      "market/reviewTickers": (input) => invoke(IPC.invoke.marketReviewTickers, input),
      "market/reviews": ({ query }) => invoke(IPC.invoke.marketReviews, query),
    } satisfies RacpAdminAccess,
  };
}
