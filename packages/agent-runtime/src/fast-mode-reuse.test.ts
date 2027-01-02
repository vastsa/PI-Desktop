import { describe, expect, it, vi } from "vitest";
import type { Agent } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";

import {
  DesktopAgentRuntime,
  type RuntimeProviderConfig,
} from "./runtime.js";
import type { CommandShellOption } from "@pi-desktop/shared";

/**
 * The `/fast` switch is resolved per launch, but the sidecar reuses a session's
 * runtime instead of rebuilding it, so a toggle mid-session reaches the next
 * request only through `DesktopAgentRuntime.setFastMode` (sidecar reuse path,
 * ADR 0334). These tests pin that seam end to end: the reused runtime keeps
 * matching, and the following request carries the new tier.
 */

const commandShell: CommandShellOption = {
  id: "bash",
  label: "Bash",
  dialect: "posix",
  available: true,
  isDefault: true,
};

const relayProvider: RuntimeProviderConfig = {
  id: "relay",
  name: "Relay",
  baseUrl: "https://relay.example.com/v1",
  modelId: "gpt-test",
  apiKey: "sk-test",
  authKind: "none",
  supportsReasoning: false,
  supportedThinkingLevels: ["off"],
  modelConfig: {
    source: "generic",
    api: "responses",
    name: "GPT Test",
    baseUrl: "https://relay.example.com/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  },
};

function createRuntime(fastMode: boolean, provider = relayProvider) {
  return new DesktopAgentRuntime({
    host: {
      call: vi.fn(async () => ({})),
      onNotification: vi.fn(() => () => {}),
    } as never,
    sessionId: "session-1",
    mode: "agent",
    provider,
    thinkingLevel: "off",
    commandShell,
    fastMode,
    onEvent: vi.fn(),
  });
}

type CapturedRequest = Record<string, unknown>;

function capturingFetch(bodies: CapturedRequest[]): typeof globalThis.fetch {
  return async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as CapturedRequest);
    return new Response(JSON.stringify({ error: { message: "fixture" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  };
}

async function requestOnce(
  runtime: DesktopAgentRuntime,
  fetch: typeof globalThis.fetch,
): Promise<void> {
  const internals = runtime as unknown as { agent: Agent; model: Model<Api> };
  const stream = await internals.agent.streamFunction(
    internals.model,
    { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as never,
    { apiKey: "sk-test", fetch },
  );
  // The fixture fails the request; only the captured body is under test.
  await stream.result().catch(() => undefined);
}

describe("fast mode on a reused runtime", () => {
  it("applies a mid-session /fast switch to the next request", async () => {
    const bodies: CapturedRequest[] = [];
    const fetch = capturingFetch(bodies);
    const runtime = createRuntime(false);

    await requestOnce(runtime, fetch);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].service_tier).toBeUndefined();

    runtime.setFastMode(true);
    await requestOnce(runtime, fetch);
    expect(bodies).toHaveLength(2);
    expect(bodies[1].service_tier).toBe("priority");

    runtime.setFastMode(false);
    await requestOnce(runtime, fetch);
    expect(bodies).toHaveLength(3);
    expect(bodies[2].service_tier).toBeUndefined();
  });

  it("switches between the fast and ultrafast tiers in place", async () => {
    const bodies: CapturedRequest[] = [];
    const fetch = capturingFetch(bodies);
    const runtime = createRuntime(true);

    await requestOnce(runtime, fetch);
    expect(bodies[0].service_tier).toBe("priority");

    runtime.setFastMode(true, "ultrafast");
    await requestOnce(runtime, fetch);
    expect(bodies[1].service_tier).toBe("ultrafast");

    runtime.setFastMode(false, "ultrafast");
    await requestOnce(runtime, fetch);
    expect(bodies[2].service_tier).toBeUndefined();

    runtime.setFastMode(true);
    await requestOnce(runtime, fetch);
    expect(bodies[3].service_tier).toBe("priority");
  });

  it("keeps the runtime reusable across the switch so the sidecar applies it in place", () => {
    const runtime = createRuntime(false);
    const match = {
      mode: "agent" as const,
      provider: relayProvider,
      thinkingLevel: "off" as const,
      commandShell,
    };
    expect(runtime.matches(match)).toBe(true);
    runtime.setFastMode(true);
    // A rebuilt runtime would start a new agent; the switch must not be part of
    // the identity, or the reuse path (and its setFastMode call) never runs.
    expect(runtime.matches(match)).toBe(true);
  });
});

describe("ultrafast cost estimate", () => {
  // 1000 input and 100 output tokens at $2 / $10 per million cost $0.003.
  it.each([
    { served: "ultrafast", total: 0.018 },
    { served: undefined, total: 0.018 },
    { served: "priority", total: 0.006 },
    { served: "default", total: 0.003 },
  ])("prices the tier the response reports ($served)", async ({ served, total }) => {
    const cost = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 };
    const runtime = createRuntime(true, { ...relayProvider, modelConfig: { ...relayProvider.modelConfig!, cost } });
    runtime.setFastMode(true, "ultrafast");
    const response = { id: "resp_1", status: "completed", output: [], ...(served ? { service_tier: served } : {}),
      usage: { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 } };
    const fetch: typeof globalThis.fetch = async () => new Response(
      `data: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
    const { agent, model } = runtime as unknown as { agent: Agent; model: Model<Api> };
    const stream = await agent.streamFunction(model,
      { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as never, { apiKey: "sk-test", fetch });
    expect((await stream.result()).usage.cost.total).toBeCloseTo(total, 6);
  });
});

describe("fast mode across a trusted extension model switch", () => {
  const extensionModel = {
    id: "ext-responses",
    name: "Extension Responses",
    api: "openai-responses",
    provider: "ext-provider",
    baseUrl: "https://extension.example.com/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  } as unknown as Model<Api>;

  function extensionAgent(seen: Array<string | undefined>) {
    return {
      key: "ext:agent",
      extensionId: "ext",
      extensionLabel: "Extension",
      id: "agent",
      name: "Extension Agent",
      providerId: "ext-provider",
      models: [extensionModel],
      stream: (model: Model<Api>, _context: unknown, options?: { serviceTier?: string }) => {
        seen.push(options?.serviceTier);
        // Only the options the runtime hands the extension are under test.
        const message = {
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: 1,
        } as AssistantMessage;
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          stream.push({ type: "start", partial: message });
          stream.push({ type: "done", reason: "stop", message });
          stream.end(message);
        });
        return stream;
      },
    };
  }

  async function requestExtension(runtime: DesktopAgentRuntime): Promise<void> {
    const internals = runtime as unknown as { agent: Agent; model: Model<Api> };
    const stream = await internals.agent.streamFunction(
      internals.model,
      { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as never,
      {},
    );
    await stream.result();
  }

  it("drops the priority tier when an extension switches the session to its own Responses model", async () => {
    const seen: Array<string | undefined> = [];
    const agent = extensionAgent(seen);
    const runtime = createRuntime(true);
    const internals = runtime as unknown as {
      extensionRunner?: unknown;
      setExtensionModel(model: unknown): Promise<boolean>;
    };
    internals.extensionRunner = {
      hasHandlers: () => false,
      findAgentModel: () => agent,
    };
    try {
      // `/fast` was allowed for the launch model; the bridge's setModel then
      // moves an idle session to an extension model with no such opt-in.
      expect(await internals.setExtensionModel(extensionModel)).toBe(true);
      await requestExtension(runtime);
      expect(seen).toEqual([undefined]);

      // The next launch re-applies the switch from the stored binding; only an
      // explicit allowance there brings the tier back.
      runtime.setFastMode(true);
      await requestExtension(runtime);
      expect(seen).toEqual([undefined, "priority"]);
    } finally {
      internals.extensionRunner = undefined;
      await runtime.dispose();
    }
  });

  it("keeps the session tier when a model picked after an extension model turns the switch back on", async () => {
    const runtime = createRuntime(true);
    runtime.setFastMode(true, "ultrafast");
    const internals = runtime as unknown as {
      extensionRunner?: unknown;
      setExtensionModel(model: unknown): Promise<boolean>;
      fastMode: boolean;
      provider: typeof relayProvider;
      model: Model<Api>;
      models: unknown;
    };
    const launch = { provider: internals.provider, model: internals.model, models: internals.models };
    internals.extensionRunner = {
      hasHandlers: () => false,
      findAgentModel: () => extensionAgent([]),
    };
    const bodies: CapturedRequest[] = [];
    try {
      expect(await internals.setExtensionModel(extensionModel)).toBe(true);
      expect(internals.fastMode).toBe(false);
      // A live model pick carries only the switch, never the tier.
      Object.assign(internals, launch, { fastMode: true });
      await requestOnce(runtime, capturingFetch(bodies));
      expect(bodies[0]?.service_tier).toBe("ultrafast");
    } finally {
      internals.extensionRunner = undefined;
      await runtime.dispose();
    }
  });
});
