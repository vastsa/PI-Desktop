import type {
  ContextCompactionMark,
  MessageUsage,
  LiveContextWindowEntry,
  ModelInfo,
  ProviderPublic,
  UiMessage,
} from "@pi-desktop/shared";
import { DEFAULT_CONTEXT_WINDOW, resolveContextCapacity } from "./context-usage";
import { getSessionMessageSnapshot } from "./session-transcript-updates";
import { getTranscriptProjection } from "./transcript-projection";
import { getRequestSummary } from "./transcript-summary";

export type LatestTurnContextInspector = {
  usage: MessageUsage;
  turnUsage: MessageUsage;
  legacyUsage?: MessageUsage[];
  contextWindow: number;
  ceilingContextWindow?: number;
  contextWindowPercent?: number;
  inputLimit?: number;
  contextWindowEstimated?: boolean;
  tools: UiMessage[];
  responseDurationMs?: number;
  responseOutputTokens?: number;
  responseOutputEstimated: boolean;
  /**
   * Estimated context after the newest compaction, present only while no
   * request after that compaction has reported usage (#2015).
   */
  compactedContextTokens?: number;
};

const inspectors = new WeakMap<object, LatestTurnContextInspector>();

function sameUsage(previous: MessageUsage, next: MessageUsage): boolean {
  return previous === next || (
    Object.keys(previous).length === Object.keys(next).length &&
    Object.keys(next).every((key) => previous[key as keyof MessageUsage] === next[key as keyof MessageUsage])
  );
}

/**
 * The composer mirrors the newest parent turn with usage, not a later live turn
 * without totals. It shares the transcript projection instead of rebuilding it.
 */
export function latestTurnContextInspector(
  messages: UiMessage[],
  providerModels: Record<string, ModelInfo[]>,
  providers: ProviderPublic[],
  compactions?: readonly ContextCompactionMark[],
  currentModel?: { providerId?: string; modelId?: string },
  liveContextWindows?: Record<string, LiveContextWindowEntry>,
): LatestTurnContextInspector | undefined {
  const compaction = compactions?.at(-1);
  let latestUsageMessage: UiMessage | undefined;
  // Walking back from the tail, meeting the checkpoint anchor before any
  // usage means that usage predates the compaction.
  let usagePredatesCompaction = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (compaction && message.id === compaction.throughMessageId) {
      usagePredatesCompaction = true;
    }
    if (message.role === "assistant" && message.status !== "streaming" && message.usage &&
        !message.parentToolCallId && !message.nestedParentToolCallId) {
      latestUsageMessage = message;
      break;
    }
  }
  if (!latestUsageMessage?.usage) return undefined;
  const latestUsage = latestUsageMessage.usage;
  const snapshot = getSessionMessageSnapshot(messages);
  // Failed or stopped replies can report usage without entering model history.
  // Their UI row then follows the checkpoint anchor even if /compact ran later.
  if (!usagePredatesCompaction && compaction?.createdAt) {
    const reply = latestUsageMessage;
    const failedOrStopped = reply.status === "error" || reply.status === "aborted" ||
      reply.isError || reply.error;
    usagePredatesCompaction = reply.role === "assistant" && Boolean(failedOrStopped) &&
      snapshot.positions.has(compaction.throughMessageId) &&
      Date.parse(reply.createdAt) < Date.parse(compaction.createdAt);
  }
  const compactedContextTokens = usagePredatesCompaction
    ? compaction?.contextTokens
    : undefined;
  const windowModel = compactedContextTokens !== undefined
    ? compaction?.providerId && compaction.modelId
      ? compaction
      : currentModel?.providerId && currentModel.modelId
        ? currentModel
        : latestUsageMessage
    : latestUsageMessage;
  const current = currentModel?.providerId && currentModel.modelId
    ? resolveContextCapacity(currentModel.providerId, currentModel.modelId, providerModels, providers, liveContextWindows)
    : undefined;
  const previousModelCapacity = resolveContextCapacity(
    windowModel?.providerId, windowModel?.modelId, providerModels, providers, liveContextWindows,
  );
  const capacity = current && (current.capped || previousModelCapacity?.capped) ? current : previousModelCapacity;
  const effectiveContextWindow = capacity?.effectiveWindow;

  const { entries } = getTranscriptProjection(messages, compactions);
  let latestTurn: ReturnType<typeof getRequestSummary> | undefined;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.kind !== "assistant-turn") continue;
    const summary = getRequestSummary(entry);
    if (summary.latestUsageMessage?.id === latestUsageMessage.id ||
        entry.modelMessages?.some(row => row.id === latestUsageMessage.id)) {
      latestTurn = summary;
      break;
    }
  }
  const result: LatestTurnContextInspector = {
    usage: latestUsage,
    turnUsage: latestTurn?.usage ?? latestUsage,
    legacyUsage: latestTurn?.legacyUsage,
    contextWindow: effectiveContextWindow ?? DEFAULT_CONTEXT_WINDOW,
    inputLimit: capacity?.inputLimit,
    ...(capacity?.capped ? { ceilingContextWindow: capacity.ceiling, contextWindowPercent: capacity.percent } : {}),
    ...(effectiveContextWindow === undefined ? { contextWindowEstimated: true } : {}),
    tools: latestTurn?.tools ?? [],
    responseDurationMs: latestTurn?.responseDurationMs,
    responseOutputTokens: latestTurn?.responseOutputTokens,
    responseOutputEstimated: latestTurn?.responseOutputEstimated ?? false,
    ...(compactedContextTokens !== undefined ? { compactedContextTokens } : {}),
  };
  const { owner } = snapshot;
  const previous = inspectors.get(owner);
  if (previous && previous.usage === result.usage &&
    sameUsage(previous.turnUsage, result.turnUsage) &&
    previous.legacyUsage?.length === result.legacyUsage?.length &&
    (!previous.legacyUsage || previous.legacyUsage.every((record, index) => record === result.legacyUsage?.[index])) &&
    previous.contextWindow === result.contextWindow &&
    previous.inputLimit === result.inputLimit && previous.ceilingContextWindow === result.ceilingContextWindow &&
    previous.contextWindowPercent === result.contextWindowPercent &&
    previous.contextWindowEstimated === result.contextWindowEstimated &&
    previous.compactedContextTokens === result.compactedContextTokens &&
    previous.responseDurationMs === result.responseDurationMs &&
    previous.responseOutputTokens === result.responseOutputTokens &&
    previous.responseOutputEstimated === result.responseOutputEstimated &&
    previous.tools.length === result.tools.length &&
    previous.tools.every((tool, index) => tool === result.tools[index])
  ) return previous;
  inspectors.set(owner, result);
  return result;
}
