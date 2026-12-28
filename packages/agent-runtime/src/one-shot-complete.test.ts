import { describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, createFauxCore, fauxAssistantMessage, normalizeContext, type AssistantMessage, type TextContent } from "@earendil-works/pi-ai";
import { completeOneShot } from "./one-shot-complete.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

const provider: RuntimeProviderConfig = {
  id: "fixture", name: "Fixture", modelId: "fixture-model", apiStyle: "responses",
  baseUrl: "https://example.invalid/v1", apiKey: "", authKind: "none",
  supportsReasoning: false, supportedThinkingLevels: ["off"],
};
const commentary: TextContent = {
  type: "text", text: "I have the result.\n",
  textSignature: JSON.stringify({ v: 1, id: "msg_progress", phase: "commentary" }),
};

function completeWithText(...content: TextContent[]) {
  const faux = createFauxCore({ api: "openai-responses", provider: provider.id });
  faux.setResponses([fauxAssistantMessage(content)]);
  return completeOneShot(provider, { messages: [{ role: "user", content: "What is 6 × 7?", timestamp: 1 }] }, "off", {
    stream: (model, context, options) => faux.streamSimple(model, normalizeContext(context), options),
  });
}

describe("completeOneShot Responses answers", () => {
  it("returns the final answer without its preceding commentary", async () => {
    const result = await completeWithText(commentary, {
      type: "text", text: "42",
      textSignature: JSON.stringify({ v: 1, id: "msg_answer", phase: "final_answer" }),
    });
    expect(result.text).toBe("42");
  });

  it("rejects commentary alone as an empty completion", async () => {
    await expect(completeWithText(commentary)).rejects.toMatchObject({
      errorCode: "EMPTY_COMPLETION", message: "The model returned no text.",
    });
  });

  it("preserves non-retriable classification for thrown JS runtime errors", async () => {
    let calls = 0;
    await expect(
      completeOneShot(
        provider,
        { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
        "off",
        {
          stream: () => {
            calls += 1;
            throw new RangeError("Invalid count value");
          },
        },
      ),
    ).rejects.toMatchObject({
      errorCode: "PROVIDER_ERROR",
      data: expect.objectContaining({ retriable: false }),
    });
    expect(calls).toBe(1);
  });

  it("falls back to Completion failed. when errorMessage is empty with a cause stub", async () => {
    let calls = 0;
    await expect(
      completeOneShot(
        provider,
        { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
        "off",
        {
          stream: () => {
            calls += 1;
            const inner = createAssistantMessageEventStream();
            const error = Object.defineProperty(
              fauxAssistantMessage([], { stopReason: "error", errorMessage: "" }) as AssistantMessage,
              "cause",
              { value: new TypeError("") },
            );
            queueMicrotask(() => {
              inner.push({ type: "error", reason: "error", error });
              inner.end(error);
            });
            return inner;
          },
        },
      ),
    ).rejects.toMatchObject({
      errorCode: "PROVIDER_ERROR",
      message: "Completion failed.",
      data: expect.objectContaining({ retriable: false }),
    });
    expect(calls).toBe(1);
  });

  it("uses cause.message when errorMessage is empty and cause carries detail", async () => {
    let calls = 0;
    await expect(
      completeOneShot(
        provider,
        { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
        "off",
        {
          providerRetryRules: [{ providerId: provider.id, keyword: "some detail" }],
          stream: () => {
            calls += 1;
            const inner = createAssistantMessageEventStream();
            const error = Object.defineProperty(
              fauxAssistantMessage([], { stopReason: "error", errorMessage: "" }) as AssistantMessage,
              "cause",
              { value: new TypeError("some detail") },
            );
            queueMicrotask(() => {
              inner.push({ type: "error", reason: "error", error });
              inner.end(error);
            });
            return inner;
          },
        },
      ),
    ).rejects.toMatchObject({
      errorCode: "PROVIDER_ERROR",
      message: "some detail",
      data: expect.objectContaining({ retriable: false }),
    });
    expect(calls).toBe(1);
  });

  it("treats an own undefined cause with no errorMessage as a generic retryable failure", async () => {
    vi.useFakeTimers();
    try {
      const promise = completeOneShot(
        provider,
        { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
        "off",
        {
          stream: () => {
            const inner = createAssistantMessageEventStream();
            const error = Object.defineProperty(
              fauxAssistantMessage([], { stopReason: "error", errorMessage: undefined }) as AssistantMessage,
              "cause",
              { value: undefined },
            );
            queueMicrotask(() => {
              inner.push({ type: "error", reason: "error", error });
              inner.end(error);
            });
            return inner;
          },
        },
      );
      const assertion = expect(promise).rejects.toMatchObject({
        errorCode: "PROVIDER_ERROR",
        message: "Completion failed.",
        data: expect.objectContaining({ retriable: true }),
      });
      await vi.runAllTimersAsync();
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves local request preparation diagnostics when errorMessage is empty", async () => {
    let calls = 0;
    await expect(
      completeOneShot(
        provider,
        { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
        "off",
        {
          providerRetryRules: [{ providerId: provider.id, keyword: "local request" }],
          stream: () => {
            calls += 1;
            const inner = createAssistantMessageEventStream();
            const error = {
              ...fauxAssistantMessage([], { stopReason: "error", errorMessage: "" }),
              errorDetails: {
                code: "LOCAL_REQUEST_ERROR",
                phase: "request-preparation",
                message: "Local request preparation failed.",
                causeName: "TypeError",
              },
            } as AssistantMessage;
            queueMicrotask(() => {
              inner.push({ type: "error", reason: "error", error });
              inner.end(error);
            });
            return inner;
          },
        },
      ),
    ).rejects.toMatchObject({
      errorCode: "INTERNAL",
      message: "Local request preparation failed.",
      data: expect.objectContaining({ retriable: false, origin: "local", phase: "request-preparation", causeName: "TypeError" }),
    });
    expect(calls).toBe(1);
  });
});

it("retries matching one-shot provider errors across request and stream phases", async () => {
  const faux = createFauxCore({ api: "openai-responses", provider: provider.id });
  faux.setResponses([fauxAssistantMessage([{ type: "text", text: "42" }])]);
  let attempts = 0;
  vi.useFakeTimers();
  try {
    const completion = completeOneShot(
      provider,
      { messages: [{ role: "user", content: "What is 6 × 7?", timestamp: 1 }] },
      "off",
      {
        providerRetryRules: [{ providerId: provider.id, statusCode: 401, keyword: "invalid" }],
        stream: (model, context, options) => {
          attempts += 1;
          if (attempts === 1) throw new Error("401: invalid api key");
          if (attempts === 2) {
            const failed = createAssistantMessageEventStream();
            const message = Object.assign(
              fauxAssistantMessage([{ type: "text", text: "partial" }]),
              { stopReason: "error" as const, errorMessage: "401: invalid api key" },
            );
            queueMicrotask(() => {
              failed.push({ type: "start", partial: message });
              failed.push({ type: "error", reason: "error", error: message });
              failed.end(message);
            });
            return failed;
          }
          return faux.streamSimple(model, normalizeContext(context), options);
        },
      },
    );
    await vi.runAllTimersAsync();
    await expect(completion).resolves.toMatchObject({ text: "42" });
    expect(attempts).toBe(3);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  [provider.id, 401, 11],
  ["other", 401, 1],
  [provider.id, 403, 1],
] as const)("bounds one-shot retries for %s status %i across both controllers", async (providerId, statusCode, calls) => {
  vi.useFakeTimers();
  try {
    const stream = vi.fn(() => {
      const failed = createAssistantMessageEventStream();
      const message = fauxAssistantMessage([], { stopReason: "error", errorMessage: "401: invalid api key" }) as AssistantMessage;
      queueMicrotask(() => {
        failed.push({ type: "error", reason: "error", error: message });
        failed.end(message);
      });
      return failed;
    });
    const completion = completeOneShot(provider, { messages: [] }, "off", {
      providerRetryRules: [{ providerId, statusCode }], stream,
    });
    const assertion = expect(completion).rejects.toMatchObject({ errorCode: "PROVIDER_UNAUTHORIZED" });
    await vi.runAllTimersAsync();
    await assertion;
    expect(stream).toHaveBeenCalledTimes(calls);
  } finally {
    vi.useRealTimers();
  }
});
