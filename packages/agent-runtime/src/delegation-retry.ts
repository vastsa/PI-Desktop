import { randomUUID } from "node:crypto";
import type { AskToolRequest } from "@pi-desktop/shared";
import type { DelegationChain } from "./delegation-history.js";
import { safeDelegationFailure } from "./delegation-report.js";

export type FailureStreak = { code: string; count: number };

// An error family, generic rejection or missing classification is not evidence
// of the same failure. In particular, never group on provider-supplied text.
const specificCauses = new Set([
  "SUBAGENT_NO_REPORT", "SUBAGENT_OUTPUT_TRUNCATED", "SUBAGENT_CONTEXT_OVERFLOW",
  "MUTATION_RETRY_BUDGET_EXHAUSTED", "PROVIDER_RATE_LIMITED", "PROVIDER_UNAUTHORIZED",
  "MODEL_NOT_CONFIGURED", "CONTEXT_COMPACTION_FAILED", "CONTEXT_TOO_LARGE",
  "SUBAGENT_RUNTIME_INTERRUPTED", "HOST_OVERLOADED", "HOST_UNAVAILABLE", "TIMEOUT",
  "SUBAGENT_TIMEOUT", "SUBAGENT_IDLE_TIMEOUT", "SUBAGENT_DURATION_TIMEOUT",
]);

/** Shared fold for native settlements and rebuilding persisted Task rows. */
export function nextFailureStreak(previous: FailureStreak | undefined, status?: string, code?: string): FailureStreak | undefined {
  if ((status !== "failed" && status !== "timed_out") || !code || !specificCauses.has(code)) return undefined;
  return { code, count: previous?.code === code ? previous.count + 1 : 1 };
}

const retryOnce = "Retry just this once";
const confirmationLifetimeMs = 5 * 60_000;

/** Session-local. The immutable chain snapshot changes at each start and
 * settlement. Remember the question, never its answer, so concurrent calls
 * and further attempts in the same turn cannot borrow an approval or nag. */
export class DelegationRetryGate {
  private asked = new WeakSet<DelegationChain>();
  private generation = new AbortController();

  get launchSignal(): AbortSignal {
    return this.generation.signal;
  }

  invalidate(): void {
    this.generation.abort();
    this.generation = new AbortController();
  }

  newUserTurn(): void {
    this.invalidate();
    this.asked = new WeakSet();
  }

  async approve(input: {
    sessionId: string;
    toolCallId: string;
    chain: DelegationChain;
    signal?: AbortSignal;
    ask: (request: AskToolRequest, signal: AbortSignal) => Promise<Array<string[] | null>>;
  }): Promise<boolean> {
    const { chain, sessionId, toolCallId, ask } = input;
    const streak = chain.failureStreak;
    if (!streak || streak.count < 3) return true;
    if (this.asked.has(chain) || !chain.latestDelegationId || input.signal?.aborted) return false;
    this.asked.add(chain);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), confirmationLifetimeMs);
    timer.unref?.();
    const signal = AbortSignal.any([this.launchSignal, controller.signal, ...(input.signal ? [input.signal] : [])]);
    try {
      const reason = safeDelegationFailure(streak).message;
      const answers = await ask({
        sessionId, toolCallId, requestId: randomUUID(),
        questions: [{
          question: `${chain.agentName} has failed ${streak.count} times in a row. ${reason} Retry delegation ${chain.latestDelegationId} once?`,
          options: ["Do not retry", retryOnce],
        }],
      }, signal);
      return !signal.aborted && answers.length === 1 && answers[0]?.length === 1 && answers[0][0] === retryOnce;
    } catch {
      process.stderr.write("[agent-runtime] subagent retry confirmation unavailable\n");
      return false;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
}
