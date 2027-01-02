import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createHeadlessLaunchResolver, resolveProviderEndpoint, type HostProviderRecord } from "./launch-resolver.js";

type Call = { method: string; params: Record<string, unknown> };

function hostWith(providers: HostProviderRecord[], secrets: Record<string, string> = {}) {
  const calls: Call[] = [];
  return {
    calls,
    host: {
      async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
        calls.push({ method, params });
        switch (method) {
          case "commandShells.list":
            return {
              configuredId: null,
              effective: { id: "bash", label: "bash", available: true, dialect: "posix", isDefault: true },
              fallback: true,
              choices: [{ id: "bash", label: "bash", available: true, dialect: "posix", isDefault: true }],
            } as T;
          case "providers.list":
            return { providers } as T;
          case "providers.getSecret":
            return { value: secrets[String(params.id)] } as T;
          case "skills.active":
            return { skills: [{ id: "review", name: "Review", enabled: true, description: "Review code" }] } as T;
          case "agents.active":
            return { subagents: [] } as T;
          case "agents.disabledBuiltins":
            return { disabled: [] } as T;
          case "project.group.context":
            return { context: null } as T;
          case "project.memory.get":
            return { memory: { content: "remember me" } } as T;
          default:
            throw new Error(`unexpected ${method}`);
        }
      },
    },
  };
}

const provider: HostProviderRecord = {
  id: "p1",
  name: "OpenAI",
  vendorKey: "openai",
  baseUrl: "https://api.openai.com/v1",
  models: [
    { id: "gpt-a", contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: ["off"], defaultThinkingLevel: null, availableForSubagents: false },
  ],
  authKind: "api_key",
  hasSecret: true,
  enabled: true,
};

