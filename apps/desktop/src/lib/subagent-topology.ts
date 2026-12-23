import type { SubagentLiveSummary, UiMessage } from "@pi-desktop/shared";
import { liveSubagentOutcome } from "./subagent-live";
import { delegationIdForMessage } from "./subagent-panel";
import type { AssistantActivityItem } from "./assistant-turns";
import {
  delegationLifecycleKind,
  getToolAction,
  isDelegationStartTool,
  type DelegationLifecycleKind,
} from "./tool-display";
import { toolResultPayload } from "./tool-presentation";

export type DelegationActivityItem = Extract<
  AssistantActivityItem,
  { kind: "tool" }
>;

export type SubagentOutcome =
  | "running"
  | "unconfirmed"
  | "completed"
  | "timed_out"
  | "aborted"
  | "failed"
  | "stopped"
  | "denied";

export type SubagentTiming = {
  startedAt?: number;
  completedAt?: number;
};

export function isDelegationActivityItem(
  item: AssistantActivityItem,
): item is DelegationActivityItem {
  // Only the tool that STARTS a subagent is a delegation activity item (ADR
  // 0062): the lifecycle tools (TaskWait/TaskList/TaskStop, ADR 0089) drive an
  // existing delegation and must not inflate the topology's subagent counts.
  return (
    item.kind === "tool" &&
    isDelegationStartTool(item.message.toolName) &&
    getToolAction(item.message.toolName) === "delegate"
  );
}

const DELEGATION_STATUSES = new Set<SubagentOutcome>([
  "running",
  "completed",
  "timed_out",
  "aborted",
  "failed",
  "stopped",
  "denied",
]);

function asDelegationStatus(value: unknown): SubagentOutcome | null {
  return DELEGATION_STATUSES.has(value as SubagentOutcome)
    ? (value as SubagentOutcome)
    : null;
}

/** TaskStop listed this row, so a `running` snapshot still means stopped. */
function stoppedEntryStatus(value: unknown): SubagentOutcome {
  const status = asDelegationStatus(value);
  return !status || status === "running" ? "stopped" : status;
}

