import type { AgentContext, AgentTool } from "@earendil-works/pi-agent-core";
import { getCurrentTools, getToolStateChanges, toToolDeclaration } from "@earendil-works/pi-ai";
import { automaticCompactionThresholdFor, type ContextBudget } from "./context-budget.js";
import { syncToolActivation } from "./fixed-tool-declarations.js";

/** Reorder detection for PTC direct declarations must match every preview. */
function modelToolStateChanges(
  previous: ReturnType<typeof getCurrentTools>,
  declarations: ReturnType<typeof toToolDeclaration>[],
  reorder = false,
) {
  return reorder && previous.some((tool, index) => tool.name !== declarations[index]?.name)
    ? { toolsRemoved: previous.map((tool) => ({ name: tool.name })), toolsAdded: declarations }
    : getToolStateChanges(previous, declarations);
}

/** A provisional view neither activates tools nor records a request. */
export function withModelToolDeclarations(
  context: AgentContext,
  tools: AgentTool[],
  activation?: string,
  reorder = false,
): AgentContext {
  let messages = context.messages;
  const changes = modelToolStateChanges(getCurrentTools(messages), tools.map(toToolDeclaration), reorder);
  if (changes.toolsAdded.length || changes.toolsRemoved.length) {
    messages = [...messages, { role: "system", content: "", ...changes, timestamp: Date.now() }];
  }
  if (activation) messages = syncToolActivation(messages, activation);
  return { ...context, messages, tools };
}

/**
 * Hard-limit guard failure thrown before a provider request is built when
 * automatic compaction is disabled. The type is the marker that keeps the
 * failure classifiable as local and terminal after pi-agent-core forwards only
 * its message text (issue #2879); the message stays the user-visible wording.
 */
export class LocalContextLimitError extends Error {
  constructor() {
    super("CONTEXT_TOO_LARGE: context exceeds the model context window while automatic compaction is disabled");
    this.name = "LocalContextLimitError";
  }
}

export function checkModelRequestBudget(budget: ContextBudget, enabled: boolean): void {
  if (budget.tokens < budget.hardLimit) return;
  if (!enabled) throw new LocalContextLimitError();
  throw new Error("CONTEXT_COMPACTION_FAILED: checkpoint remained above the safe model context budget");
}

/** Await before Pi's steering poll. Each call prepares one upcoming request. */
export async function prepareModelRequestContext(input: {
  enabled: boolean;
  requested: boolean;
  signal?: AbortSignal;
  budget: () => ContextBudget;
  compact: () => Promise<{ ok: boolean; message?: string }>;
}): Promise<void> {
  input.signal?.throwIfAborted();
  if (!input.enabled) return;
  const budget = input.budget();
  if (!input.requested && budget.tokens < automaticCompactionThresholdFor(budget)) return;
  let outcome: { ok: boolean; message?: string };
  let cause: unknown;
  try {
    outcome = await input.compact();
  } catch (failure) {
    if (failure instanceof Error && failure.name === "AbortError") throw failure;
    cause = failure;
    outcome = { ok: false };
  }
  input.signal?.throwIfAborted();
  if (!outcome.ok) {
    const detail = outcome.message ? `: ${outcome.message}` : "";
    throw new Error(`CONTEXT_COMPACTION_FAILED: unable to create a checkpoint before the next model request${detail}`, { cause });
  }
}

/** Final declarations, delivered steering and one request-only reminder. */
export function validateModelRequestContext(input: {
  context: AgentContext;
  enabled: boolean;
  signal?: AbortSignal;
  prepare: (context: AgentContext) => AgentContext;
  budget: (context: AgentContext) => ContextBudget;
  remind: (context: AgentContext, budget: ContextBudget) => AgentContext;
}): AgentContext {
  input.signal?.throwIfAborted();
  const prepared = input.prepare(input.context);
  const context = input.remind(prepared, input.budget(prepared));
  checkModelRequestBudget(input.budget(context), input.enabled);
  return context;
}