describe("createHeadlessLaunchResolver", () => {
  it("launches with the same saved context cap after a new session selects the model", async () => {
    const row = { ...provider, models: [{ ...provider.models![0]!, contextWindow: 1_000_000, contextWindowPercent: 20 }] };
    const { host } = hostWith([row], { p1: "fixture" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    for (const sessionId of ["existing", "new"]) {
      const launch = await resolver.resolve(sessionId, { providerId: row.id, modelId: "gpt-a" }, {});
      expect(launch.sidecarParams.provider.modelConfig).toMatchObject({ contextWindow: 200_000, ceilingContextWindow: 1_000_000 });
    }
    expect(row.models[0]!.contextWindow).toBe(1_000_000);
  });
  it("resolves the session's provider, its secret, the shell, skills and project memory", async () => {
    const { host, calls } = hostWith([provider], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a", projectPath: "/work/project" },
      { defaultMode: "agent" },
    );
    expect(launch.providerId).toBe("p1");
    expect(launch.modelId).toBe("gpt-a");
    expect(launch.projectPath).toBe("/work/project");
    expect(launch.sidecarParams.provider.apiKey).toBe("sk-test");
    expect(launch.sidecarParams.provider.modelConfig?.name).toBe("gpt-a");
    expect(launch.sidecarParams.scratchDir).toBe(join("/data", "scratch", "s1"));
    expect(launch.sidecarParams.pluginSkills).toEqual([{ id: "review", name: "Review", description: "Review code" }]);
    expect(launch.sidecarParams.pluginTools).toEqual([]);
    expect(launch.sidecarParams.projectMemory).toBe("remember me");
    expect(launch.sidecarParams.commandShell).toMatchObject({ id: "bash" });
    expect(launch.sidecarParams.providerRetryRules).toEqual([]);
    expect(launch.sidecarParams.infiniteProviderRetry).toBe(false);
    expect(calls.some((call) => call.method === "providers.getSecret")).toBe(true);
  });

  it("uses only the full wire ID binding for a routed model, retaining its request ID", async () => {
    const routedId = "proxy/model";
    const row: HostProviderRecord = {
      ...provider,
      models: [
        { id: "model", contextWindow: 16_000, contextWindowSource: "user", maxTokens: 2_048, thinkingLevels: ["off"], defaultThinkingLevel: "off" },
        { id: " PROXY/MODEL ", contextWindow: 32_000, contextWindowSource: "user", maxTokens: 4_096, thinkingLevels: ["high"], defaultThinkingLevel: "high" },
      ],
    };
    const { host } = hostWith([row], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const routed = await resolver.resolve("s1", { providerId: "p1", modelId: routedId }, {});
    expect(routed.modelId).toBe(routedId);
    expect(routed.sidecarParams.provider.modelId).toBe(routedId);
    expect(routed.sidecarParams.provider.modelConfig).toMatchObject({ name: routedId, contextWindow: 32_000, maxTokens: 4_096 });
    expect(routed.sidecarParams.thinkingLevel).toBe("high");

    const plain = await resolver.resolve("s1", { providerId: "p1", modelId: "model" }, {});
    expect(plain.sidecarParams.provider.modelConfig).toMatchObject({ name: "model", contextWindow: 16_000, maxTokens: 2_048 });
    expect(plain.sidecarParams.thinkingLevel).toBe("off");

    row.models = [row.models![0]];
    const unbound = await resolver.resolve("s1", { providerId: "p1", modelId: routedId }, {});
    expect(unbound.sidecarParams.provider.modelConfig).toMatchObject({ name: routedId, contextWindow: 128_000, maxTokens: 8_192 });
    expect(unbound.sidecarParams.thinkingLevel).toBe("off");
    expect(unbound.sidecarParams.provider.modelId).toBe(routedId);
  });

  it("forwards normalized provider retry rules and the infinite retry setting", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a" },
      { defaultMode: "agent", providerRetryRules: [{ providerId: " p1 ", keyword: " busy ", statusCode: 409 }], infiniteProviderRetry: true },
    );
    expect(launch.sidecarParams.providerRetryRules).toEqual([{ providerId: "p1", keyword: "busy", statusCode: 409 }]);
    expect(launch.sidecarParams.infiniteProviderRetry).toBe(true);
  });

  it("falls back to the default provider and refuses a provider without a secret", async () => {
    const { host } = hostWith([provider, { ...provider, id: "p2", name: "Other", hasSecret: false }], { p1: "sk" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", {}, { defaultProviderId: "p1", defaultModelId: "gpt-a" });
    expect(launch.providerId).toBe("p1");
    await expect(resolver.resolve("s1", { providerId: "p2", modelId: "gpt-a" }, {})).rejects.toMatchObject({
      errorCode: "PROVIDER_SECRET_MISSING",
    });
  });

  it("keeps native strategies but rejects a desktop-only strategy before resolving credentials", async () => {
    const { host, calls } = hostWith([provider], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const session = { providerId: "p1", modelId: "gpt-a" };
    await expect(resolver.resolve("s1", session, { contextStrategy: "plugin:demo/notes" })).rejects.toMatchObject({
      errorCode: "CONTEXT_COMPACTION_FAILED", message: expect.stringContaining("headless"),
    });
    expect(calls.some((call) => call.method === "providers.getSecret")).toBe(false);
    for (const contextStrategy of [undefined, "pi-desktop", "codex"]) {
      const launch = await resolver.resolve("s1", session, { contextStrategy });
      expect(launch.sidecarParams.contextStrategy).toBe(contextStrategy);
    }
  });

  it("refuses vendor accounts and plugin agents, which need the desktop", async () => {
    const { host } = hostWith([{ ...provider, authKind: "oauth" }]);
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    await expect(resolver.resolve("s1", { providerId: "p1" }, {})).rejects.toMatchObject({ errorCode: "MODEL_NOT_CONFIGURED" });
    await expect(resolver.resolve("s1", { providerId: "extension-agent:plugin.x%2Fagent" }, {})).rejects.toMatchObject({
      errorCode: "MODEL_NOT_CONFIGURED",
    });
  });

  it("fails with a typed error when no provider exists or the host is gone", async () => {
    const { host } = hostWith([]);
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    await expect(resolver.resolve("s1", {}, {})).rejects.toMatchObject({ errorCode: "MODEL_NOT_CONFIGURED" });
    const offline = createHeadlessLaunchResolver({ getHost: () => null, dataDir: "/data", log: () => undefined });
    await expect(offline.resolve("s1", {}, {})).rejects.toMatchObject({ errorCode: "HOST_UNAVAILABLE" });
  });

  it("strips pasted operation suffixes and infers wire style from endpoint profiles and vendor presets", async () => {
    expect(resolveProviderEndpoint({ vendorKey: "custom", baseUrl: "http://127.0.0.1:9000/v1/chat/completions" })).toEqual({
      baseUrl: "http://127.0.0.1:9000/v1",
      apiStyle: "chat_completions",
    });
    expect(resolveProviderEndpoint({ vendorKey: "custom", baseUrl: "http://127.0.0.1:9000/v1/responses" })).toEqual({
      baseUrl: "http://127.0.0.1:9000/v1",
      apiStyle: "responses",
    });
    expect(resolveProviderEndpoint({ vendorKey: "anthropic", baseUrl: "http://127.0.0.1:9000/v1/messages" })).toEqual({
      baseUrl: "http://127.0.0.1:9000/v1",
      apiStyle: "anthropic_messages",
    });
    expect(resolveProviderEndpoint({ vendorKey: "anthropic", baseUrl: "http://127.0.0.1:9000" })).toEqual({
      baseUrl: "http://127.0.0.1:9000",
      apiStyle: "anthropic_messages",
    });
    expect(resolveProviderEndpoint({ vendorKey: "anthropic" })).toEqual({
      baseUrl: "https://api.anthropic.com",
      apiStyle: "anthropic_messages",
    });
    expect(resolveProviderEndpoint({ vendorKey: "google" })).toEqual({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiStyle: "google_generative_ai",
    });
    expect(resolveProviderEndpoint({ vendorKey: "custom", baseUrl: "http://127.0.0.1:9000/v1/models" })).toEqual({
      baseUrl: "http://127.0.0.1:9000/v1",
      apiStyle: "chat_completions",
    });
    expect(resolveProviderEndpoint({ vendorKey: "openai", baseUrl: "http://127.0.0.1:9000/v1", apiStyle: "chat_completions" })).toEqual({
      baseUrl: "http://127.0.0.1:9000/v1",
      apiStyle: "chat_completions",
    });

    const pasted: HostProviderRecord = {
      id: "p-anthropic",
      name: "Anthropic Proxy",
      vendorKey: "anthropic",
      baseUrl: "http://127.0.0.1:9000/v1/messages",
      models: [{ id: "claude-test", contextWindow: 200_000, maxTokens: 8_192, thinkingLevels: ["off"], defaultThinkingLevel: null }],
      authKind: "api_key",
      hasSecret: true,
      enabled: true,
    };
    const { host } = hostWith([pasted], { "p-anthropic": "sk-ant" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", {}, {});
    expect(launch.sidecarParams.provider.baseUrl).toBe("http://127.0.0.1:9000/v1");
    expect(launch.sidecarParams.provider.apiStyle).toBe("anthropic_messages");
  });

  it("skips unrunnable providers when falling back and recovers from a stale defaultModelId", async () => {
    const oauthRow: HostProviderRecord = { ...provider, id: "p-oauth", name: "OAuth", authKind: "oauth", hasSecret: true };
    const emptyRow: HostProviderRecord = { ...provider, id: "p-empty", name: "Empty", models: [], defaultModelId: undefined, hasSecret: true };
    const missingKeyRow: HostProviderRecord = { ...provider, id: "p-nokey", name: "NoKey", hasSecret: false };
    const readyRow: HostProviderRecord = {
      ...provider,
      id: "p-ready",
      name: "Ready",
      models: [{ id: "live-model", contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: ["off"], defaultThinkingLevel: null }],
      defaultModelId: "live-model",
      hasSecret: true,
    };
    const { host } = hostWith([oauthRow, emptyRow, missingKeyRow, readyRow], { "p-ready": "sk-ready" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });

    const fallbackLaunch = await resolver.resolve("s1", {}, { defaultProviderId: "p-oauth", defaultModelId: "gpt-a" });
    expect(fallbackLaunch.providerId).toBe("p-ready");
    expect(fallbackLaunch.modelId).toBe("live-model");

    const staleDefaultLaunch = await resolver.resolve("s1", {}, { defaultProviderId: "p-ready", defaultModelId: "removed-model" });
    expect(staleDefaultLaunch.providerId).toBe("p-ready");
    expect(staleDefaultLaunch.modelId).toBe("live-model");
  });
});