function ingestLifecycleStatuses(
  statuses: Map<string, SubagentOutcome>,
  entries: unknown,
  fromStopped: boolean,
): void {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    const record = asRecord(entry);
    const id = record?.delegationId;
    const status = fromStopped
      ? stoppedEntryStatus(record?.status)
      : asDelegationStatus(record?.status);
    // A stale running poll cannot undo a terminal result already on record.
    if (typeof id !== "string" || !id || !status) continue;
    if (status !== "running" || !statuses.has(id)) statuses.set(id, status);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function timestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function addTiming(
  timings: Map<string, SubagentTiming>,
  value: unknown,
): void {
  const record = asRecord(value);
  const delegationId = record?.delegationId;
  if (typeof delegationId !== "string" || !delegationId) return;
  const startedAt = timestamp(record?.startedAt);
  const completedAt = timestamp(record?.completedAt);
  if (startedAt === undefined && completedAt === undefined) return;
  const previous = timings.get(delegationId);
  timings.set(delegationId, {
    ...(previous?.startedAt !== undefined || startedAt !== undefined
      ? { startedAt: startedAt ?? previous?.startedAt }
      : {}),
    ...(previous?.completedAt !== undefined || completedAt !== undefined
      ? { completedAt: completedAt ?? previous?.completedAt }
      : {}),
  });
}

/**
 * Runtime timing for each delegation, including the initial `Task` start and
 * the later lifecycle snapshot that carries `completedAt`.
 *
 * A `Task` tool call ends as soon as the background delegate starts, so its
 * `toolDurationMs` is not the delegate's runtime. TaskList/TaskWait/TaskStop
 * repeat the registry timing and are the source of truth for settled nodes.
 */
export function collectDelegationTimings(
  items: readonly AssistantActivityItem[],
): ReadonlyMap<string, SubagentTiming> {
  const timings = new Map<string, SubagentTiming>();
  for (const item of items) {
    if (item.kind !== "tool") continue;
    const payload = asRecord(toolResultPayload(item.message));
    if (!payload) continue;
    if (isDelegationActivityItem(item)) addTiming(timings, payload);
    const delegations = [
      ...(Array.isArray(payload.delegations) ? payload.delegations : []),
      ...(Array.isArray(payload.stopped) ? payload.stopped : []),
    ];
    for (const delegation of delegations) {
      addTiming(timings, delegation);
    }
  }
  return timings;
}

/**
 * Wall-clock span of one topology card, keyed by that card's own Task ids so
 * a later fan-out in the same turn cannot stretch an earlier card's elapsed
 * time. `completedAt` is omitted while any of those delegates is still running.
 */
export function delegationTimingBounds(
  items: readonly DelegationActivityItem[],
  timings: ReadonlyMap<string, SubagentTiming>,
): { startedAt?: number; completedAt?: number } {
  let startedAt: number | undefined;
  let completedAt: number | undefined;
  let pending = false;
  for (const item of items) {
    const payload = asRecord(toolResultPayload(item.message));
    const id = payload?.delegationId;
    if (typeof id !== "string" || !id) continue;
    const timing = timings.get(id);
    const start = timing?.startedAt ?? timestamp(payload?.startedAt);
    const end = timing?.completedAt ?? timestamp(payload?.completedAt);
    if (start !== undefined) {
      startedAt = startedAt === undefined ? start : Math.min(startedAt, start);
    }
    if (end === undefined) pending = true;
    else {
      completedAt = completedAt === undefined ? end : Math.max(completedAt, end);
    }
  }
  return {
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(!pending && completedAt !== undefined ? { completedAt } : {}),
  };
}

/**
 * Latest status per delegation id, from Task snapshots and lifecycle results.
 *
 * `Task` returns the moment the delegate starts (ADR 0089), so its own result
 * initially says `running`. The runtime later refreshes that Task row with
 * its terminal status, independently of parent lifecycle polling.
 * TaskWait/TaskList report `details.delegations[]`; TaskStop reports
 * `details.stopped[]`. Those rows — which are deliberately not topology nodes —
 * are what tells a delegation card how its subagent actually finished.
 *
 * Live summaries fill in unfinished snapshots across parent turns. A lost
 * runtime is not evidence of a failure or an abort. Keep the historical
 * abort fallback only when neither a live nor a terminal record exists.
 */
export function collectDelegationStatuses(
  items: readonly AssistantActivityItem[],
  options?: { turnLive?: boolean; liveSubagents?: ReadonlyMap<string, SubagentLiveSummary> },
): ReadonlyMap<string, SubagentOutcome> {
  const statuses = new Map<string, SubagentOutcome>();
  for (const item of items) {
    if (item.kind !== "tool") continue;
    // Read the row before the guard narrows `item` away: every tool item is a
    // potential delegation node, so excluding them leaves TS with `never`.
    const { message } = item;
    if (isDelegationActivityItem(item)) continue;
    if (!delegationLifecycleKind(message.toolName)) continue;
    const payload = asRecord(toolResultPayload(message));
    if (!payload) continue;
    ingestLifecycleStatuses(statuses, payload.delegations, false);
    ingestLifecycleStatuses(statuses, payload.stopped, true);
  }
  // A partial history window may contain only a roster, not the original Task.
  for (const [id, status] of statuses) {
    if (status !== "running") continue;
    const live = options?.liveSubagents?.get(id);
    if (live) statuses.set(id, liveSubagentOutcome(live));
  }
  // The runtime refreshes Task itself as soon as its delegate settles. This
  // terminal snapshot outranks an older TaskList/TaskWait running snapshot,
  // even though those lifecycle rows appear later in transcript order.
  for (const item of items) {
    if (!isDelegationActivityItem(item)) continue;
    const payload = asRecord(toolResultPayload(item.message));
    const status = asDelegationStatus(payload?.status);
    const id = payload?.delegationId;
    if (typeof id !== "string" || !id) continue;
    if (status && status !== "running") {
      statuses.set(id, status);
      continue;
    }
    const current = statuses.get(id);
    if (current && current !== "running") continue;
    const live = options?.liveSubagents?.get(id);
    if (live) statuses.set(id, liveSubagentOutcome(live));
    else if (options?.turnLive === false) statuses.set(id, "aborted");
  }
  return statuses;
}

/**
 * A settled subagent's failure as the runtime reported it.
 *
 * `Task` initially returns when a delegate starts (ADR 0089); its refreshed
 * terminal snapshot can carry a failure even before the parent polls.
 * `TaskWait`/`TaskList` report `details.delegations[]` and
 * `TaskStop` reports `details.stopped[]`, and those entries do carry
 * `error: { code, message }` from `SubagentRunResult.error`.
 */
export type DelegationFailure = {
  code: string;
  message: string;
};

export type DelegationResult = Partial<DelegationFailure> & Pick<SubagentLiveSummary, "report" | "reportKind">;

function collectResult(results: Map<string, DelegationResult>, id: unknown, entry: unknown): void {
  const record = asRecord(entry);
  if (typeof id !== "string" || !id || !record) return;
  const error = asRecord(record.error);
  const rawCode = error?.code ?? record.errorCode;
  const rawMessage = error?.message ?? record.error;
  const code = typeof rawCode === "string" ? rawCode.trim() : "";
  const message = typeof rawMessage === "string" ? rawMessage.trim() : "";
  const report = typeof record.report === "string" ? record.report.trim() : "";
  const kind = record.reportKind;
  if (!code && !message && !report) return;
  results.set(id, {
    ...results.get(id),
    ...(message || (code && results.get(id)?.code !== code) ? { code, message } : {}),
    ...(report ? { report } : {}),
    ...(kind === "final" || kind === "partial" || kind === "diagnostic" ? { reportKind: kind } : {}),
  });
}

/**
 * Reports and failure details share the same run-scoped resolution. A refreshed
 * Task takes precedence but need not repeat the body stored by TaskReport.
 */
export function collectDelegationResults(
  items: readonly AssistantActivityItem[],
): ReadonlyMap<string, DelegationResult> {
  const results = new Map<string, DelegationResult>();
  for (const item of items) {
    if (item.kind !== "tool") continue;
    if (!delegationLifecycleKind(item.message.toolName)) continue;
    const payload = asRecord(toolResultPayload(item.message));
    if (!payload) continue;
    for (const entries of [payload.delegations, payload.stopped]) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        collectResult(results, asRecord(entry)?.delegationId, entry);
      }
    }
  }
  for (const item of items) {
    if (!isDelegationActivityItem(item)) continue;
    collectResult(results, delegationIdForMessage(item.message), toolResultPayload(item.message));
  }
  return results;
}

