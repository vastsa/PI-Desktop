import type { AgentContext, AgentTool } from "@earendil-works/pi-agent-core";
import { getCurrentTools, getToolStateChanges, toToolDeclaration } from "@earendil-works/pi-ai";
import { automaticCompactionThresholdFor, type ContextBudget } from "./context-budget.js";
import { syncToolActivation } from "./fixed-tool-declarations.js";

export type ModelRequestPreparation = { failure?: unknown; failureMessage?: string };

/** A provisional view neither activates tools nor records a request. */
export function withModelToolDeclarations(context: AgentContext, tools: AgentTool[], activation?: string): AgentContext {
  let messages = context.messages;
  const changes = getToolStateChanges(getCurrentTools(messages), tools.map(toToolDeclaration));
  if (changes.toolsAdded.length || changes.toolsRemoved.length) {
    messages = [...messages, { role: "system", content: "", ...changes, timestamp: Date.now() }];
  }
  if (activation) messages = syncToolActivation(messages, activation);
  return { ...context, messages, tools };
}

export function checkModelRequestBudget(budget: ContextBudget, enabled: boolean, outcome?: ModelRequestPreparation): void {
  if (budget.tokens < budget.hardLimit) return;
  if (!enabled) {
    throw new Error("CONTEXT_TOO_LARGE: context exceeds the model context window while automatic compaction is disabled");
  }
  const detail = outcome?.failureMessage ? `: ${outcome.failureMessage}` : "";
  throw new Error(`CONTEXT_COMPACTION_FAILED: unable to create a checkpoint before the next model request${detail}`, { cause: outcome?.failure });
}

/** Await before Pi's steering poll. Each call prepares one upcoming request. */
export async function prepareModelRequestContext(input: {
  enabled: boolean;
  requested: boolean;
  signal?: AbortSignal;
  budget: () => ContextBudget;
  compact: () => Promise<ModelRequestPreparation>;
}): Promise<ModelRequestPreparation | undefined> {
  input.signal?.throwIfAborted();
  if (!input.enabled) return;
  const budget = input.budget();
  if (!input.requested && budget.tokens < automaticCompactionThresholdFor(budget)) return;
  let outcome: ModelRequestPreparation;
  try {
    outcome = await input.compact();
  } catch (failure) {
    if (failure instanceof Error && failure.name === "AbortError") throw failure;
    outcome = { failure };
  }
  input.signal?.throwIfAborted();
  return outcome;
}

/** Final declarations, delivered steering and one request-only reminder. */
export function validateModelRequestContext(input: {
  context: AgentContext;
  enabled: boolean;
  signal?: AbortSignal;
  outcome?: ModelRequestPreparation;
  prepare: (context: AgentContext) => AgentContext;
  budget: (context: AgentContext) => ContextBudget;
  remind: (context: AgentContext, budget: ContextBudget) => AgentContext;
}): AgentContext {
  input.signal?.throwIfAborted();
  const prepared = input.prepare(input.context);
  const context = input.remind(prepared, input.budget(prepared));
  checkModelRequestBudget(input.budget(context), input.enabled, input.outcome);
  return context;
}
