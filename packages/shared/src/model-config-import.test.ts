import { describe, expect, it } from "vitest";
import { bindingForCustomModel } from "./model-catalog.js";
import {
  draftMatchesExisting,
  existingProviderMatchKey,
  parseCcSwitchConfigJson,
  parseCcSwitchProviders,
  parseClaudeCodeModelConfig,
  parseCodexModelConfig,
  parseDeepSeekHarnessModelConfig,
  parseJsonDocument,
  parseOpenCodeModelConfig,
  parsePiAuthModelConfig,
  parsePiModelConfig,
  parseWorkBuddyModelConfig,
  providerCreateInputFromDraft,
  publicModelConfigCandidate,
} from "./model-config-import.js";

describe("parseClaudeCodeModelConfig", () => {
  it("imports a proxy endpoint, models, and the stored API key", () => {
    const drafts = parseClaudeCodeModelConfig({
      env: {
        ANTHROPIC_API_KEY: "sk-ant-test",
        ANTHROPIC_BASE_URL: "https://anyrouter.top",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "mimo-v2.5-pro",
      },
      model: "claude-sonnet-4-5",
    });

    expect(drafts).toHaveLength(1);
    expect(publicModelConfigCandidate(drafts[0])).toEqual({
      source: "claude-code",
      externalId: "default",
      name: "Claude Code",
      baseUrl: "https://anyrouter.top",
      apiStyle: "anthropic_messages",
      modelIds: ["claude-sonnet-4-5", "mimo-v2.5-pro"],
      hasSecret: true,
    });
    expect(drafts[0].secretValue).toBe("sk-ant-test");
    expect(drafts[0].vendorKey).toBe("custom");
    expect(providerCreateInputFromDraft(drafts[0]).secretValue).toBe("sk-ant-test");
  });

  it("does not emit a candidate without models or a connection", () => {
    expect(parseClaudeCodeModelConfig({ permissions: { allow: [] } })).toEqual([]);
    expect(
      parseClaudeCodeModelConfig({
        env: { ANTHROPIC_API_KEY: "sk-ant-test" },
      }),
    ).toEqual([]);
  });

  it("lets local settings overlay env and model", () => {
    const drafts = parseClaudeCodeModelConfig(
      {
        env: { ANTHROPIC_API_KEY: "global-key", ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
        model: "claude-haiku",
      },
      {
        env: { ANTHROPIC_API_KEY: "local-key" },
        model: "claude-sonnet",
      },
    );
    expect(drafts[0]?.secretValue).toBe("local-key");
    expect(drafts[0]?.modelIds).toEqual(["claude-sonnet"]);
    expect(drafts[0]?.vendorKey).toBe("anthropic");
  });
});

describe("parseOpenCodeModelConfig", () => {
  it("reads provider options, models, and an auth.json API key", () => {
    const drafts = parseOpenCodeModelConfig(
      {
        model: "ink/mimo-v2.5-pro",
        provider: {
          ink: {
            npm: "@ai-sdk/openai-compatible",
            name: "ink",
            options: {
              baseURL: "https://api.oj.ink/v1",
            },
            models: {
              "mimo-v2.5-pro": { name: "mimo-v2.5-pro" },
              "mimo-v2.5": { name: "mimo-v2.5" },
            },
          },
        },
      },
      { ink: { type: "api", key: "sk-opencode" } },
    );

    expect(drafts).toHaveLength(1);
    expect(drafts[0].baseUrl).toBe("https://api.oj.ink/v1");
    expect(drafts[0].apiStyle).toBe("chat_completions");
    expect(drafts[0].modelIds).toEqual(["mimo-v2.5-pro", "mimo-v2.5"]);
    expect(drafts[0].secretValue).toBe("sk-opencode");
    expect(drafts[0].hasSecret).toBe(true);
  });

  it("does not attach a bare default model onto providers that already list models", () => {
    const drafts = parseOpenCodeModelConfig({
      model: "other-default",
      provider: {
        ink: {
          options: { baseURL: "https://api.oj.ink/v1" },
          models: { "mimo-v2.5": {} },
        },
      },
    });
    expect(drafts[0]?.modelIds).toEqual(["mimo-v2.5"]);
  });

  it("skips OAuth auth.json entries and placeholder keys", () => {
    const drafts = parseOpenCodeModelConfig(
      {
        provider: {
          anthropic: {
            npm: "@ai-sdk/anthropic",
            options: { apiKey: "YOUR_API_KEY" },
            models: { "claude-sonnet-4-5": {} },
          },
        },
      },
      { anthropic: { type: "oauth", refresh: "token" } },
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0].hasSecret).toBe(false);
    expect(drafts[0].secretValue).toBeUndefined();
    expect(drafts[0].apiStyle).toBe("anthropic_messages");
  });
});

