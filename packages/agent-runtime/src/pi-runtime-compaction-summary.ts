import { randomUUID } from "node:crypto";
import { retryAssistantCall } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  Models,
  RetryCallbacks,
  RetryPolicy,
  SimpleStreamOptions,
  StopReason,
  Usage,
} from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { addSummaryUsage } from "./compaction-summary-input.js";
import { completeAutomaticSummary, type AutomaticSummaryRetry } from "./compaction-summary-retry.js";
import {
  estimateSummaryTokens,
  rejectSummaryText,
  summaryBodyBudget,
  summaryRequestPlan,
  summaryThinkingLevel,
  type SummaryRejection,
  type SummaryRequestBudget,
} from "./compaction-summary-budget.js";
import {
  checkpointFileLists,
  formatFileAppendix,
} from "./compaction-summary-text.js";
import { convertToLlm, serializeConversation, textFromContent } from "./pi-runtime-messages.js";
import type {
  CompactResult,
  CompactionPreparation,
  Result,
  RuntimeThinkingLevel,
} from "./pi-runtime-types.js";
import { CompactionError } from "./pi-runtime-types.js";

const SUMMARY_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARY_FORMAT = `Use this EXACT format:

## Goal
[What the user is trying to accomplish now. Several items only if the session covers different tasks.]

## Constraints & Preferences
- [Every user constraint, preference, or requirement still in force]

## Progress
### Done
- [x] [One line per outcome]

### In Progress
- [ ] [Current work]

### Blocked
- [Open blockers only]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of next steps]

## Critical Context
- [Data, examples, or references needed to continue]`;

/**
 * Rules shared by the first and every later checkpoint (issue #3099). The
 * summary is a handoff, rewritten in full each time and sized against a
 * target, so it converges instead of accreting every earlier generation.
 */
function handoffRules(target: number): string {
  return `Write a handoff, not a log:
- Record outcomes and the current state, not the sequence of attempts. Completed work is one line per result.
- Keep every user constraint and preference that still applies, and every unfinished task.
- Preserve exact file paths, function names, commands, and error messages the next step needs.
- Drop resolved errors, answered questions, abandoned approaches, superseded plans, and raw tool output.
- Do not list the files read or modified; the host appends that list itself.
- Write "(none)" under any section that has nothing to say.
- Aim for about ${target} tokens in total.`;
}

function newSummaryPrompt(target: number): string {
  return `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

${handoffRules(target)}

${SUMMARY_FORMAT}`;
}

function updateSummaryPrompt(target: number): string {
  return `The messages above are NEW conversation messages. The <previous-summary> tags hold the checkpoint written before them.

Create a structured context checkpoint summary that another LLM will use to continue the work. Rewrite it from scratch as one current handoff; the previous summary is reference material, not text to preserve:
- The new messages and the user's latest direction take precedence over the previous summary.
- Carry forward only what still matters: active goals, constraints and preferences still in force, unfinished work, decisions that still constrain the next step, and context needed to continue.
- Merge duplicates. Move finished work to Done as a single outcome line.
- Do not reproduce the <previous-summary> tags, file lists, or any other wrapper text.

${handoffRules(target)}

${SUMMARY_FORMAT}`;
}

function turnPrefixPrompt(target: number): string {
  return `This is the PREFIX of a turn that was too large to keep. The SUFFIX (recent work) is retained.

Summarize the prefix to provide context for the retained suffix:

## Original Request
[What did the user ask for in this turn?]

## Early Progress
- [Key decisions and work done in the prefix]

## Context for Suffix
- [Information needed to understand the retained recent work]

Be concise: aim for about ${target} tokens. Focus on what's needed to understand the kept suffix.`;
}

const REJECTION_TEXT: Record<SummaryRejection, string> = {
  empty: "it contained no summary text",
  truncated: "it was cut off at the output limit",
  oversized: "it was longer than the allowed size",
};

function correctionNote(kind: SummaryRejection, target: number): string {
  return `\n\nYour previous attempt at this summary was rejected because ${REJECTION_TEXT[kind]}. Write the complete summary again in at most ${target} tokens, keeping only what the next step needs.`;
}

type SummaryRetry = RetryPolicy | AutomaticSummaryRetry;

type SummaryRequestOptions = {
  previousSummary?: string;
  customInstructions?: string;
  errorLabel?: string;
  thinkingLevel?: RuntimeThinkingLevel;
  signal?: AbortSignal;
  retry?: SummaryRetry;
  callbacks?: RetryCallbacks;
  /** Overrides the new/update prompt; receives the target token count. */
  prompt?: (target: number) => string;
};

