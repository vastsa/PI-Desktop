import { useEffect, useState } from "react";
import type { UiMessage } from "@pi-desktop/shared";
import {
  delegationIsCreating,
  subagentOutcome,
  type SubagentOutcome,
  type SubagentTiming,
} from "../../../lib/subagent-topology";
import { recordedDelegationId } from "../../../lib/subagent-panel";
import { formatToolDuration } from "../../../lib/tool-display";

export type DelegationNode = {
  outcome: SubagentOutcome | null;
  /** Running, but the Task call has not returned its delegate handle yet. */
  creating: boolean;
  /** The runtime's id, once the Task call returned its handle. */
  delegationId: string | undefined;
  /** Work panel record id: the delegation id, else the call's own identity. */
  panelId: string;
  /** Elapsed run time; empty until one is known. */
  duration: string;
};

type DelegationRowProps = {
  message: UiMessage;
  delegationStatuses?: ReadonlyMap<string, SubagentOutcome>;
  delegationTimings?: ReadonlyMap<string, SubagentTiming>;
};

/**
 * A delegation row depends on the status and timing of its own delegation,
 * not on the identity of the turn-wide maps that carry them.
 */
export function sameDelegationState(previous: DelegationRowProps, next: DelegationRowProps): boolean {
  const previousId = recordedDelegationId(previous.message);
  const nextId = recordedDelegationId(next.message);
  if (previousId !== nextId) return false;
  if (!previousId || !nextId) return true;
  const previousTiming = previous.delegationTimings?.get(previousId);
  const nextTiming = next.delegationTimings?.get(nextId);
  return (
    previous.delegationStatuses?.get(previousId) === next.delegationStatuses?.get(nextId) &&
    previousTiming?.startedAt === nextTiming?.startedAt &&
    previousTiming?.completedAt === nextTiming?.completedAt
  );
}

/**
 * Live state of one delegation-start row, shared by topology nodes and
 * single delegate cards. Elapsed time ticks only while the delegate runs;
 * a disabled node (an ordinary tool row) never starts a timer.
 */
export function useDelegationNode(
  message: UiMessage,
  statuses?: ReadonlyMap<string, SubagentOutcome>,
  timings?: ReadonlyMap<string, SubagentTiming>,
  enabled = true,
): DelegationNode {
  const outcome = enabled ? subagentOutcome(message, statuses) : null;
  // A bare `running` Task row (no delegation result yet) is still being
  // created: the delegate runtime is spawning and no structured snapshot
  // exists. Show it as starting rather than a generic running state.
  const creating = outcome === "running" && delegationIsCreating(message);
  const delegationId = enabled ? recordedDelegationId(message) : undefined;
  const timing = delegationId === undefined ? undefined : timings?.get(delegationId);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (outcome !== "running") return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [outcome]);
  // While a delegation is still being created it has no `startedAt` in the
  // result, so the elapsed clock ticks from the call's own timestamp instead
  // of waiting for the Task handle — the node never reads as stalled.
  const startedAt = timing?.startedAt !== undefined
    ? timing.startedAt
    : creating && message.createdAt
      ? Date.parse(message.createdAt) || undefined
      : undefined;
  const durationMs = startedAt !== undefined
    ? Math.max(0, (timing?.completedAt ?? (outcome === "running" ? now : startedAt)) - startedAt)
    : message.toolDurationMs;
  return {
    outcome,
    creating,
    delegationId,
    panelId: delegationId || message.toolCallId || message.id,
    duration: enabled && typeof durationMs === "number" && durationMs > 0
      ? formatToolDuration(durationMs / 1000)
      : "",
  };
}