describe("parseCodexModelConfig", () => {
  it("imports [model_providers] tables and resolves env_key", () => {
    const toml = `
model = "gpt-4.1"
# comment
[model_providers.openai]
name = "OpenAI"
base_url = "https://api.openai.com/v1"
env_key = "OPENAI_API_KEY"
wire_api = "responses"

[model_providers."my-gw"]
name = "Gateway"
base_url = "https://gw.example.com/v1"
api_key = "sk-gw"
wire_api = "chat"

[model_providers.chatgpt]
name = "ChatGPT"
requires_openai_auth = true
`;
    const drafts = parseCodexModelConfig(toml, { OPENAI_API_KEY: "sk-openai" });
    expect(drafts.map((d) => d.externalId).sort()).toEqual(["my-gw", "openai"]);
    const openai = drafts.find((d) => d.externalId === "openai")!;
    expect(openai.apiStyle).toBe("responses");
    expect(openai.secretValue).toBe("sk-openai");
    expect(openai.modelIds).toEqual(["gpt-4.1"]);
    const gw = drafts.find((d) => d.externalId === "my-gw")!;
    expect(gw.apiStyle).toBe("chat_completions");
    expect(gw.secretValue).toBe("sk-gw");
  });

  it("ignores ChatGPT-only configs without custom providers", () => {
    expect(
      parseCodexModelConfig(`
model = "gpt-5.6-sol"
requires_openai_auth = true
`),
    ).toEqual([]);
  });
});

describe("parsePiModelConfig", () => {
  it("imports without a secret when apiKey is a `!` shell command", () => {
    const command = "!/usr/bin/security find-generic-password -w -a me -s svc";
    for (const apiKey of [command, `  ${command}  `]) {
      const drafts = parsePiModelConfig(
        {
          providers: {
            radius: {
              baseUrl: "https://api.example.com",
              api: "anthropic-messages",
              apiKey,
              models: [{ id: "pi-model" }],
            },
          },
        },
        {},
      );
      expect(drafts).toHaveLength(1);
      expect(drafts[0].secretValue).toBeUndefined();
      expect(drafts[0].hasSecret).toBe(false);
      expect(publicModelConfigCandidate(drafts[0]).hasSecret).toBe(false);
    }
  });

  it("ignores a `!` shell command in an auth header", () => {
    const drafts = parsePiModelConfig({
      providers: {
        radius: {
          baseUrl: "https://api.example.com",
          headers: { Authorization: "!security find-generic-password -w -s svc" },
          models: [{ id: "pi-model" }],
        },
      },
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0].secretValue).toBeUndefined();
    expect(drafts[0].hasSecret).toBe(false);
  });

  it("reads ~/.pi/agent/models.json providers, env: keys, and limits", () => {
    const drafts = parsePiModelConfig(
      {
        providers: {
          radius: {
            baseUrl: "https://api.example.com",
            api: "anthropic-messages",
            apiKey: "env:RADIUS_KEY",
            models: [
              {
                id: "pi-model",
                reasoning: true,
                contextWindow: 200000,
                maxTokens: 16384,
                input: ["text", "image"],
              },
            ],
          },
        },
      },
      { RADIUS_KEY: "sk-pi" },
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0].apiStyle).toBe("anthropic_messages");
    expect(drafts[0].secretValue).toBe("sk-pi");
    expect(drafts[0].supportsReasoning).toBe(true);
    expect(drafts[0].models[0]).toMatchObject({
      id: "pi-model",
      contextWindow: 200000,
      maxTokens: 16384,
      supportsImages: true,
      defaultThinkingLevel: "medium",
    });
  });
});