type SummaryResponse = {
  text: string;
  usage: Usage;
  stopReason: StopReason;
};

async function sendSummaryRequest(
  promptText: string,
  model: Model<Api>,
  maxTokens: number,
  reasoning: "minimal" | "low" | undefined,
  options: SummaryRequestOptions,
  models: Models,
): Promise<Result<SummaryResponse>> {
  const context: Context = {
    systemPrompt: SUMMARY_SYSTEM_PROMPT,
    messages: [{
      role: "user",
      content: [{ type: "text", text: promptText }],
      timestamp: Date.now(),
    }],
  };
  const requestOptions: SimpleStreamOptions = {
    maxTokens,
    ...(reasoning ? { reasoning } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    cacheRetention: "none",
    sessionId: randomUUID(),
  };
  let response: AssistantMessage;
  const errorLabel = options.errorLabel ?? "Summarization";
  try {
    // Exactly one retry owner. The bounded pi policy remains unchanged for
    // manual compaction and for sessions without unattended recovery.
    response = options.retry && "provider" in options.retry
      ? await completeAutomaticSummary(models, model, context, requestOptions, options.retry)
      : await retryAssistantCall(
          () => models.completeSimple(model, context, requestOptions),
          options.retry,
          options.signal,
          options.callbacks,
        );
  } catch (error) {
    if (options.signal?.aborted || (options.retry && "provider" in options.retry && error instanceof Error && error.name === "AbortError")) {
      return {
        ok: false,
        error: new CompactionError(
          "aborted",
          error instanceof Error ? error.message : `${errorLabel} aborted`,
        ),
      };
    }
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        error instanceof Error ? error.message : `${errorLabel} failed`,
      ),
    };
  }
  if (response.stopReason === "aborted" || options.signal?.aborted) {
    return {
      ok: false,
      error: new CompactionError("aborted", response.errorMessage || `${errorLabel} aborted`),
    };
  }
  if (response.stopReason === "error") {
    return {
      ok: false,
      error: new CompactionError(
        "summarization_failed",
        `${errorLabel} failed: ${response.errorMessage || "Unknown error"}`,
      ),
    };
  }
  // Thinking blocks are excluded, so a thinking-only reply extracts to "".
  return {
    ok: true,
    value: {
      text: textFromContent(response.content),
      usage: response.usage,
      stopReason: response.stopReason,
    },
  };
}

/**
 * One summary within `bodyCap` visible tokens. The reply is accepted only
 * when it has text, was not cut at the output limit, and fits the cap; one
 * rejection per logical compaction is asked again, shorter, through the
 * shared correction allowance. A cancelled request is never retried.
 */
async function requestSummary(
  messages: AgentMessage[],
  model: Model<Api>,
  budget: SummaryRequestBudget,
  bodyCap: number,
  options: SummaryRequestOptions,
  models: Models,
): Promise<Result<{ text: string; usage: Usage }>> {
  let plan = summaryRequestPlan(
    model, summaryThinkingLevel(model, options.thinkingLevel), bodyCap, budget.limits.legacyOutput,
  );
  const { target } = summaryBodyBudget({ ...budget.limits, summaryCap: plan.bodyCap }, 0);
  const previousSummary = options.previousSummary;
  const prompt = options.prompt ?? (previousSummary ? updateSummaryPrompt : newSummaryPrompt);
  const instructions = (requested: number) => options.customInstructions
    ? `${prompt(requested)}\n\nAdditional focus: ${options.customInstructions}`
    : prompt(requested);
  const conversation = serializeConversation(convertToLlm(messages));
  let head = `<conversation>\n${conversation}\n</conversation>\n\n`;
  if (previousSummary) {
    head += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
  }
  const errorLabel = options.errorLabel ?? "Summarization";
  let usage: Usage | undefined;
  let promptText = head + instructions(target);
  for (;;) {
    const sent = await sendSummaryRequest(promptText, model, plan.maxTokens, plan.thinking, options, models);
    if (!sent.ok) return sent;
    usage = addSummaryUsage(usage, sent.value.usage);
    const rejection = rejectSummaryText(sent.value.text, sent.value.stopReason, plan.bodyCap);
    if (!rejection) return { ok: true, value: { text: sent.value.text, usage: usage ?? sent.value.usage } };
    if (options.signal?.aborted) {
      return { ok: false, error: new CompactionError("aborted", `${errorLabel} aborted`) };
    }
    if (!budget.correction.take()) {
      return {
        ok: false,
        error: new CompactionError(
          "summary_rejected",
          `${errorLabel} failed: ${rejectionMessage(rejection.kind, rejection.tokens, plan.bodyCap)}`,
        ),
      };
    }
    // A reply that ran out of room — empty or cut off — may have spent the
    // ceiling on reasoning; the correction is asked for without it.
    if (rejection.kind !== "oversized" && plan.thinking) {
      plan = summaryRequestPlan(model, undefined, plan.bodyCap, budget.limits.legacyOutput);
    }
    const corrected = Math.max(1, Math.floor(target / 2));
    promptText = head + instructions(corrected) + correctionNote(rejection.kind, corrected);
  }
}

