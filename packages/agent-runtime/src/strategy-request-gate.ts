import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import type { ContextBudget } from "./context-budget.js";
import { estimateOutputCapInputTokens } from "./output-cap.js";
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
    const growth = this.serializedTokens(after) - this.serializedTokens(before);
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

  private serializedTokens(payload: unknown): number {
    const json = JSON.stringify(payload) ?? "";
    return Math.max(
      Math.ceil(json.length / ESTIMATED_TEXT_CHARS_PER_TOKEN),
      estimateOutputCapInputTokens({ messages: [], systemPrompt: json }, this.model),
    );
  }
}