describe("parsePiAuthModelConfig", () => {
  it("pairs a stored API key with the provider's cached catalog", () => {
    const { apiKeys, drafts } = parsePiAuthModelConfig(
      { deepseek: { type: "api_key", key: "sk-deepseek" } },
      {
        deepseek: {
          models: [
            {
              id: "deepseek-flash",
              name: "DeepSeek V4.1 Flash",
              api: "openai-completions",
              baseUrl: "https://api.deepseek.com",
              reasoning: true,
              input: ["text", "image"],
              contextWindow: 1000000,
              maxTokens: 384000,
            },
            {
              id: "deepseek-v4-pro",
              api: "openai-completions",
              baseUrl: "https://api.deepseek.com",
            },
          ],
        },
      },
    );

    expect(apiKeys).toEqual({ deepseek: "sk-deepseek" });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      source: "pi",
      externalId: "deepseek",
      baseUrl: "https://api.deepseek.com",
      apiStyle: "chat_completions",
      hasSecret: true,
    });
    expect(drafts[0].modelIds).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    expect(drafts[0].models[0]).toMatchObject({
      id: "deepseek-flash",
      contextWindow: 1000000,
      maxTokens: 384000,
      supportsImages: true,
      defaultThinkingLevel: "medium",
    });
  });

  it("skips OAuth grants and never stores a `!` command as a key", () => {
    const { apiKeys, drafts } = parsePiAuthModelConfig(
      {
        codex: { type: "oauth", access: "oauth-access-token" },
        command: { type: "api_key", key: "!security find-generic-password -w" },
      },
      {
        codex: {
          models: [
            { id: "gpt-6-sol", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" },
          ],
        },
        command: {
          models: [
            { id: "cmd-model", api: "openai-completions", baseUrl: "https://api.example.com" },
          ],
        },
      },
    );

    expect(apiKeys).toEqual({});
    expect(drafts.map((draft) => draft.externalId)).toEqual(["command"]);
    expect(drafts[0].hasSecret).toBe(false);
    expect(drafts[0].secretValue).toBeUndefined();
  });

  it("resolves an `env:` key and keeps one coherent endpoint group", () => {
    const { apiKeys, drafts } = parsePiAuthModelConfig(
      { mixed: { type: "api_key", key: "env:MIXED_KEY" } },
      {
        mixed: {
          models: [
            { id: "chat-a", api: "openai-completions", baseUrl: "https://api.example.com/v1" },
            { id: "chat-b", api: "openai-completions", baseUrl: "https://api.example.com/v1" },
            { id: "anthropic-a", api: "anthropic-messages", baseUrl: "https://api.example.com" },
          ],
        },
      },
      { MIXED_KEY: "sk-mixed" },
    );

    expect(apiKeys).toEqual({ mixed: "sk-mixed" });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      baseUrl: "https://api.example.com/v1",
      apiStyle: "chat_completions",
    });
    expect(drafts[0].modelIds).toEqual(["chat-a", "chat-b"]);
  });

  it("keeps the API key available when no cached catalog exists", () => {
    const { apiKeys, drafts } = parsePiAuthModelConfig(
      { custom: { type: "api_key", key: "sk-custom" } },
      {},
    );

    expect(apiKeys).toEqual({ custom: "sk-custom" });
    expect(drafts).toEqual([]);
  });
});