export function collectDelegationFailures(
  items: readonly AssistantActivityItem[],
): ReadonlyMap<string, DelegationFailure> {
  const failures = new Map<string, DelegationFailure>();
  for (const [id, { code, message }] of collectDelegationResults(items)) {
    if (code || message) failures.set(id, { code: code ?? "", message: message ?? "" });
  }
  return failures;
}

/** One subagent named on a lifecycle row's roster (ADR 0089). */
export type DelegationRosterEntry = {
  delegationId: string;
  agentName: string;
  status: SubagentOutcome;
  durationMs?: number;
};

/**
 * The subagents a lifecycle row reports on, in the order the runtime listed
 * them.
 *
 * `TaskWait`/`TaskList` report `details.delegations[]` and `TaskStop` reports
 * `details.stopped[]`; both carry the agent name and status, which is what a
 * reader needs. Without this the row could only show its `delegationIds`
 * argument, which is a list of bare UUIDs (D268).
 */
export function delegationRoster(
  message: UiMessage,
): DelegationRosterEntry[] {
  if (!delegationLifecycleKind(message.toolName)) return [];
  const payload = asRecord(toolResultPayload(message));
  if (!payload) return [];
  const roster: DelegationRosterEntry[] = [];
  const pushEntries = (entries: unknown, fromStopped: boolean) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const record = asRecord(entry);
      const delegationId = record?.delegationId;
      if (typeof delegationId !== "string" || !delegationId) continue;
      const agent = record?.agent ?? record?.agentName;
      const startedAt = timestamp(record?.startedAt);
      const completedAt = timestamp(record?.completedAt);
      const recordedDuration = timestamp(record?.durationMs);
      const durationMs =
        startedAt !== undefined && completedAt !== undefined
          ? Math.max(0, completedAt - startedAt)
          : recordedDuration;
      roster.push({
        delegationId,
        agentName: typeof agent === "string" ? agent : "",
        status: fromStopped
          ? stoppedEntryStatus(record?.status)
          : (asDelegationStatus(record?.status) ?? "running"),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
    }
  };
  pushEntries(payload.delegations, false);
  pushEntries(payload.stopped, true);
  return roster;
}

/**
 * What a lifecycle row should say in one line: the subagents it reports on, by
 * name, deduplicated so a repeated agent is counted rather than listed twice.
 */
