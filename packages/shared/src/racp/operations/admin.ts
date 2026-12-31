import Type from "typebox";

import type { CommandShellCatalog } from "../../command-shells.js";
import type { ModelConfigImportCandidate } from "../../model-config-import.js";
import { JEV_API_KEY_SECRET_REF } from "../../secret-refs.js";
import type { ModelBinding, ModelInfo, ThinkingLevel } from "../../types/models.js";
import type { PluginProviderCatalogMeta } from "../../types/plugins.js";
import type { OAuthLoginEvent, OAuthVendor, ProviderPublic } from "../../types/providers.js";
import type { AppSettings, JevKeyCheckResult } from "../../types/settings.js";
import { capabilityOperations } from "./capabilities.js";
import { pluginOperations } from "./plugins.js";
import { pluginUiOperations } from "./plugin-ui.js";
import { agentWorkOperations } from "./agent-work.js";
import { browserOperations } from "./browser.js";
import { liveVoiceOperations } from "./live-voice.js";
import { conversationOperations } from "./conversations.js";
import { projectOperations } from "./projects.js";
import { scheduledOperations } from "./scheduled.js";
import { configSyncOperations, remoteHostOperations } from "./sync.js";
import { notificationOperations, systemOperations } from "./system.js";
import { EmptyParams, Id, OkResult, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

/** An object whose shape host-core validates; the wire only bounds what it is. */
const record = <T>() => Type.Unsafe<T>({ type: "object" });
const Text = Type.String({ maxLength: 8192 });
/** Write-only: no result, event, error or log carries one back (ADR racp-unified-control). */
const Secret = Type.String({ maxLength: 16_384 });
const Headers = Type.Record(Type.String({ maxLength: 256 }), Text);
const ProviderId = Type.Object({ id: Id }, strict);
const SecretRef = Type.Object({ secretRef: Type.Literal(JEV_API_KEY_SECRET_REF) }, strict);

const providerFields = {
  vendorKey: Type.Optional(Text),
  type: Type.Optional(Type.Union([Type.Literal("native"), Type.Literal("openai_compatible"), Type.Literal("custom")])),
  protocol: Type.Optional(Text),
  baseUrl: Type.Optional(Text),
  authKind: Type.Optional(Text),
  models: Type.Optional(Type.Array(record<ModelBinding>(), { maxItems: 2000 })),
  defaultModelId: Type.Optional(Text),
  secretValue: Type.Optional(Secret),
  apiStyle: Type.Optional(Text),
  oauthAccountLabel: Type.Optional(Text),
  headers: Type.Optional(Headers),
  supportsReasoning: Type.Optional(Type.Boolean()),
  supportedThinkingLevels: Type.Optional(Type.Array(Type.Unsafe<ThinkingLevel>({ type: "string" }), { maxItems: 32 })),
  contextWindow: Type.Optional(Type.Number()),
  maxOutputTokens: Type.Optional(Type.Number()),
  temperature: Type.Optional(Type.Number()),
};

export type RacpModelCatalogStatus = {
  loaded: boolean; source: "bundled" | "remote" | "empty"; fetchedAt?: string; providerCount: number; modelCount: number; lastError?: string;
};
export type RacpModelList = { models: ModelInfo[]; source?: string; error?: unknown } & Record<string, unknown>;

/** Settings of the whole installation, for its owner. */
export const adminOperations = {
  ...capabilityOperations,
  ...pluginOperations,
  ...scheduledOperations,
  ...systemOperations,
  ...notificationOperations,
  ...projectOperations,
  ...conversationOperations,
  ...agentWorkOperations,
  ...browserOperations,
  ...pluginUiOperations,
  ...liveVoiceOperations,
  ...configSyncOperations,
  ...remoteHostOperations,
  "provider/list": defineOperation({
    role: "owner", idempotency: "none", params: EmptyParams, result: typed<{ providers: ProviderPublic[] }>(),
  }),
  "provider/reorder": defineOperation({
    role: "owner", idempotency: "natural",
    params: Type.Object({ id: Id, targetId: Id, placement: Type.Union([Type.Literal("before"), Type.Literal("after")]) }, strict),
    result: OkResult,
  }),
  "provider/create": defineOperation({
    role: "owner", idempotency: "key",
    params: Type.Object({ name: Text, ...providerFields }, strict), result: typed<{ provider: ProviderPublic }>(),
  }),
  "provider/update": defineOperation({
    role: "owner", idempotency: "natural",
    params: Type.Object({ id: Id, name: Type.Optional(Text), enabled: Type.Optional(Type.Boolean()), ...providerFields }, strict),
    result: typed<{ provider: ProviderPublic | null }>(),
  }),
  "provider/setModelContextPercent": defineOperation({
    role: "owner", idempotency: "natural",
    params: Type.Object({ providerId: Id, modelId: Id, percent: Type.Integer({ minimum: 1, maximum: 100 }) }, strict),
    result: typed<{ provider: ProviderPublic }>(),
  }),
  "provider/delete": defineOperation({ role: "owner", idempotency: "natural", params: ProviderId, result: OkResult }),
  /** Without a value, clears the key. */
  "provider/setSecret": defineOperation({
    role: "owner", idempotency: "natural",
    params: Type.Object({ id: Id, secretValue: Type.Optional(Secret) }, strict), result: typed<{ provider: ProviderPublic | null }>(),
  }),
  "provider/testConnection": defineOperation({
    role: "owner", idempotency: "none", params: ProviderId,
    result: typed<{ ok: boolean; network?: string; status?: number; errorCode?: string; message?: string }>(),
  }),
  /** `apiKey` tries an unsaved service; a saved one uses its stored key. */
  "provider/listModels": defineOperation({
    role: "owner", idempotency: "none",
    params: Type.Object({
      providerId: Type.Optional(Id), baseUrl: Type.Optional(Text), apiKey: Type.Optional(Secret), apiStyle: Type.Optional(Text),
      headers: Type.Optional(Headers), source: Type.Optional(Type.Union([Type.Literal("cache"), Type.Literal("refresh")])),
    }, strict),
    result: typed<RacpModelList>(),
  }),
  "provider/lookupModel": defineOperation({
    role: "owner", idempotency: "none",
    params: Type.Object({ modelId: Text, baseUrl: Type.Optional(Text), providerId: Type.Optional(Text), vendorKey: Type.Optional(Text) }, strict),
    result: typed<{ info: ModelInfo | null }>(),
  }),
  "provider/refreshModelCatalog": defineOperation({
    role: "owner", idempotency: "natural", params: EmptyParams, result: typed<{ refreshed: boolean; status: RacpModelCatalogStatus }>(),
  }),
  "provider/modelCatalogStatus": defineOperation({
    role: "owner", idempotency: "none", params: EmptyParams, result: typed<{ status: RacpModelCatalogStatus }>(),
  }),
  "provider/oauthVendors": defineOperation({
    role: "owner", idempotency: "none", params: EmptyParams, result: typed<{ vendors: OAuthVendor[] }>(),
  }),
  /** The Host opens no browser: the device shows the vendor's page itself. */
  "provider/oauthStart": defineOperation({
    role: "owner", idempotency: "key", params: Type.Object({ vendorId: Id }, strict), result: Type.Object({ loginId: Type.String() }),
  }),
  /** Progress after the first `after` events, for the device that started the sign-in. */
  "provider/oauthEvents": defineOperation({
    role: "owner", idempotency: "none",
    params: Type.Object({ loginId: Id, after: Type.Integer({ minimum: 0 }) }, strict), result: typed<{ events: OAuthLoginEvent[] }>(),
  }),
  /** Without a value, cancels the sign-in. */
  "provider/oauthRespond": defineOperation({
    role: "owner", idempotency: "natural",
    params: Type.Object({ loginId: Id, promptId: Id, value: Type.Optional(Secret) }, strict), result: OkResult,
  }),
  "provider/oauthCancel": defineOperation({
    role: "owner", idempotency: "natural", params: Type.Object({ loginId: Id }, strict), result: OkResult,
  }),
  "provider/oauthDelete": defineOperation({
    role: "owner", idempotency: "natural", params: Type.Object({ providerId: Id }, strict), result: OkResult,
  }),
  "plugin/providerCatalog": defineOperation({
    role: "owner", idempotency: "none", params: EmptyParams, result: typed<{ entries: PluginProviderCatalogMeta[] }>(),
  }),
  "modelConfig/importScan": defineOperation({
    role: "owner", idempotency: "none", params: EmptyParams, result: typed<{ providers: ModelConfigImportCandidate[] }>(),
  }),
  "modelConfig/importRun": defineOperation({
    role: "owner", idempotency: "key",
    params: Type.Object({ items: Type.Array(record<ModelConfigImportCandidate>(), { maxItems: 500 }) }, strict), result: typed<{ imported: number; skipped: number; failed: number }>(),
  }),
  /** A proxy password arrives as `REDACTED_PROXY_PASSWORD`. */
  "setting/get": defineOperation({ role: "owner", idempotency: "none", params: EmptyParams, result: typed<{ settings: AppSettings }>() }),
  /** Only the fields to change, so two open clients do not undo each other. */
  "setting/set": defineOperation({
    role: "owner", idempotency: "natural", params: Type.Object({ patch: record<Partial<AppSettings>>() }, strict), result: OkResult,
  }),
  "network/testProxy": defineOperation({
    role: "owner", idempotency: "none",
    params: Type.Object({ settings: record<NonNullable<AppSettings["networkProxy"]>>() }, strict),
    result: Type.Object({ ok: Type.Boolean(), error: Type.Optional(Type.String()) }),
  }),
  "commandShell/list": defineOperation({ role: "owner", idempotency: "none", params: EmptyParams, result: typed<CommandShellCatalog>() }),
  "secret/set": defineOperation({
    role: "owner", idempotency: "natural", params: Type.Object({ ...SecretRef.properties, value: Secret }, strict), result: OkResult,
  }),
  "secret/delete": defineOperation({ role: "owner", idempotency: "natural", params: SecretRef, result: OkResult }),
  "secret/has": defineOperation({ role: "owner", idempotency: "none", params: SecretRef, result: Type.Object({ has: Type.Boolean() }) }),
  "jev/test": defineOperation({
    role: "owner", idempotency: "none", params: Type.Object({ apiKey: Secret }, strict), result: typed<JevKeyCheckResult>(),
  }),
};