describe("matching and sanitizing", () => {
  it("matches only the same endpoint, api style, and credential", () => {
    const key = existingProviderMatchKey({
      baseUrl: "https://API.example.com/v1/",
      apiStyle: "chat_completions",
    });
    expect(key).toBe("url:https://api.example.com/v1|chat_completions");
    expect(
      draftMatchesExisting(
        {
          baseUrl: "https://api.example.com/v1",
          apiStyle: "chat_completions",
          vendorKey: "custom",
          secretValue: "same-key",
          hasSecret: true,
        },
        [
          {
            baseUrl: "https://API.example.com/v1/",
            apiStyle: "chat_completions",
            vendorKey: "other",
            secretValue: "same-key",
            hasSecret: true,
          },
        ],
      ),
    ).toBe(true);
    expect(
      draftMatchesExisting(
        {
          baseUrl: "https://api.example.com/v1",
          apiStyle: "chat_completions",
          vendorKey: "custom",
          secretValue: "different-key",
          hasSecret: true,
        },
        [
          {
            baseUrl: "https://api.example.com/v1",
            apiStyle: "chat_completions",
            secretValue: "same-key",
            hasSecret: true,
          },
        ],
      ),
    ).toBe(false);
    expect(
      draftMatchesExisting(
        {
          baseUrl: "https://api.example.com/v1",
          apiStyle: "chat_completions",
          vendorKey: "custom",
          secretValue: "same-key",
          hasSecret: true,
        },
        [
          {
            baseUrl: "https://api.example.com/v1",
            apiStyle: "chat_completions",
            hasSecret: false,
          },
        ],
      ),
    ).toBe(false);
    expect(
      draftMatchesExisting(
        {
          baseUrl: "https://api.example.com/v1",
          apiStyle: "chat_completions",
          vendorKey: "custom",
          hasSecret: false,
        },
        [
          {
            baseUrl: "https://api.example.com/v1",
            apiStyle: "chat_completions",
            hasSecret: false,
          },
        ],
      ),
    ).toBe(true);
  });

  it("drops placeholder secrets", () => {
    const drafts = (key: string) =>
      parseClaudeCodeModelConfig({
        env: { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: "https://anyrouter.top" },
        model: "claude-sonnet-4-5",
      });
    expect(publicModelConfigCandidate(drafts("YOUR_API_KEY")[0]).hasSecret).toBe(false);
    expect(publicModelConfigCandidate(drafts("${OPENAI_API_KEY}")[0]).hasSecret).toBe(false);
    expect(publicModelConfigCandidate(drafts("sk-live-real")[0]).hasSecret).toBe(true);
  });

  it("never copies a secret onto the public candidate", () => {
    const [draft] = parseClaudeCodeModelConfig({
      env: { ANTHROPIC_API_KEY: "sk-secret", ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
      model: "claude-sonnet",
    });
    expect(JSON.stringify(publicModelConfigCandidate(draft))).not.toContain("sk-secret");
    expect(draft.models[0]).toEqual(bindingForCustomModel("claude-sonnet"));
  });
});

describe("parseCcSwitchProviders", () => {
  it("reads Claude, OpenCode, and Gemini rows and skips empty official seeds", () => {
    const drafts = parseCcSwitchProviders([
      {
        id: "claude-official",
        appType: "claude",
        name: "Claude Official",
        settingsConfig: { env: {} },
      },
      {
        id: "packy",
        appType: "claude",
        name: "Packy",
        settingsConfig: {
          env: {
            ANTHROPIC_API_KEY: "sk-cc",
            ANTHROPIC_BASE_URL: "https://cc.example/v1",
            ANTHROPIC_MODEL: "claude-sonnet",
          },
        },
      },
      {
        id: "ink",
        appType: "opencode",
        name: "ink",
        settingsConfig: {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: "https://api.oj.ink/v1", apiKey: "{env:INK_KEY}" },
          models: { "mimo-v2.5": { name: "mimo-v2.5" } },
        },
      },
      {
        id: "gemini-gw",
        appType: "gemini",
        name: "Gemini GW",
        settingsConfig: {
          env: {
            GEMINI_API_KEY: "sk-gem",
            GOOGLE_GEMINI_BASE_URL: "https://gem.example/v1",
          },
          config: { model: "gemini-2.5-pro" },
        },
      },
    ], { INK_KEY: "sk-ink" });

    expect(drafts.map((d) => d.externalId).sort()).toEqual(
      ["claude:packy", "gemini:gemini-gw", "opencode:ink"].sort(),
    );
    expect(drafts.find((d) => d.externalId === "claude:packy")).toMatchObject({
      source: "cc-switch",
      name: "Packy",
      baseUrl: "https://cc.example/v1",
      apiStyle: "anthropic_messages",
      secretValue: "sk-cc",
    });
    expect(drafts.find((d) => d.externalId === "opencode:ink")?.secretValue).toBe("sk-ink");
    expect(drafts.find((d) => d.externalId === "gemini:gemini-gw")?.modelIds).toEqual([
      "gemini-2.5-pro",
    ]);
  });

  it("parses the legacy MultiAppConfig JSON", () => {
    const rows = parseCcSwitchConfigJson({
      version: 2,
      claude: {
        providers: {
          a: {
            name: "Relay",
            settingsConfig: {
              env: { ANTHROPIC_API_KEY: "sk", ANTHROPIC_BASE_URL: "https://r.example" },
              model: "claude-sonnet",
            },
          },
        },
      },
    });
    expect(rows).toHaveLength(1);
    expect(parseCcSwitchProviders(rows)[0]?.source).toBe("cc-switch");
  });

  // Regression: issue #588 — a stale cc-switch snapshot of ~/.pi/agent/models.json
  // used to silently outrank the pi source and drop any models added after the
  // one-shot sync. Rows with app_type='pi' must be ignored here so the "pi"
  // scanner keeps ownership of the authoritative file.
  it("skips app_type='pi' rows so the pi native config stays authoritative", () => {
    const drafts = parseCcSwitchProviders([
      {
        id: "opencode-go",
        appType: "pi",
        name: "OpenCode Zen Go",
        settingsConfig: {
          baseUrl: "https://api.oj.ink/v1",
          api: "openai-completions",
          apiKey: "sk-pi",
          // Stale snapshot: only nine of ten models — missing `deepseek-flash`.
          models: [
            { id: "m1" },
            { id: "m2" },
            { id: "m3" },
            { id: "m4" },
            { id: "m5" },
            { id: "m6" },
            { id: "m7" },
            { id: "m8" },
            { id: "m9" },
          ],
        },
      },
    ]);
    expect(drafts).toEqual([]);
  });
});

