import { describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, createFauxCore, fauxAssistantMessage, normalizeContext, type TextContent } from "@earendil-works/pi-ai";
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
});

it("forces one-shot provider errors across request and stream phases", async () => {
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
        forceProviderRetry: true,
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