export function delegationRosterSummary(
  roster: readonly DelegationRosterEntry[],
): string {
  if (roster.length === 0) return "";
  const counts = new Map<string, number>();
  for (const entry of roster) {
    if (!entry.agentName) continue;
    counts.set(entry.agentName, (counts.get(entry.agentName) ?? 0) + 1);
  }
  if (counts.size === 0) return "";
  return [...counts.entries()]
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(", ");
}

/** Roster status rolled up for the row's own badge. */
export function delegationRosterOutcome(
  roster: readonly DelegationRosterEntry[],
): SubagentOutcome | null {
  if (roster.length === 0) return null;
  if (roster.some((entry) => entry.status === "running")) return "running";
  const failed = roster.find(
    (entry) => entry.status === "failed" || entry.status === "denied",
  );
  if (failed) return failed.status;
  const warned = roster.find((entry) => entry.status !== "completed");
  return warned ? warned.status : "completed";
}

export function lifecycleKindOf(
  message: UiMessage,
): DelegationLifecycleKind | null {
  return delegationLifecycleKind(message.toolName);
}

/** New job controls share names with historical delegation-only rows. */
export function backgroundJobRowOf(message: UiMessage) {
  const kind = lifecycleKindOf(message);
  if (!kind) return null;
  const details = asRecord(toolResultPayload(message));
  if (kind === "list") {
    const jobs = asRecord(details?.backgroundJobs);
    if (jobs?.supported === true && Array.isArray(jobs.tasks)) {
      return { kind, count: jobs.tasks.length };
    }
    // While listing, the caller has not learned which jobs are present.
    return message.toolStatus === "running" ? { kind } : null;
  }
  const snapshot = asRecord(details?.job);
  const ref = asRecord(asRecord(message.toolArgs)?.job) ?? asRecord(snapshot?.job) ?? snapshot;
  if (ref?.kind !== "bash") return null;
  const state = snapshot?.state;
  return {
    kind, command: typeof snapshot?.command === "string"
      ? snapshot.command + (snapshot.commandTruncated === true ? "…" : "") : "Bash",
    state: state === "running" && snapshot?.stopRequested ? "stopping" as const :
      state === "running" || state === "exited" || state === "failed" || state === "stopped" ? state : undefined,
  };
}

export function subagentOutcome(
  message: UiMessage,
  statuses?: ReadonlyMap<string, SubagentOutcome>,
): SubagentOutcome {
  const payload = asRecord(toolResultPayload(message));
  if (payload) {
    const delegationId = payload.delegationId;
    if (typeof delegationId === "string") {
      const settled = statuses?.get(delegationId);
      if (settled) return settled;
    }
    const status = asDelegationStatus(payload.status);
    if (status) return status;
  }
  if (message.toolStatus === "running") return "running";
  if (message.toolStatus === "error") return "failed";
  if (message.toolStatus === "denied") return "denied";
  return "completed";
}
/**
 * Whether a running delegation is still being created rather than already
 * executing.
 *
 * The parent `Task` call returns its structured handle (`delegationId`,
 * `startedAt`) only at its own `tool_end` (ADR 0089). Until that result
 * arrives the row is `toolStatus: "running"` with no delegation payload: the
 * delegate runtime is still spawning and the UI cannot resolve a stable
 * delegation id. Phrasing this stretch as a distinct "creating" state — with
 * its own label and a live elapsed ticking from the call's own timestamp —
 * keeps the transcript from reading as frozen while the create happens.
 */
export function delegationIsCreating(message: UiMessage): boolean {
  if (message.toolStatus !== "running") return false;
  const payload = asRecord(toolResultPayload(message));
  if (payload && typeof payload.delegationId === "string") return false;
  return true;
}

export function summarizeSubagentActivity(
  items: readonly DelegationActivityItem[],
  statuses?: ReadonlyMap<string, SubagentOutcome>,
) {
  const outcomes = items.map((item) => subagentOutcome(item.message, statuses));
  return {
    total: outcomes.length,
    finished: outcomes.filter((outcome) => outcome !== "running" && outcome !== "unconfirmed").length,
    running: outcomes.filter((outcome) => outcome === "running").length,
    issues: outcomes.filter(
      (outcome) => outcome === "failed" || outcome === "denied",
    ).length,
    warnings: outcomes.filter(
      (outcome) =>
        outcome === "timed_out" ||
        outcome === "aborted" ||
        outcome === "stopped",
    ).length,
  };
}
