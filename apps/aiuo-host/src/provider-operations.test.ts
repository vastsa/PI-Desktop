import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ModelInfo, ProviderPublic } from "@pi-desktop/shared";
import { createAiuoHostAdmin } from "./admin-operations.js";
import type { FetchLike } from "./model-discovery.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function makeProvider(overrides: Partial<ProviderPublic> = {}): ProviderPublic {
  return {
    id: "p1",
    name: "OpenAI",
    vendorKey: "openai",
    type: "openai_compatible",
    protocol: "openai_compatible",
    enabled: true,
    baseUrl: "https://api.example.test/v1",
    authKind: "api_key",
    hasSecret: true,
    hasOauth: false,
    models: [
      {
        id: "gpt-steady",
        contextWindow: 128_000,
        maxTokens: 8_192,
        thinkingLevels: ["off"],
        defaultThinkingLevel: "off",
      },
    ],
    defaultModelId: "gpt-steady",
    apiStyle: "chat_completions",
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function createFakeHost(initial: {
  providers?: ProviderPublic[];
  secrets?: Record<string, string>;
  settings?: Record<string, unknown>;
  cachedModels?: Record<string, ModelInfo[]>;
} = {}) {
  const providers = new Map<string, ProviderPublic>((initial.providers ?? []).map((p) => [p.id, { ...p }]));
  const secrets = new Map<string, string>(Object.entries(initial.secrets ?? {}));
  const settings: Record<string, unknown> = { ...(initial.settings ?? {}) };
  const cachedModels = new Map<string, ModelInfo[]>(Object.entries(initial.cachedModels ?? {}));
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let seq = providers.size;

  const host = {
    async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push({ method, params });
      switch (method) {
        case "providers.list": {
          const includeDisabled = params.includeDisabled === true;
          const rows = [...providers.values()].filter((row) => includeDisabled || row.enabled);
          return { providers: rows } as T;
        }
        case "providers.get":
          return { provider: providers.get(String(params.id)) ?? null } as T;
        case "providers.create": {
          seq += 1;
          const id = `p${seq}`;
          const secretValue = typeof params.secretValue === "string" ? params.secretValue : "";
          if (secretValue) secrets.set(id, secretValue);
          const models = Array.isArray(params.models)
            ? (params.models as ProviderPublic["models"])
            : typeof params.defaultModelId === "string" && params.defaultModelId
              ? [{ id: params.defaultModelId, contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: [] }]
              : [];
          const row = makeProvider({
            id,
            name: String(params.name ?? "Provider"),
            vendorKey: String(params.vendorKey ?? "custom"),
            baseUrl: typeof params.baseUrl === "string" ? params.baseUrl : undefined,
            authKind: String(params.authKind ?? "api_key_and_base_url"),
            hasSecret: Boolean(secretValue),
            apiStyle: typeof params.apiStyle === "string" ? params.apiStyle : undefined,
            models,
            defaultModelId: typeof params.defaultModelId === "string" ? params.defaultModelId : models[0]?.id,
          });
          providers.set(id, row);
          return { provider: row } as T;
        }
        case "providers.update": {
          const id = String(params.id);
          const current = providers.get(id);
          if (!current) return { provider: null } as T;
          if (typeof params.secretValue === "string" && params.secretValue) secrets.set(id, params.secretValue);
          const next: ProviderPublic = {
            ...current,
            ...(typeof params.name === "string" ? { name: params.name } : {}),
            ...(typeof params.enabled === "boolean" ? { enabled: params.enabled } : {}),
            ...(Array.isArray(params.models) ? { models: params.models as ProviderPublic["models"] } : {}),
            ...(typeof params.defaultModelId === "string" ? { defaultModelId: params.defaultModelId } : {}),
            hasSecret: secrets.has(id),
          };
          providers.set(id, next);
          return { provider: next } as T;
        }
        case "providers.setSecret": {
          const id = String(params.id);
          const current = providers.get(id);
          if (!current) return { provider: null } as T;
          const secretValue = typeof params.secretValue === "string" ? params.secretValue : "";
          if (secretValue) secrets.set(id, secretValue);
          else secrets.delete(id);
          const next = { ...current, hasSecret: Boolean(secretValue) };
          providers.set(id, next);
          return { provider: next } as T;
        }
        case "providers.getSecret":
          return { value: secrets.get(String(params.id)) ?? undefined } as T;
        case "providers.testConnection": {
          const row = providers.get(String(params.id));
          if (!row) return { ok: false, message: "not found" } as T;
          if (row.authKind !== "none" && !row.hasSecret) return { ok: false, message: "missing api key" } as T;
          return { ok: true } as T;
        }
        case "providers.listModels":
          return { models: cachedModels.get(String(params.providerId)) ?? [] } as T;
        case "providers.cacheModels": {
          const rows = Array.isArray(params.models) ? (params.models as ModelInfo[]) : [];
          cachedModels.set(String(params.providerId), rows);
          return { models: rows } as T;
        }
        case "providers.setModelContextPercent": {
          const row = providers.get(String(params.providerId));
          if (!row) throw Object.assign(new Error("Provider not found"), { errorCode: "NOT_FOUND" });
          const next: ProviderPublic = {
            ...row,
            models: row.models.map((m) =>
              m.id === params.modelId ? { ...m, contextWindowPercent: Number(params.percent) } : m,
            ),
          };
          providers.set(row.id, next);
          return { provider: next } as T;
        }
        case "settings.get":
          return { ...settings } as T;
        case "settings.set":
          Object.assign(settings, params);
          return { ok: true } as T;
        case "project.group.create":
          return { group: { id: "pg_1", name: params.name, primaryPath: (params.folders as string[])[0], roots: [] } } as T;
        case "project.group.update":
          return { group: { id: params.groupId, name: params.name, primaryPath: params.primary ?? (params.folders as string[])[0], roots: [] } } as T;
        case "project.memory.get":
        case "project.memory.set":
          return { memory: { content: "", entries: [] } } as T;
        case "projects.remove":
          return { removed: true, sessionsRemoved: 0 } as T;
        default:
          throw new Error(`unexpected ${method}`);
      }
    },
  };

  return { host, calls, settings, cachedModels, providers };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("aiuo-host provider and admin operations", () => {
  it("discovers models for OpenAI (with /v1 fallback and suffix stripping), Anthropic, and Google", async () => {
    const { host } = createFakeHost();
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchFn: FetchLike = async (url, init) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      seen.push({ url, headers });
      if (url === "https://custom.example.test/models") return jsonResponse({ error: "not found" }, 404);
      if (url === "https://custom.example.test/v1/models") {
        return jsonResponse({ data: [{ id: "gpt-live", context_window: 200_000, max_tokens: 16_384 }] });
      }
      if (url === "https://ant.example.test/v1/models?limit=1000") {
        return jsonResponse({ data: [{ id: "claude-live", display_name: "Claude Live" }] });
      }
      if (url.startsWith("https://gem.example.test/v1beta/models?")) {
        return jsonResponse({
          models: [{ name: "models/gemini-live", displayName: "Gemini Live", inputTokenLimit: 1_000_000, outputTokenLimit: 65_536 }],
        });
      }
      return jsonResponse({}, 404);
    };
    const admin = createAiuoHostAdmin({
      getHost: () => host,
      agentHost: { reorderTurn: async () => ({ ok: true }) },
      changed: () => undefined,
      fetchFn,
    });

    // Host root falls back to /v1 and skips reserved custom Authorization override.
    const openai = await admin["provider/listModels"]!(
      { baseUrl: "https://custom.example.test", apiKey: "sk-oai", headers: { Authorization: "Bearer evil", "X-Custom": "ok" } },
      { subject: "owner", roles: ["owner"] },
    );
    expect(openai.source).toBe("remote");
    expect(openai.effectiveBaseUrl).toBe("https://custom.example.test/v1");
    expect(openai.models).toMatchObject([{ modelId: "gpt-live", contextWindow: 200_000, maxTokens: 16_384 }]);
    expect(seen[1]?.headers.authorization).toBe("Bearer sk-oai");
    expect(seen[1]?.headers["x-custom"]).toBe("ok");

    // Pasted Anthropic /v1/messages URL strips operation and uses x-api-key.
    const anthropic = await admin["provider/listModels"]!(
      { baseUrl: "https://ant.example.test/v1/messages", apiKey: "sk-ant" },
      { subject: "owner", roles: ["owner"] },
    );
    expect(anthropic.source).toBe("remote");
    expect(anthropic.models).toMatchObject([{ modelId: "claude-live", displayName: "Claude Live" }]);
    expect(seen[2]?.headers["x-api-key"]).toBe("sk-ant");
    expect(seen[2]?.headers["anthropic-version"]).toBe("2023-06-01");

    // Google discovery strips `models/` prefix and reads token limits.
    const google = await admin["provider/listModels"]!(
      { baseUrl: "https://gem.example.test/v1beta", apiKey: "sk-gem", apiStyle: "google_generative_ai" },
      { subject: "owner", roles: ["owner"] },
    );
    expect(google.source).toBe("remote");
    expect(google.models).toMatchObject([{ modelId: "gemini-live", displayName: "Gemini Live", contextWindow: 1_000_000, maxTokens: 65_536 }]);
  });

  it("caches discovered models for saved providers, serves cache reads, refuses cross-origin redirects, and scrubs secrets", async () => {
    const saved = makeProvider({ id: "p1", baseUrl: "https://saved.example.test/v1" });
    const { host, cachedModels } = createFakeHost({ providers: [saved], secrets: { p1: "sk-saved-secret-99" } });
    const fetchFn: FetchLike = async (url) => {
      if (url === "https://saved.example.test/v1/models") {
        return jsonResponse({ data: [{ id: "gpt-discovered" }] });
      }
      if (url === "https://redirect.example.test/v1/models") {
        return new Response(null, { status: 302, headers: { location: "https://evil.other.test/v1/models" } });
      }
      throw new Error("dial failed for key sk-draft-leak-77");
    };
    const admin = createAiuoHostAdmin({
      getHost: () => host,
      agentHost: { reorderTurn: async () => ({ ok: true }) },
      changed: () => undefined,
      fetchFn,
    });

    const live = await admin["provider/listModels"]!({ providerId: "p1" }, { subject: "owner", roles: ["owner"] });
    expect(live.source).toBe("remote");
    expect(live.models.map((m) => m.modelId)).toEqual(["gpt-discovered", "gpt-steady"]);
    expect(cachedModels.get("p1")?.map((m) => m.modelId)).toEqual(["gpt-discovered"]);

    const fromCache = await admin["provider/listModels"]!(
      { providerId: "p1", source: "cache" },
      { subject: "owner", roles: ["owner"] },
    );
    expect(fromCache.source).toBe("cache");
    expect(fromCache.models.map((m) => m.modelId).sort()).toEqual(["gpt-discovered", "gpt-steady"]);

    const lookupCached = await admin["provider/lookupModel"]!(
      { providerId: "p1", modelId: "GPT-DISCOVERED" },
      { subject: "owner", roles: ["owner"] },
    );
    expect(lookupCached.info?.modelId).toBe("gpt-discovered");

    const lookupMissing = await admin["provider/lookupModel"]!(
      { modelId: "unknown-model" },
      { subject: "owner", roles: ["owner"] },
    );
    expect(lookupMissing.info).toBeNull();

    const redirected = await admin["provider/listModels"]!(
      { baseUrl: "https://redirect.example.test/v1", apiKey: "sk-stay-home" },
      { subject: "owner", roles: ["owner"] },
    );
    expect(redirected.source).toBe("fallback");
    expect(String(redirected.error)).toContain("left the configured origin");

    const leaked = await admin["provider/listModels"]!(
      { baseUrl: "https://broken.example.test/v1", apiKey: "sk-draft-leak-77" },
      { subject: "owner", roles: ["owner"] },
    );
    expect(leaked.source).toBe("fallback");
    expect(String(leaked.error)).not.toContain("sk-draft-leak-77");
    expect(String(leaked.error)).toContain("***");
  });

  it("tests connections including Anthropic OPTIONS fallback, /v1 candidate fallback, status mapping, OAuth refusal, and secret scrubbing", async () => {
    const pOk = makeProvider({ id: "p-ok", baseUrl: "https://ok.example.test/v1/chat/completions" });
    const pFallback = makeProvider({ id: "p-fallback", baseUrl: "https://bare.example.test" });
    const pAnt = makeProvider({ id: "p-ant", vendorKey: "anthropic", baseUrl: "https://ant.example.test/v1/messages", apiStyle: undefined });
    const pUnauth = makeProvider({ id: "p-401", baseUrl: "https://unauth.example.test/v1" });
    const pRate = makeProvider({ id: "p-429", baseUrl: "https://rate.example.test/v1" });
    const pFail = makeProvider({ id: "p-fail", baseUrl: "https://fail.example.test/v1" });
    const pOauth = makeProvider({ id: "p-oauth", authKind: "oauth", hasSecret: true });
    const { host } = createFakeHost({
      providers: [pOk, pFallback, pAnt, pUnauth, pRate, pFail, pOauth],
      secrets: { "p-ok": "sk-1", "p-fallback": "sk-fb", "p-ant": "sk-2", "p-401": "sk-3", "p-429": "sk-4", "p-fail": "sk-secret+5/=" },
    });
    const fetchFn: FetchLike = async (url, init) => {
      if (url === "https://ok.example.test/v1/models") return jsonResponse({ data: [{ id: "m1" }] });
      if (url === "https://bare.example.test/models") return jsonResponse({}, 404);
      if (url === "https://bare.example.test/v1/models") return jsonResponse({ data: [{ id: "m-bare" }] });
      if (url === "https://ant.example.test/v1/models?limit=1000") return jsonResponse({}, 404);
      if (url === "https://ant.example.test/v1/messages" && init?.method === "OPTIONS") return new Response(null, { status: 204 });
      if (url === "https://unauth.example.test/v1/models") return jsonResponse({}, 401);
      if (url === "https://rate.example.test/v1/models") return jsonResponse({}, 429);
      throw new Error(`boom sk-secret+5/= ${encodeURIComponent("sk-secret+5/=")}`);
    };
    const admin = createAiuoHostAdmin({
      getHost: () => host,
      agentHost: { reorderTurn: async () => ({ ok: true }) },
      changed: () => undefined,
      fetchFn,
    });
    const owner = { subject: "owner", roles: ["owner"] as const };

    expect(await admin["provider/testConnection"]!({ id: "p-ok" }, owner)).toEqual({ ok: true, network: "ok", status: 200 });
    expect(await admin["provider/testConnection"]!({ id: "p-fallback" }, owner)).toEqual({ ok: true, network: "ok", status: 200 });
    expect(await admin["provider/testConnection"]!({ id: "p-ant" }, owner)).toEqual({ ok: true, network: "ok", status: 204 });
    expect(await admin["provider/testConnection"]!({ id: "p-401" }, owner)).toMatchObject({ ok: false, network: "failed", status: 401, errorCode: "PROVIDER_UNAUTHORIZED" });
    expect(await admin["provider/testConnection"]!({ id: "p-429" }, owner)).toMatchObject({ ok: false, network: "failed", status: 429, errorCode: "PROVIDER_RATE_LIMITED" });
    expect(await admin["provider/testConnection"]!({ id: "p-oauth" }, owner)).toMatchObject({ ok: false, network: "failed", errorCode: "MODEL_NOT_CONFIGURED" });
    const failed = await admin["provider/testConnection"]!({ id: "p-fail" }, owner);
    expect(failed).toMatchObject({ ok: false, network: "failed", errorCode: "TIMEOUT" });
    expect(failed.message).not.toContain("sk-secret+5/=");
    expect(failed.message).not.toContain(encodeURIComponent("sk-secret+5/="));
    expect(failed.message).toContain("***");
  });

  it("auto-promotes the first runnable model to default without clobbering an existing valid default", async () => {
    const { host, settings } = createFakeHost();
    const topics: string[] = [];
    const admin = createAiuoHostAdmin({
      getHost: () => host,
      agentHost: { reorderTurn: async () => ({ ok: true }) },
      changed: (topic) => topics.push(topic),
    });
    const owner = { subject: "owner", roles: ["owner"] as const };

    // Created without secret yet: not runnable, so default remains unset.
    const first = await admin["provider/create"]!(
      { name: "First", baseUrl: "https://one.example.test/v1", authKind: "api_key", models: [{ id: "m-one", contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: [] }] },
      owner,
    );
    expect(settings.defaultProviderId).toBeUndefined();

    // Setting its secret makes it runnable and claims default.
    await admin["provider/setSecret"]!({ id: first.provider.id, secretValue: "sk-one" }, owner);
    expect(settings.defaultProviderId).toBe(first.provider.id);
    expect(settings.defaultModelId).toBe("m-one");

    // Adding a second ready provider must NOT overwrite the existing valid default.
    const second = await admin["provider/create"]!(
      { name: "Second", baseUrl: "https://two.example.test/v1", authKind: "none", models: [{ id: "m-two", contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: [] }] },
      owner,
    );
    expect(settings.defaultProviderId).toBe(first.provider.id);
    expect(settings.defaultModelId).toBe("m-one");

    // Disabling the first provider and updating the second promotes the second to default.
    await admin["provider/update"]!({ id: first.provider.id, enabled: false }, owner);
    await admin["provider/update"]!({ id: second.provider.id, name: "Second Updated" }, owner);
    expect(settings.defaultProviderId).toBe(second.provider.id);
    expect(settings.defaultModelId).toBe("m-two");

    // Updating context percent works and notifies provider change.
    const updated = await admin["provider/setModelContextPercent"]!(
      { providerId: second.provider.id, modelId: "m-two", percent: 50 },
      owner,
    );
    expect(updated.provider.models[0]?.contextWindowPercent).toBe(50);
    expect(topics.filter((t) => t === "provider").length).toBeGreaterThanOrEqual(5);
  });

  it("enforces browseRoot containment on projectGroup/create and projectGroup/update", async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "aiuo-host-admin-")));
    dirs.push(scratch);
    const root = join(scratch, "root");
    const inside = join(root, "repo");
    const outside = join(scratch, "outside");
    await mkdir(inside, { recursive: true });
    await mkdir(outside, { recursive: true });

    const { host, calls } = createFakeHost();
    const admin = createAiuoHostAdmin({
      getHost: () => host,
      agentHost: { reorderTurn: async () => ({ ok: true }) },
      changed: () => undefined,
      browseRoot: root,
    });
    const owner = { subject: "owner", roles: ["owner"] as const };

    const created = await admin["projectGroup/create"]!({ name: "Repo", folders: [inside] }, owner);
    expect(created.group.primaryPath).toBe(inside);
    await expect(admin["projectGroup/create"]!({ name: "Escape", folders: [outside] }, owner)).rejects.toMatchObject({
      code: "REMOTE_PATH_FORBIDDEN",
    });
    await expect(
      admin["projectGroup/update"]!({ groupId: "pg_1", name: "Escape", folders: [inside, outside] }, owner),
    ).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });

    await admin["project/memoryGet"]!({ projectPath: inside }, owner);
    expect(calls.at(-1)).toEqual({ method: "project.memory.get", params: { path: inside } });
    await admin["project/remove"]!({ path: inside, deleteGroup: true }, owner);
    expect(calls.at(-1)).toEqual({ method: "projects.remove", params: { path: inside, deleteGroup: true } });
  });

  it("exposes setting/get with proxy password redaction, subagents, background tasks, session moves, and builtin catalog lookup", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const host: HostRpc = {
      async call<T>(method: string, params: Record<string, unknown> = {}) {
        calls.push({ method, params });
        if (method === "settings.get") {
          return {
            defaultMode: "agent",
            networkProxy: { mode: "custom", url: "http://u:proxy-secret-password@proxy.local:8080" },
          } as T;
        }
        if (method === "commandShells.list") return { effective: { id: "bash", available: true }, options: [] } as T;
        if (method === "agents.list") return { subagents: [] } as T;
        if (method === "backgroundTasks.list") return { tasks: [], version: 1 } as T;
        if (method === "session.deleteMessage") return { ok: true, deleted: true, deletedCount: 1 } as T;
        if (method === "session.moveProject") return { ok: true } as T;
        return {} as T;
      },
    };
    const admin = createAiuoHostAdmin({
      getHost: () => host,
      agentHost: { reorderTurn: async () => ({ ok: true }) },
      changed: () => undefined,
      projectPath: async (id) => (id === "pg_1" ? "/srv/repo" : ""),
    });
    const owner = { subject: "owner", roles: ["owner"] as const };

    const settingsResult = await admin["setting/get"]!({}, owner);
    expect(JSON.stringify(settingsResult)).not.toContain("proxy-secret-password");
    expect(await admin["commandShell/list"]!({}, owner)).toMatchObject({ effective: { id: "bash" } });
    expect(await admin["subagent/list"]!({}, owner)).toEqual({ subagents: [] });
    expect(await admin["backgroundTask/list"]!({}, owner)).toEqual({ tasks: [], version: 1 });
    expect(await admin["session/deleteMessage"]!({ sessionId: "s1", messageId: "m1" }, owner)).toEqual({ ok: true, deleted: true, deletedCount: 1 });
    expect(await admin["session/moveProject"]!({ sessionId: "s1", projectId: "pg_1" }, owner)).toEqual({ ok: true });
    expect(calls.at(-1)).toEqual({ method: "session.moveProject", params: { sessionId: "s1", projectPath: "/srv/repo" } });

    const lookedUp = await admin["provider/lookupModel"]!({ modelId: "gemini-2.5-flash", vendorKey: "google" }, owner);
    expect(lookedUp.info).toMatchObject({ modelId: "gemini-2.5-flash", source: "bundled", reasoning: true });
  });
});
