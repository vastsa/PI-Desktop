import { afterEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "@earendil-works/pi-agent-core";
import { normalizeContext, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { convertMessages } from "@earendil-works/pi-ai/api/google-shared";
import type { CommandShellOption, UiMessage } from "@pi-desktop/shared";

import { captureAssistantProviderReplay } from "./assistant-provider-replay.js";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";

const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

const commandShell: CommandShellOption = {
  id: "bash",
  label: "Bash",
  dialect: "posix",
  available: true,
  isDefault: true,
};

const gemini3Provider: RuntimeProviderConfig = {
  id: "google",
  name: "Google Gemini",
  vendorKey: "google",
  apiStyle: "google_generative_ai",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  modelId: "gemini-3.1-pro-preview",
  apiKey: "AIza-test",
  authKind: "api_key",
  supportsReasoning: true,
  supportedThinkingLevels: ["off", "high"],
};

type GooglePart = Record<string, unknown>;
type GoogleContent = { role: string; parts: GooglePart[] };

function googleOkResponse(): Response {
  const chunk = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;
  return new Response(
    chunk({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, index: 0 }] }) +
      chunk({
        candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
      }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function createGoogleRuntime(history: UiMessage[]) {
  return new DesktopAgentRuntime({
    host: {
      call: vi.fn(async (method: string) => {
        if (method === "tools.fileBatchCapabilities" || method === "backgroundJobs.capabilities") {
          return { version: 1, supported: false };
        }
        return {};
      }),
      onNotification: vi.fn(() => () => {}),
    } as never,
    sessionId: "session-gemini-sig",
    mode: "agent",
    provider: gemini3Provider,
    thinkingLevel: "high",
    commandShell,
    history,
    onEvent: vi.fn(),
  });
}

function googleModel<T extends "google-generative-ai" | "google-vertex">(
  api: T,
  id: string,
  provider = api === "google-vertex" ? "google-vertex" : "google",
  overrides: Partial<Model<T>> = {},
): Model<T> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl:
      api === "google-vertex"
        ? "https://us-central1-aiplatform.googleapis.com"
        : "https://generativelanguage.googleapis.com/v1beta",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
    ...overrides,
  };
}

function taskReportRow(delegationId = "del-1"): UiMessage {
  const id = `subagent-completion-${delegationId}`;
  return {
    id,
    turnId: "turn-2",
    role: "tool",
    content: "",
    toolName: "TaskReport",
    toolCallId: id,
    toolArgs: { delegationIds: [delegationId] },
    toolStatus: "success",
    status: "complete",
    createdAt: "2026-01-01T00:00:05.000Z",
    toolResult: {
      content: [
        {
          type: "text",
          text: `Automatically delivered report from a background subagent.\n${JSON.stringify({ delegationId, status: "completed", report: "done" })}`,
        },
      ],
      details: {
        automaticSubagentCompletion: true,
        delegations: [{ delegationId, status: "completed", report: "done" }],
      },
    },
  };
}

function bashCompletionRow(jobId = "job-1"): UiMessage {
  const id = `background-completion-${jobId}`;
  return {
    id,
    turnId: "turn-2",
    role: "tool",
    content: "",
    toolName: "BashOutput",
    toolCallId: id,
    toolArgs: { id: jobId },
    toolStatus: "success",
    status: "complete",
    createdAt: "2026-01-01T00:00:05.000Z",
    toolResult: {
      content: [
        {
          type: "text",
          text: `Automatically delivered result of a background Bash command.\n${JSON.stringify({ id: jobId, state: "exited", exitCode: 0 })}`,
        },
      ],
      details: {
        automaticBackgroundCompletion: true,
        job: { id: jobId, state: "exited", exitCode: 0 },
      },
    },
  };
}

function priorSignedTurn(): UiMessage[] {
  return [
    { id: "u1", role: "user", content: "Delegate the task", createdAt: "2026-01-01T00:00:01.000Z" },
    {
      id: "a1",
      role: "assistant",
      content: "",
      createdAt: "2026-01-01T00:00:02.000Z",
      status: "complete",
      providerId: "google",
      modelId: "gemini-3.1-pro-preview",
      providerReplay: captureAssistantProviderReplay([
        { type: "toolCall", id: "task-call-1", name: "Task", arguments: {}, thoughtSignature: "dGFzay1zaWc=" },
      ]),
    },
    {
      id: "task-call-1",
      role: "tool",
      content: "",
      createdAt: "2026-01-01T00:00:03.000Z",
      toolCallId: "task-call-1",
      toolName: "Task",
      toolArgs: {},
      toolResult: { content: [{ type: "text", text: "Started" }], details: { status: "running", delegationId: "del-1" } },
      toolStatus: "success",
    },
    {
      id: "a2",
      role: "assistant",
      content: "Launched background subagent.",
      createdAt: "2026-01-01T00:00:04.000Z",
      status: "complete",
      providerId: "google",
      modelId: "gemini-3.1-pro-preview",
      providerReplay: captureAssistantProviderReplay([
        { type: "text", text: "Launched background subagent.", textSignature: "dGV4dC1zaWc=" },
      ]),
    },
  ];
}

function assistantWithCalls(
  provider: string,
  api: Api,
  model: string,
  calls: Extract<AssistantMessage["content"][number], { type: "toolCall" }>[],
): AssistantMessage {
  return {
    role: "assistant",
    content: calls,
    api,
    provider,
    model,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: 2,
  };
}

function toolResultFor(callId: string, toolName: string) {
  return {
    role: "toolResult" as const,
    toolCallId: callId,
    toolName,
    content: [{ type: "text" as const, text: "ok" }],
    isError: false,
    timestamp: 3,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Gemini 3+ synthetic and unsigned tool-call thought signatures", () => {
  it("adds skip_thought_signature_validator on live TaskReport continuations without mutating carriers", async () => {
    const captured: { contents: GoogleContent[] }[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      captured.push(JSON.parse(String(init?.body)) as { contents: GoogleContent[] });
      return googleOkResponse();
    });

    const runtime = createGoogleRuntime(priorSignedTurn());
    const internals = runtime as unknown as {
      fullEntries: { id: string; message: AssistantMessage | Record<string, unknown> }[];
    };
    try {
      await runtime.prompt({ text: "", backgroundCompletion: taskReportRow("del-1") }, undefined, "turn-2");
    } finally {
      await runtime.dispose();
    }

    expect(captured).toHaveLength(1);
    const contents = captured[0].contents;
    const taskModelPart = contents
      .filter((entry) => entry.role === "model")
      .flatMap((entry) => entry.parts)
      .find((part) => (part.functionCall as { name?: string } | undefined)?.name === "Task");
    expect(taskModelPart?.thoughtSignature).toBe("dGFzay1zaWc=");

    const textModelPart = contents
      .filter((entry) => entry.role === "model")
      .flatMap((entry) => entry.parts)
      .find((part) => part.text === "Launched background subagent.");
    expect(textModelPart?.thoughtSignature).toBe("dGV4dC1zaWc=");

    const reportModelPart = contents
      .filter((entry) => entry.role === "model")
      .flatMap((entry) => entry.parts)
      .find((part) => (part.functionCall as { name?: string } | undefined)?.name === "TaskReport");
    expect(reportModelPart).toMatchObject({
      functionCall: {
        name: "TaskReport",
        id: "subagent-completion-del-1",
      },
      thoughtSignature: SKIP_THOUGHT_SIGNATURE,
    });

    const reportResponse = contents
      .filter((entry) => entry.role === "user")
      .flatMap((entry) => entry.parts)
      .find((part) => (part.functionResponse as { name?: string } | undefined)?.name === "TaskReport");
    expect(reportResponse).toMatchObject({
      functionResponse: {
        name: "TaskReport",
        id: "subagent-completion-del-1",
      },
    });

    const carrier = internals.fullEntries.find((entry) => entry.id === "subagent-completion-del-1:carrier");
    const carrierCall = (carrier?.message as AssistantMessage | undefined)?.content.find(
      (block) => block.type === "toolCall",
    );
    expect(carrierCall?.thoughtSignature).toBeUndefined();
  });

  it("adds skip_thought_signature_validator on live background BashOutput continuations", async () => {
    const captured: { contents: GoogleContent[] }[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      captured.push(JSON.parse(String(init?.body)) as { contents: GoogleContent[] });
      return googleOkResponse();
    });

    const runtime = createGoogleRuntime(priorSignedTurn());
    try {
      await runtime.prompt({ text: "", backgroundCompletion: bashCompletionRow("job-1") }, undefined, "turn-2");
    } finally {
      await runtime.dispose();
    }

    expect(captured).toHaveLength(1);
    const bashModelPart = captured[0].contents
      .filter((entry) => entry.role === "model")
      .flatMap((entry) => entry.parts)
      .find((part) => (part.functionCall as { name?: string } | undefined)?.name === "BashOutput");
    expect(bashModelPart).toMatchObject({
      functionCall: {
        name: "BashOutput",
        id: "background-completion-job-1",
      },
      thoughtSignature: SKIP_THOUGHT_SIGNATURE,
    });
  });

  it("preserves a real textSignature while signing an attached TaskReport call on rebuild", async () => {
    const captured: { contents: GoogleContent[] }[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      captured.push(JSON.parse(String(init?.body)) as { contents: GoogleContent[] });
      return googleOkResponse();
    });

    const runtime = createGoogleRuntime([...priorSignedTurn(), taskReportRow("del-1")]);
    const internals = runtime as unknown as {
      agent: Agent;
      model: Model<Api>;
      fullEntries: { message: unknown }[];
    };
    try {
      const stream = await internals.agent.streamFunction(
        internals.model,
        {
          messages: [
            ...internals.fullEntries.map((entry) => entry.message),
            { role: "user", content: "follow up", timestamp: 9 },
          ],
        } as never,
        { apiKey: "AIza-test" },
      );
      await stream.result();
    } finally {
      await runtime.dispose();
    }

    expect(captured).toHaveLength(1);
    const reportModelEntry = captured[0].contents.find(
      (entry) =>
        entry.role === "model" &&
        entry.parts.some((part) => (part.functionCall as { name?: string } | undefined)?.name === "TaskReport"),
    );
    expect(reportModelEntry?.parts).toContainEqual(
      expect.objectContaining({
        text: "Launched background subagent.",
        thoughtSignature: "dGV4dC1zaWc=",
      }),
    );
    expect(reportModelEntry?.parts).toContainEqual(
      expect.objectContaining({
        functionCall: expect.objectContaining({
          name: "TaskReport",
          id: "subagent-completion-del-1",
        }),
        thoughtSignature: SKIP_THOUGHT_SIGNATURE,
      }),
    );
  });

  it.each(["gemini-3.1-pro-preview", "gemini-4-neon", "gemini-flash-latest"])(
    "sets the sentinel only on the first unsigned functionCall per model step for Vertex %s",
    (modelId) => {
      const model = googleModel("google-vertex", modelId);
      const context = normalizeContext({
        messages: [
          { role: "user", content: "run two batches", timestamp: 1 },
          assistantWithCalls("google-vertex", "google-vertex", modelId, [
            { type: "toolCall", id: "call-1", name: "TaskReport", arguments: {} },
            { type: "toolCall", id: "call-2", name: "BashOutput", arguments: {} },
          ]),
          toolResultFor("call-1", "TaskReport"),
          toolResultFor("call-2", "BashOutput"),
          assistantWithCalls("google-vertex", "google-vertex", modelId, [
            { type: "toolCall", id: "call-3", name: "Read", arguments: { path: "a.ts" } },
          ]),
          toolResultFor("call-3", "Read"),
        ],
      });

      const modelEntries = convertMessages(model, context).filter((entry) => entry.role === "model");
      expect(modelEntries).toHaveLength(2);
      expect(modelEntries[0].parts?.map((part) => part.thoughtSignature)).toEqual([
        SKIP_THOUGHT_SIGNATURE,
        undefined,
      ]);
      expect(modelEntries[1].parts?.map((part) => part.thoughtSignature)).toEqual([
        SKIP_THOUGHT_SIGNATURE,
      ]);
    },
  );

  it("replaces foreign cross-provider/cross-model tool-call signatures on the first call only", () => {
    const target = googleModel("google-vertex", "gemini-3-flash-preview");
    const context = normalizeContext({
      messages: [
        { role: "user", content: "check", timestamp: 1 },
        assistantWithCalls("anthropic", "anthropic-messages", "claude-sonnet-4-5", [
          { type: "toolCall", id: "foreign-1", name: "Read", arguments: { path: "a.ts" }, thoughtSignature: "dGhlLW90aGVy" },
          { type: "toolCall", id: "foreign-2", name: "Grep", arguments: { pattern: "x" } },
        ]),
        toolResultFor("foreign-1", "Read"),
        toolResultFor("foreign-2", "Grep"),
        assistantWithCalls("google", "google-generative-ai", "gemini-2.5-pro", [
          { type: "toolCall", id: "older-1", name: "Bash", arguments: { command: "ls" } },
        ]),
        toolResultFor("older-1", "Bash"),
      ],
    });

    const modelEntries = convertMessages(target, context).filter((entry) => entry.role === "model");
    expect(modelEntries).toHaveLength(2);
    expect(modelEntries[0].parts?.map((part) => part.thoughtSignature)).toEqual([
      SKIP_THOUGHT_SIGNATURE,
      undefined,
    ]);
    expect(modelEntries[1].parts?.map((part) => part.thoughtSignature)).toEqual([
      SKIP_THOUGHT_SIGNATURE,
    ]);
  });

  it("preserves real standard, URL-safe, and explicit sentinel signatures without signing parallel siblings", () => {
    const model = googleModel("google-generative-ai", "gemini-3.8-flash");
    const context = normalizeContext({
      messages: [
        { role: "user", content: "work", timestamp: 1 },
        assistantWithCalls("google", "google-generative-ai", "gemini-3.8-flash", [
          { type: "toolCall", id: "std-1", name: "Read", arguments: {}, thoughtSignature: "ZmMtc2lnLTE=" },
          { type: "toolCall", id: "std-2", name: "Grep", arguments: {} },
        ]),
        toolResultFor("std-1", "Read"),
        toolResultFor("std-2", "Grep"),
        assistantWithCalls("google", "google-generative-ai", "gemini-3.8-flash", [
          { type: "toolCall", id: "url-1", name: "Read", arguments: {}, thoughtSignature: "ab-_cd==" },
        ]),
        toolResultFor("url-1", "Read"),
        assistantWithCalls("google", "google-generative-ai", "gemini-3.8-flash", [
          { type: "toolCall", id: "sent-1", name: "TaskReport", arguments: {}, thoughtSignature: SKIP_THOUGHT_SIGNATURE },
        ]),
        toolResultFor("sent-1", "TaskReport"),
      ],
    });

    const modelEntries = convertMessages(model, context).filter((entry) => entry.role === "model");
    expect(modelEntries).toHaveLength(3);
    expect(modelEntries[0].parts?.map((part) => part.thoughtSignature)).toEqual([
      "ZmMtc2lnLTE=",
      undefined,
    ]);
    expect(modelEntries[1].parts?.map((part) => part.thoughtSignature)).toEqual(["ab-_cd=="]);
    expect(modelEntries[2].parts?.map((part) => part.thoughtSignature)).toEqual([
      SKIP_THOUGHT_SIGNATURE,
    ]);
  });

  it.each([
    ["google-generative-ai", "gemini-2.5-pro"],
    ["google-generative-ai", "gemini-2.5-flash"],
    ["google-generative-ai", "gemini-2.0-flash"],
    ["google-vertex", "claude-sonnet-4-5"],
    ["google-vertex", "gpt-oss-120b"],
  ] as const)("does not inject the sentinel for %s %s", (api, modelId) => {
    const model = googleModel(api, modelId);
    const context = normalizeContext({
      messages: [
        { role: "user", content: "run", timestamp: 1 },
        assistantWithCalls(model.provider, api, modelId, [
          { type: "toolCall", id: "call-1", name: "Read", arguments: {} },
        ]),
        toolResultFor("call-1", "Read"),
      ],
    });

    const modelEntries = convertMessages(model, context).filter((entry) => entry.role === "model");
    expect(modelEntries).toHaveLength(1);
    expect(modelEntries[0].parts?.[0]?.thoughtSignature).toBeUndefined();
  });
});
