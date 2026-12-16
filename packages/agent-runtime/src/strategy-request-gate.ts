import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import type { ContextBudget } from "./context-budget.js";
import { ESTIMATED_CHARS_PER_IMAGE, estimateOutputCapInputTokens } from "./output-cap.js";
import { ESTIMATED_TEXT_CHARS_PER_TOKEN } from "./pi-runtime-estimates.js";
import { setupErrorMessage } from "./provider-retry.js";
import { strategyRequestBudget } from "./request-budget.js";

const REWRITE_TOO_LARGE =
  "CONTEXT_TOO_LARGE: extension-rewritten request exceeds the safe model budget";

/**
 * The hard-limit boundary for one strategy-managed model request (#2879).
 *
 * `convertToLlm` measures the strategy projection, but plugin model context
 * is appended to the request afterwards and a trusted extension may rewrite
 * the provider payload in `before_provider_request`. The gate re-measures the
 * request each attempt actually opens, then charges any rewrite's growth, so
 * an over-budget request stops locally with `CONTEXT_TOO_LARGE` before any
 * byte reaches the provider. It only estimates; the projection never re-runs.
 */
export class StrategyRequestGate {
  private budget: ContextBudget | undefined;
  private rejection: Error | undefined;

  constructor(private readonly model: Model<Api>) {}

  /** Measure the messages one attempt sends. Throws before the attempt opens. */
  admitMessages(messages: Message[]): void {
    this.budget = undefined;
    this.rejection = undefined;
    this.budget = strategyRequestBudget(this.model, messages);
  }

  /**
   * Charge an extension payload replacement. Throwing here, inside the
   * adapter's `onPayload`, ends the attempt before the request is sent.
   */
  admitRewrite(before: unknown, after: unknown): void {
    const growth = this.contentTokens(after) - this.contentTokens(before);
    if (!this.budget || this.budget.tokens + growth >= this.budget.hardLimit) {
      this.rejection = new Error(REWRITE_TOO_LARGE);
      throw this.rejection;
    }
  }

  /**
   * Some adapters reword `onPayload` failures as a generic local preparation
   * error. Restore the budget rejection so callers see `CONTEXT_TOO_LARGE`.
   */
  surface(inner: AssistantMessageEventStream): AssistantMessageEventStream {
    const outer = createAssistantMessageEventStream();
    void (async () => {
      let rejected: AssistantMessage | undefined;
      for await (const event of inner) {
        if (event.type === "error" && event.reason === "error" && this.rejection) {
          rejected = setupErrorMessage(this.model, this.rejection, false);
          outer.push({ type: "error", reason: "error", error: rejected });
        } else {
          outer.push(event);
        }
      }
      outer.end(rejected ?? await inner.result());
    })();
    return outer;
  }

  private contentTokens(payload: unknown): number {
    const { text, images } = payloadContent(payload);
    const media = Array.from({ length: images }, () => ({ type: "image" as const, data: "", mimeType: "image/png" }));
    return Math.max(
      Math.ceil((text.length + images * ESTIMATED_CHARS_PER_IMAGE) / ESTIMATED_TEXT_CHARS_PER_TOKEN),
      estimateOutputCapInputTokens({
        messages: images ? [{ role: "user", content: media }] : [], systemPrompt: text,
      }, this.model),
    );
  }
}

const INLINE_IMAGE_URL = /^data:image\/[\w.+-]+;base64,/;
const IMAGE_URL_KEYS = new Set(["url", "image_url"]);

/**
 * The content a provider tokenizes in an adapter payload: decoded keys and
 * values. Its JSON form escapes every quote and backslash, so equal JSON
 * lengths can hide very different content. Inline images count once each,
 * however long their encoding: OpenAI image data URLs, Anthropic `source` and
 * Google `inlineData` (raw base64 beside an image media type), and Bedrock
 * bytes. A data URL in a text field is text to the provider, so it stays text.
 */
function payloadContent(payload: unknown): { text: string; images: number } {
  const parts: string[] = [];
  let images = 0;
  const seen = new WeakSet<object>();
  const visit = (value: unknown, key?: string): void => {
    if (typeof value === "string") {
      if (key !== undefined && IMAGE_URL_KEYS.has(key) && INLINE_IMAGE_URL.test(value.slice(0, 64))) images += 1;
      else parts.push(value);
      return;
    }
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
      parts.push(String(value));
      return;
    }
    if (!value || typeof value !== "object") return;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      images += 1;
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const record = value as Record<string, unknown>;
    const mediaType = record.media_type ?? record.mimeType;
    if (typeof record.data === "string" && typeof mediaType === "string" && mediaType.startsWith("image/")) {
      images += 1;
      return;
    }
    for (const [name, child] of Object.entries(record)) {
      parts.push(name);
      visit(child, name);
    }
  };
  visit(payload);
  return { text: parts.join(" "), images };
}
