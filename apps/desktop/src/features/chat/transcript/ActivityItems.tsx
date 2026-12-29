import { memo } from "react";
import type { AssistantActivityItem } from "../../../lib/assistant-turns";
import { isDelegationActivityItem, type DelegationActivityItem, type SubagentOutcome, type SubagentTiming } from "../../../lib/subagent-topology";
import { reviewChangeFromMessage } from "../../../lib/workspace-review";
import { ReviewChangeCard } from "../../../components/ReviewChangeCard";
import { thinkingRowStartsOpen } from "../../../lib/activity-group-folding";
import { activeThinkingItem } from "../../../lib/turn-process";
import { ThinkingRow } from "./ThinkingRow";
import { HostedSearchRow } from "./HostedSearchRow";
import { SubagentTopology } from "./SubagentDetail";
import { SubagentRowCard } from "./SubagentRowCard";
import { ToolRow } from "./ToolRow";
import { ScriptActivityRow } from "./ScriptActivityRow";
import { useRenderBlocks, type RenderBlock } from "./render-blocks";

function itemKey(item: AssistantActivityItem) {
  if (item.kind === "tool") return item.message.id;
  if (item.kind === "hostedSearch") return `hosted-search-${item.message.id}-${item.round.id}`;
  return `thinking-${item.message.id}`;
}

type ActivityItemsProps = {
  items: readonly AssistantActivityItem[];
  isActive: boolean;
  live: boolean;
  delegateItems: DelegationActivityItem[];
  /** `rows` subagent style: every delegation renders as its own card. */
  delegateCards: boolean;
  delegationStatuses: ReadonlyMap<string, SubagentOutcome>;
  delegationTimings: ReadonlyMap<string, SubagentTiming>;
  onUserInteraction: () => void;
  /** `resolveAutoCollapseThinking`: folded reasoning stays folded by default. */
  collapseThinking: boolean;
};

type ActivityItemBlockProps = Omit<ActivityItemsProps, "items" | "delegateItems" | "delegationStatuses" | "delegationTimings"> & {
  block: RenderBlock<AssistantActivityItem>;
  groupDelegates: boolean;
  activeThinking?: Extract<AssistantActivityItem, { kind: "thinking" }>;
  topologyItem?: AssistantActivityItem;
  delegateItems?: DelegationActivityItem[];
  delegationStatuses?: ReadonlyMap<string, SubagentOutcome>;
  delegationTimings?: ReadonlyMap<string, SubagentTiming>;
};

const ActivityItemBlock = memo(function ActivityItemBlock({
  block, isActive, groupDelegates, delegateCards, topologyItem, activeThinking,
  delegateItems, delegationStatuses, delegationTimings, onUserInteraction,
  collapseThinking,
}: ActivityItemBlockProps) {
  return <>{block.items.map((item) => {
    // The topology predicate narrows to all tools, but a false result can still
    // be an ordinary tool. Do not exclude tools from the remaining branches.
    const delegation = Boolean(isDelegationActivityItem(item));
    if (groupDelegates && delegation) {
      if (item !== topologyItem || !delegateItems) return null;
      return <SubagentTopology
        key="subagent-topology"
        items={delegateItems}
        delegationStatuses={delegationStatuses}
        delegationTimings={delegationTimings}
        onUserInteraction={onUserInteraction}
      />;
    }
    // A tool or hosted-search row always starts collapsed: only the user opens
    // a payload, never the row's position in the turn. A review-backed edit is
    // already a complete tool-level row (file header + diff body), so rendering
    // the generic tool row above it would repeat the file header.
    if (item.kind === "tool") {
      if (item.message.toolName === "codemode" && !item.message.parentToolCallId) {
        return <ScriptActivityRow key={item.message.id} message={item.message} calls={item.nested} onUserInteraction={onUserInteraction} />;
      }
      // Single-row style: each delegation is its own card, never an
      // expandable tool row; its transcript opens in the Work panel.
      if (delegateCards && delegation) {
        return <SubagentRowCard
          key={item.message.id}
          message={item.message}
          {...(item.delegate ? { delegate: item.delegate } : {})}
          delegationStatuses={delegationStatuses}
          delegationTimings={delegationTimings}
          onUserInteraction={onUserInteraction}
        />;
      }
      if (reviewChangeFromMessage(item.message)) {
        return <ReviewChangeCard
          key={item.message.id}
          message={item.message}
          asToolRow
        />;
      }
      return <ToolRow
        key={item.message.id}
        imagesInTurn
        message={item.message}
        onUserInteraction={onUserInteraction}
        {...(!delegation && item.delegate ? { delegate: item.delegate } : {})}
      />;
    }
    if (item.kind === "hostedSearch") return <HostedSearchRow
      key={`hosted-search-${item.message.id}-${item.round.id}`}
      messageId={item.message.id}
      round={item.round}
      streaming={isActive && item.message.status === "streaming"}
      onUserInteraction={onUserInteraction}
    />;
    // Reasoning folds once it stops streaming, unless the reader turned
    // `autoCollapseThinking` off; the row keeps its own explicit choice either
    // way.
    const streaming = isActive && item.message.status === "streaming";
    return <ThinkingRow
      key={`thinking-${item.message.id}`}
      message={item.message}
      active={item === activeThinking}
      autoOpen={thinkingRowStartsOpen({ streaming, collapseSettled: collapseThinking })}
      onUserInteraction={onUserInteraction}
    />;
  })}</>;
});

export const ActivityItems = memo(function ActivityItems({ items, ...context }: ActivityItemsProps) {
  const blocks = useRenderBlocks(items, itemKey);
  const topologyItem = context.delegateItems[0];
  const activeThinking = activeThinkingItem(items, context.isActive);
  return <>{blocks.map((block) => {
    const ownsTopology = topologyItem !== undefined && block.items.includes(topologyItem);
    // A single card reads its own delegation from the turn-wide maps, so only
    // blocks that hold one re-render when another delegate settles.
    const ownsCards = context.delegateCards && block.items.some(isDelegationActivityItem);
    const delegationState = ownsTopology || ownsCards;
    return <ActivityItemBlock
      key={block.key}
      block={block}
      isActive={context.isActive}
      live={context.live}
      activeThinking={activeThinking && block.items.at(-1) === activeThinking ? activeThinking : undefined}
      groupDelegates={topologyItem !== undefined}
      delegateCards={context.delegateCards}
      topologyItem={ownsTopology ? topologyItem : undefined}
      delegateItems={ownsTopology ? context.delegateItems : undefined}
      delegationStatuses={delegationState ? context.delegationStatuses : undefined}
      delegationTimings={delegationState ? context.delegationTimings : undefined}
      onUserInteraction={context.onUserInteraction}
      collapseThinking={context.collapseThinking}
    />;
  })}</>;
});