describe("parseJsonDocument / parseTomlSubset", () => {
  it("accepts JSONC", () => {
    expect(parseJsonDocument('{ // c\n "a": 1, /* x */ "b": 2 }')).toEqual({ a: 1, b: 2 });
  });

  it("accepts trailing commas before } and ] the way JSONC editors leave them", () => {
    expect(
      parseJsonDocument('{\n  "a": [1, 2,],\n  "b": { "c": 1, }, // note\n}\n'),
    ).toEqual({ a: [1, 2], b: { c: 1 } });
    expect(parseJsonDocument('{ "s": "keep ,] and ,} inside", }')).toEqual({
      s: "keep ,] and ,} inside",
    });
    expect(parseJsonDocument('{ "a": 1,, }')).toBeNull();
  });

  it("keeps quoted table keys", () => {
    const drafts = parseCodexModelConfig(
      `[model_providers."my.gw"]\nname = "GW"\nbase_url = "https://gw.example.com/v1"\nmodels = "m1"\n`,
    );
    expect(drafts.map((d) => [d.externalId, d.name])).toEqual([["my.gw", "GW"]]);
  });
});

describe("parseWorkBuddyModelConfig", () => {
  it("strips API endpoint suffixes, infers apiStyle, and groups matching endpoint+key models", () => {
    const drafts = parseWorkBuddyModelConfig({
      models: [
        {
          id: "gpt-4o",
          name: "GPT-4o",
          vendor: "Custom",
          url: "https://relay.example.com/v1/chat/completions",
          apiKey: "sk-wb-1",
          maxInputTokens: 128000,
          maxOutputTokens: 16384,
          supportsImages: true,
        },
        {
          id: "o3-mini",
          name: "o3-mini",
          vendor: "Custom",
          url: "https://relay.example.com/v1/chat/completions",
          apiKey: "sk-wb-1",
          reasoning: true,
        },
        {
          id: "gpt-5",
          name: "GPT-5",
          vendor: "Custom",
          url: "https://relay.example.com/v1/responses",
          apiKey: "sk-wb-1",
        },
        {
          id: "claude-sonnet-4",
          name: "Claude Sonnet 4",
          vendor: "Anthropic Relay",
          url: "https://anth.example.com/v1/messages",
          apiKey: "sk-wb-2",
        },
        {
          id: "gpt-4o-alt",
          name: "GPT-4o Alt Key",
          vendor: "Custom",
          url: "https://relay.example.com/v1/chat/completions",
          apiKey: "sk-wb-other",
        },
      ],
    });

    expect(drafts).toHaveLength(4);
    const chatGroup = drafts.find(
      (d) =>
        d.baseUrl === "https://relay.example.com/v1" &&
        d.apiStyle === "chat_completions" &&
        d.secretValue === "sk-wb-1",
    );
    expect(chatGroup).toMatchObject({
      source: "workbuddy",
      name: "relay.example.com",
      modelIds: ["gpt-4o", "o3-mini"],
      hasSecret: true,
      supportsReasoning: true,
    });
    expect(chatGroup?.models[0]).toMatchObject({
      id: "gpt-4o",
      contextWindow: 128000,
      contextWindowSource: "user",
      maxTokens: 16384,
      maxTokensSource: "user",
      supportsImages: true,
    });

    const responsesGroup = drafts.find((d) => d.apiStyle === "responses");
    expect(responsesGroup).toMatchObject({
      baseUrl: "https://relay.example.com/v1",
      modelIds: ["gpt-5"],
    });

    const anthropicGroup = drafts.find((d) => d.apiStyle === "anthropic_messages");
    expect(anthropicGroup).toMatchObject({
      name: "Anthropic Relay",
      baseUrl: "https://anth.example.com/v1",
      modelIds: ["claude-sonnet-4"],
      secretValue: "sk-wb-2",
    });

    // Distinct API keys on the same gateway must produce distinct externalIds.
    const externalIds = drafts.map((d) => d.externalId);
    expect(new Set(externalIds).size).toBe(drafts.length);
  });

  it("also accepts a top-level model array and keeps secrets off public candidates", () => {
    const drafts = parseWorkBuddyModelConfig([
      {
        id: "local-qwen",
        vendor: "Ollama",
        url: "http://127.0.0.1:11434/v1/chat/completions",
      },
      {
        id: "cloud-model",
        vendor: "Cloud",
        url: "https://cloud.example.com/v1",
        apiKey: "sk-secret-wb",
      },
    ]);
    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({
      baseUrl: "http://127.0.0.1:11434/v1",
      hasSecret: false,
      modelIds: ["local-qwen"],
    });
    expect(JSON.stringify(publicModelConfigCandidate(drafts[1]))).not.toContain("sk-secret-wb");
  });

  it("rejects URLs with inline credentials and infers known host apiStyle via inferEndpointProfile", () => {
    const drafts = parseWorkBuddyModelConfig({
      models: [
        {
          id: "leaked",
          vendor: "Bad",
          url: "https://user:topsecret@relay.example.com/v1/chat/completions",
          apiKey: "sk-1",
        },
        {
          id: "claude-sonnet-4-5",
          vendor: "Anthropic",
          url: "https://api.anthropic.com",
          apiKey: "sk-ant-wb",
        },
      ],
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      baseUrl: "https://api.anthropic.com",
      apiStyle: "anthropic_messages",
      vendorKey: "anthropic",
      modelIds: ["claude-sonnet-4-5"],
    });
    expect(JSON.stringify(drafts)).not.toContain("topsecret");
  });
});