function rejectionMessage(kind: SummaryRejection, tokens: number, cap: number): string {
  switch (kind) {
    case "empty": return "empty summary text";
    case "truncated": return "summary was cut off at the output limit";
    case "oversized": return `summary of ~${tokens} tokens exceeds the ${cap}-token limit`;
  }
}

export async function generateSummaryWithUsage(
  currentMessages: AgentMessage[],
  models: Models,
  model: Model<Api>,
  budget: SummaryRequestBudget,
  customInstructions: string | undefined,
  previousSummary: string | undefined,
  thinkingLevel: RuntimeThinkingLevel | undefined,
  retry: SummaryRetry | undefined,
  callbacks: RetryCallbacks | undefined,
  signal: AbortSignal | undefined,
): Promise<Result<{ text: string; usage: Usage }>> {
  return requestSummary(currentMessages, model, budget, budget.limits.summaryCap, {
    ...(customInstructions ? { customInstructions } : {}),
    ...(previousSummary ? { previousSummary } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(retry ? { retry } : {}),
    ...(callbacks ? { callbacks } : {}),
    ...(signal ? { signal } : {}),
  }, models);
}

const SPLIT_TURN_SEPARATOR = "\n\n---\n\n**Turn Context (split turn):**\n\n";

export async function compact(
  preparation: CompactionPreparation,
  models: Models,
  model: Model<Api>,
  budget: SummaryRequestBudget,
  customInstructions: string | undefined,
  thinkingLevel: RuntimeThinkingLevel | undefined,
  retry: SummaryRetry | undefined,
  callbacks: RetryCallbacks | undefined,
  signal: AbortSignal | undefined,
): Promise<Result<CompactResult>> {
  const lists = checkpointFileLists(preparation.fileOps);
  const appendix = formatFileAppendix(lists, preparation.recentFileOps, budget.limits.fileCap);
  const { bodyCap } = summaryBodyBudget(budget.limits, estimateSummaryTokens(appendix));
  const shared = {
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(retry ? { retry } : {}),
    ...(callbacks ? { callbacks } : {}),
    ...(signal ? { signal } : {}),
  };
  const history = {
    ...(preparation.previousSummary ? { previousSummary: preparation.previousSummary } : {}),
    ...(customInstructions ? { customInstructions } : {}),
    ...shared,
  };
  let summary: string;
  let usage: Usage | undefined;
  if (preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0) {
    // Both halves share the one body cap.
    const prefixCap = Math.max(
      1,
      Math.floor(bodyCap * 0.4) - estimateSummaryTokens(SPLIT_TURN_SEPARATOR),
    );
    const historyCap = Math.max(1, bodyCap - Math.floor(bodyCap * 0.4));
    let historyText = "No prior history.";
    let historyUsage: Usage | undefined;
    if (preparation.messagesToSummarize.length > 0) {
      const result = await requestSummary(
        preparation.messagesToSummarize, model, budget, historyCap, history, models,
      );
      if (!result.ok) return result;
      historyText = result.value.text;
      historyUsage = result.value.usage;
    }
    const prefix = await requestSummary(
      preparation.turnPrefixMessages,
      model,
      budget,
      prefixCap,
      { prompt: turnPrefixPrompt, errorLabel: "Turn prefix summarization", ...shared },
      models,
    );
    if (!prefix.ok) return prefix;
    summary = `${historyText}${SPLIT_TURN_SEPARATOR}${prefix.value.text}`;
    usage = addSummaryUsage(historyUsage, prefix.value.usage);
  } else {
    const result = await requestSummary(
      preparation.messagesToSummarize, model, budget, bodyCap, history, models,
    );
    if (!result.ok) return result;
    summary = result.value.text;
    usage = result.value.usage;
  }
  return {
    ok: true,
    value: {
      summary: summary + appendix,
      tokensBefore: preparation.tokensBefore,
      ...(usage ? { usage } : {}),
      retainedTail: preparation.retainedTail,
      details: appendix ? { ...lists, fileAppendixOffset: summary.length } : lists,
    },
  };
}
