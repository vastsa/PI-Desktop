import Type from "typebox";

import type { ActivationScope } from "../../activation.js";
import type {
  MarketBrowseQuery, MarketBrowseResult, MarketPluginDetail, MarketPluginSummary, PluginInstallResult, PluginReviewPage, PluginReviewQuery, PluginReviewSummary, PluginReviewTicker,
} from "../../types/marketplace.js";
import type {
  PluginInstallProgress, PluginPermissionReview, PluginScenicThemesDestinationMeta, PluginServiceStatus, PluginSettingDefinition, PluginSummary, PluginTheme,
} from "../../types/plugins.js";
import { EmptyParams, Id, OkResult, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

/** An object whose shape host-core validates; the wire only bounds what it is. */
const record = <T>() => Type.Unsafe<T>({ type: "object" });
const Text = Type.String({ maxLength: 8192 });
const ById = Type.Object({ id: Id }, strict);
const Ids = Type.Object({ pluginIds: Type.Array(Id, { maxItems: 1000 }) }, strict);
const Permissions = Type.Array(Text, { maxItems: 500 });

const read = { role: "owner", idempotency: "none" } as const;
const write = { role: "owner", idempotency: "natural" } as const;
const create = { role: "owner", idempotency: "key" } as const;

/**
 * Installed plugins and the marketplace, for the owner. The client shows the
 * permissions and sends the ones its user accepted. A setting whose name says it
 * is a credential arrives as `REDACTED_VALUE`.
 */
export const pluginOperations = {
  "plugin/list": defineOperation({ ...read, params: EmptyParams, result: typed<{ plugins: PluginSummary[] }>() }),
  "plugin/services": defineOperation({ ...read, params: EmptyParams, result: typed<{ services: PluginServiceStatus[] }>() }),
  "plugin/themes": defineOperation({ ...read, params: EmptyParams, result: typed<{ themes: PluginTheme[] }>() }),
  "plugin/scenicThemesDestinations": defineOperation({ ...read, params: EmptyParams, result: typed<{ destinations: PluginScenicThemesDestinationMeta[] }>() }),
  "plugin/scenicThemesSetBlur": defineOperation({ ...write, params: Type.Object({ pluginId: Id, themeId: Id, blur: Type.Integer({ minimum: 0, maximum: 20 }) }, strict), result: OkResult }),
  "plugin/enable": defineOperation({ ...write, params: ById, result: OkResult }),
  "plugin/disable": defineOperation({ ...write, params: ById, result: OkResult }),
  "plugin/uninstall": defineOperation({ ...write, params: ById, result: OkResult }),
  "plugin/setAutoUpdate": defineOperation({ ...write, params: Type.Object({ id: Id, enabled: Type.Boolean() }, strict), result: OkResult }),
  "plugin/setScope": defineOperation({ ...write, params: Type.Object({ id: Id, scope: record<ActivationScope>() }, strict), result: OkResult }),
  "plugin/settingsGet": defineOperation({ ...read, params: ById, result: typed<{ settings: PluginSettingDefinition[] }>() }),
  "plugin/settingsSet": defineOperation({
    ...write, params: Type.Object({ id: Id, settings: record<Record<string, unknown>>() }, strict), result: typed<{ settings: PluginSettingDefinition[] }>(),
  }),
  /** A `review` means nothing was loaded: the manifest asks for more, and `reloadConfirm` is the answer. */
  "plugin/reload": defineOperation({ ...write, params: ById, result: typed<{ review?: PluginPermissionReview }>() }),
  "plugin/reloadConfirm": defineOperation({
    ...write, params: Type.Object({ id: Id, grantedPermissions: Permissions }, strict), result: OkResult,
  }),

  /** A `.piplug` or zip uploaded without a session. Its declared permissions are granted, as on Desktop. */
  "plugin/installFromPackage": defineOperation({
    ...create, params: Type.Object({ attachmentId: Id }, strict), result: typed<{ result: PluginInstallResult }>(),
  }),

  "market/refresh": defineOperation({
    ...write, params: Type.Object({ force: Type.Optional(Type.Boolean()) }, strict), result: typed<{ pluginCount: number } & Record<string, unknown>>(),
  }),
  "market/search": defineOperation({
    ...read, params: Type.Object({ query: Type.Optional(Text), category: Type.Optional(Text) }, strict),
    result: typed<{ plugins: MarketPluginSummary[] } & Record<string, unknown>>(),
  }),
  "market/browse": defineOperation({ ...read, params: Type.Object({ query: record<MarketBrowseQuery>() }, strict), result: typed<MarketBrowseResult>() }),
  "market/getDetail": defineOperation({ ...read, params: ById, result: typed<{ plugin: MarketPluginDetail }>() }),
  /** Answers when the install ends; follow it with `market/installProgress`. */
  "market/install": defineOperation({
    ...create,
    params: Type.Object({
      id: Id, version: Type.Optional(Text), enable: Type.Optional(Type.Boolean()), autoUpdate: Type.Optional(Type.Boolean()),
      grantedPermissions: Type.Optional(Permissions),
    }, strict),
    result: typed<{ result: PluginInstallResult }>(),
  }),
  /** The latest report of an install, refetched after a `pluginInstall` notice. A failed one names the mirrors it tried. */
  "market/installProgress": defineOperation({ ...read, params: ById, result: typed<{ progress: PluginInstallProgress | null }>() }),
  "market/cancelInstall": defineOperation({ ...write, params: ById, result: typed<{ cancelled: boolean; id: string }>() }),
  "market/checkUpdates": defineOperation({
    ...read, params: Type.Object({ refreshRemote: Type.Optional(Type.Boolean()) }, strict), result: typed<{ updates: unknown[]; plugins: PluginSummary[] }>(),
  }),
  "market/applyUpdates": defineOperation({
    ...create, params: Type.Object({ onlyAuto: Type.Optional(Type.Boolean()) }, strict),
    result: typed<{ results: PluginInstallResult[]; plugins: PluginSummary[] }>(),
  }),
  "market/reviewSummaries": defineOperation({ ...read, params: Ids, result: typed<{ summaries: Record<string, PluginReviewSummary> }>() }),
  "market/reviewTickers": defineOperation({ ...read, params: Ids, result: typed<{ tickers: Record<string, PluginReviewTicker> }>() }),
  "market/reviews": defineOperation({ ...read, params: Type.Object({ query: record<PluginReviewQuery>() }, strict), result: typed<PluginReviewPage>() }),
};