describe("parseDeepSeekHarnessModelConfig", () => {
  it("parses llm-pi-ai providers and llm-deepseek from settings.yaml, .credentials.yaml, and cordis.patch.yml", () => {
    const drafts = parseDeepSeekHarnessModelConfig(
      {
        patchYaml: `
- insert:
    - id: llm-pi-ai
      name: "@deepseek-ai/dsh-llm-pi-ai"
      config:
        providers:
          gateway:
            api: openai-completions
            baseURL: https://patch-gw.example.com/v1
            apiKey: !!js process.env.GW_KEY
            models:
              - id: glm-5
                reasoning: true
`,
        settingsYaml: `
llm-pi-ai:
  providers:
    gateway:
      baseURL: https://settings-gw.example.com/v1
    openrouter:
      api: openai-completions
      baseURL: https://openrouter.ai/api/v1
      apiKeyEnv: OPENROUTER_API_KEY
      models:
        - id: anthropic/claude-sonnet-4
agent-default-model:
  provider: deepseek-official
  model: deepseek-v4-flash
`,
        credentialsYaml: `
DEEPSEEK_API_KEY: sk-ds-cred
`,
      },
      {
        GW_KEY: "sk-gw-env",
        OPENROUTER_API_KEY: "sk-or-env",
      },
    );

    expect(drafts.map((d) => d.externalId).sort()).toEqual([
      "deepseek-official",
      "gateway",
      "openrouter",
    ]);

    const gateway = drafts.find((d) => d.externalId === "gateway");
    expect(gateway).toMatchObject({
      source: "deepseek-harness",
      baseUrl: "https://settings-gw.example.com/v1",
      apiStyle: "chat_completions",
      secretValue: "sk-gw-env",
      modelIds: ["glm-5"],
      supportsReasoning: true,
    });

    const openrouter = drafts.find((d) => d.externalId === "openrouter");
    expect(openrouter).toMatchObject({
      secretValue: "sk-or-env",
      modelIds: ["anthropic/claude-sonnet-4"],
    });

    const deepseek = drafts.find((d) => d.externalId === "deepseek-official");
    expect(deepseek).toMatchObject({
      source: "deepseek-harness",
      vendorKey: "deepseek",
      baseUrl: "https://api.deepseek.com",
      secretValue: "sk-ds-cred",
      modelIds: ["deepseek-v4-flash"],
    });
    expect(JSON.stringify(publicModelConfigCandidate(deepseek!))).not.toContain("sk-ds-cred");
  });

  it("ignores unsupported !!js expressions without throwing or leaking code as secrets", () => {
    const drafts = parseDeepSeekHarnessModelConfig({
      settingsYaml: `
llm-pi-ai:
  providers:
    unsafe:
      baseURL: https://unsafe.example.com/v1
      apiKey: !!js "require('child_process').execSync('echo pwn')"
      models:
        - id: m1
`,
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0].hasSecret).toBe(false);
    expect(drafts[0].secretValue).toBeUndefined();
  });

  it("supports top-level mapping syntax in cordis.patch.yml with settings.yaml overriding", () => {
    const drafts = parseDeepSeekHarnessModelConfig(
      {
        patchYaml: `
llm-pi-ai:
  providers:
    top-gw:
      api: openai-completions
      baseURL: https://top-patch.example.com/v1
      apiKeyEnv: TOP_GW_KEY
      models:
        - id: top-model
llm-deepseek:
  baseURL: https://api.deepseek.com
  model: deepseek-v4-pro
`,
        settingsYaml: `
llm-pi-ai:
  providers:
    top-gw:
      baseURL: https://override.example.com/v1
`,
        credentialsYaml: `
DEEPSEEK_API_KEY: sk-ds-top
`,
      },
      { TOP_GW_KEY: "sk-top-gw" },
    );
    expect(drafts.map((d) => d.externalId).sort()).toEqual([
      "deepseek-official",
      "top-gw",
    ]);
    expect(drafts.find((d) => d.externalId === "top-gw")).toMatchObject({
      baseUrl: "https://override.example.com/v1",
      secretValue: "sk-top-gw",
      modelIds: ["top-model"],
    });
    expect(drafts.find((d) => d.externalId === "deepseek-official")).toMatchObject({
      secretValue: "sk-ds-top",
      modelIds: ["deepseek-v4-pro"],
    });
  });

  it("imports deepseek-official when settings.yaml only sets agent-default-model and key comes from DEEPSEEK_API_KEY", () => {
    const drafts = parseDeepSeekHarnessModelConfig(
      {
        settingsYaml: `
agent-default-model:
  provider: deepseek-official
  model: deepseek-v4-flash
`,
      },
      { DEEPSEEK_API_KEY: "sk-ds-env-only" },
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      source: "deepseek-harness",
      externalId: "deepseek-official",
      vendorKey: "deepseek",
      baseUrl: "https://api.deepseek.com",
      secretValue: "sk-ds-env-only",
      hasSecret: true,
      modelIds: ["deepseek-v4-flash"],
    });
  });

  it("resolves !!js and ${VAR} baseURLs and never falls back to api.deepseek.com when an explicit custom baseURL is unresolved", () => {
    const resolved = parseDeepSeekHarnessModelConfig(
      {
        settingsYaml: `
llm-pi-ai:
  providers:
    env-gw:
      baseURL: !!js process.env.GW_URL
      apiKey: sk-gw-1
      models:
        - id: m1
llm-deepseek:
  baseURL: \${CUSTOM_DS_URL}
  apiKey: sk-custom-ds
  model: deepseek-v4-pro
`,
      },
      {
        GW_URL: "https://gw.example.com/v1/chat/completions",
        CUSTOM_DS_URL: "https://proxy.internal.example/v1",
      },
    );
    expect(resolved.map((d) => d.externalId).sort()).toEqual([
      "deepseek-official",
      "env-gw",
    ]);
    expect(resolved.find((d) => d.externalId === "env-gw")?.baseUrl).toBe(
      "https://gw.example.com/v1",
    );
    expect(resolved.find((d) => d.externalId === "deepseek-official")).toMatchObject({
      baseUrl: "https://proxy.internal.example/v1",
      secretValue: "sk-custom-ds",
    });

    // When custom baseURL env vars are unset, skip both drafts — never route a
    // custom API key to https://api.deepseek.com or drop the endpoint while
    // keeping the key.
    const unresolved = parseDeepSeekHarnessModelConfig(
      {
        settingsYaml: `
llm-pi-ai:
  providers:
    env-gw:
      baseURL: !!js process.env.MISSING_GW_URL
      apiKey: sk-gw-secret
      models:
        - id: m1
llm-deepseek:
  baseURL: \${MISSING_DS_URL}
  apiKey: sk-private-proxy-secret
  model: deepseek-v4-pro
`,
      },
      {},
    );
    expect(unresolved).toEqual([]);
  });

  it("rejects DSH model URLs missing scheme or containing inline credentials, query strings, or fragments", () => {
    const drafts = parseDeepSeekHarnessModelConfig({
      settingsYaml: `
llm-pi-ai:
  providers:
    with-creds:
      baseURL: https://user:topsecret@relay.example.com/v1
      apiKey: sk-1
      models:
        - id: m1
    with-query:
      baseURL: https://relay.example.com/v1?token=leak
      apiKey: sk-2
      models:
        - id: m2
    with-frag:
      baseURL: https://relay.example.com/v1#section
      apiKey: sk-3
      models:
        - id: m3
    no-scheme:
      baseURL: relay.example.com/v1
      apiKey: sk-4
      models:
        - id: m4
    valid-anth:
      baseURL: https://api.anthropic.com
      apiKey: sk-valid
      models:
        - id: claude-sonnet-4-5
llm-deepseek:
  baseURL: https://user:secret@ds.example.com/v1
  apiKey: sk-ds-bad
  model: deepseek-chat
`,
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      externalId: "valid-anth",
      baseUrl: "https://api.anthropic.com",
      apiStyle: "anthropic_messages",
    });
    expect(JSON.stringify(drafts)).not.toContain("topsecret");
    expect(JSON.stringify(drafts)).not.toContain("leak");
  });

  it("avoids externalId collisions when llm-pi-ai defines a provider named deepseek-official", () => {
    const drafts = parseDeepSeekHarnessModelConfig({
      settingsYaml: `
llm-pi-ai:
  providers:
    deepseek-official:
      baseURL: https://custom-ds.example.com/v1
      apiKey: sk-custom
      models:
        - id: custom-ds-model
llm-deepseek:
  apiKey: sk-official
  model: deepseek-chat
`,
    });
    expect(drafts).toHaveLength(2);
    const ids = drafts.map((d) => d.externalId);
    expect(new Set(ids).size).toBe(2);
    expect(drafts.find((d) => d.baseUrl === "https://custom-ds.example.com/v1")?.externalId).toBe(
      "deepseek-official",
    );
    expect(drafts.find((d) => d.baseUrl === "https://api.deepseek.com")?.externalId).toBe(
      "llm-deepseek",
    );
  });
});
