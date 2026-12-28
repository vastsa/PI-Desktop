import type { SubagentDeliveryItem, SubagentLiveSummary, UiMessage } from "@pi-desktop/shared";
import type { DeliveryClient, LiveList, ReportBatch } from "./subagent-handoff.js";

type Run = { owner: DeliveryClient; summary: SubagentLiveSummary; delivery?: SubagentDeliveryItem };
type Issue = NonNullable<SubagentLiveSummary["issue"]>;
type Snapshot = { sessionId: string; subagents: SubagentLiveSummary[] };
const key = (sessionId: string, id: string) => JSON.stringify([sessionId, id]);
const terminals = new Set(["completed", "failed", "timed_out", "stopped", "aborted"]);

async function readTask(host: DeliveryClient, row: SubagentLiveSummary) {
  const { session } = await host.call<{ session?: { messages?: UiMessage[] } }>("session.get", {
    id: row.sessionId, messageAround: row.parentToolCallId, messageLimit: 3,
  });
  const task = session?.messages?.find(m => m.role === "tool" && m.toolName === "Task" &&
    !m.parentToolCallId && m.id === row.parentToolCallId && m.toolCallId === row.parentToolCallId &&
    (!row.taskTurnId || !m.turnId || row.taskTurnId === m.turnId));
  const detail = (task?.toolResult as { details?: Record<string, unknown> } | undefined)?.details;
  return task && detail?.delegationId === row.delegationId ? { task, detail } : undefined;
}

function interrupted(row: SubagentLiveSummary, completedAt: number): SubagentDeliveryItem {
  return {
    delegationId: row.delegationId, agentName: row.agentName, status: "failed",
    parentToolCallId: row.parentToolCallId, originTurnId: row.taskTurnId,
    turns: row.turns, toolCalls: row.toolCalls, modelId: row.modelId, durationMs: Math.max(0, completedAt - row.startedAt),
    report: "No usable report was recovered.", reportKind: "diagnostic",
    error: { code: "SUBAGENT_RUNTIME_INTERRUPTED", message: "The subagent runtime exited before completion." },
  };
}

/** Only an authenticated scheduler notification creates a run. Neither status
 * snapshots (also used by permissions), nor a persisted row grant authority. */
export function createSubagentRecovery(deps: {
  getHost: () => DeliveryClient | null;
  getSidecar: () => DeliveryClient | null;
  onChanged?: (sessionId: string, rows: SubagentLiveSummary[]) => void;
  acquireSessionOperation?: (sessionId: string) => Promise<() => void>;
  onRecoveredTask?: (sessionId: string, message: UiMessage) => void;
  log: (message: string, error: unknown) => void;
}) {
  const runs = new Map<string, Run>();
  const views = new Map<string, SubagentLiveSummary>();
  const snapshots = new Map<string, Snapshot>();
  function merge(sessionId: string, rows: SubagentLiveSummary[]) {
    const merged = new Map(rows.map(row => [row.delegationId, row]));
    for (const row of views.values()) {
      if (row.sessionId === sessionId) merged.set(row.delegationId, row);
    }
    return [...merged.values()].sort((a, b) => b.startedAt - a.startedAt);
  }
  function changed(sessionId: string) {
    deps.onChanged?.(sessionId, merge(sessionId, snapshots.get(sessionId)?.subagents ?? []));
  }
  function status(owner: DeliveryClient, payload: unknown) {
    const value = payload as Snapshot;
    if (owner !== deps.getSidecar() || !value?.sessionId || !Array.isArray(value.subagents)) return;
    snapshots.set(value.sessionId, value);
    for (const row of value.subagents) {
      const run = runs.get(key(value.sessionId, row.delegationId));
      if (run?.owner === owner && !run.delivery && row.sessionId === value.sessionId) run.summary = row;
    }
    changed(value.sessionId);
  }
  function lifecycle(owner: DeliveryClient, payload: unknown) {
    if (owner !== deps.getSidecar()) return;
    const event = payload as { sessionId: string; phase: string; summary: SubagentLiveSummary; delivery?: SubagentDeliveryItem };
    const row = event?.summary;
    if (!row || !event.sessionId || row.sessionId !== event.sessionId || !row.delegationId || !row.agentName) return;
    const id = key(row.sessionId, row.delegationId);
    const run = runs.get(id);
    if (event.phase === "started" && row.status === "running" && !run && !views.has(id)) {
      runs.set(id, { owner, summary: row });
    } else if (event.phase === "settled" && run?.owner === owner && !run.delivery && terminals.has(row.status)) {
      const delivery = event.delivery;
      if (!delivery) { runs.delete(id); return; } // TaskStop or suppression
      if (delivery.delegationId !== row.delegationId || delivery.status !== row.status ||
          delivery.agentName !== row.agentName || typeof delivery.report !== "string" || !delivery.report.trim()) return;
      run.summary = row;
      run.delivery = delivery;
    }
  }
  function show(batch: ReportBatch, issue?: Issue) {
    let dirty = false;
    for (const item of batch.deliveries) {
      const id = key(batch.sessionId, item.delegationId);
      const run = runs.get(id);
      if (!issue) {
        runs.delete(id);
        dirty = views.delete(id) || dirty;
        continue;
      }
      const row = run?.summary ?? views.get(id);
      views.set(id, {
        ...row, sessionId: batch.sessionId, agentName: item.agentName, delegationId: item.delegationId,
        status: item.status, turns: item.turns, toolCalls: item.toolCalls, startedAt: row?.startedAt ?? Date.now() - item.durationMs,
        report: item.report, reportKind: item.reportKind, error: item.error?.message, errorCode: item.error?.code,
        parentToolCallId: item.parentToolCallId ?? row?.parentToolCallId, issue,
        deliveryErrorCode: batch.rejected,
      });
      if (batch.rejected || batch.cancelled) runs.delete(id);
      dirty = true;
    }
    if (dirty) changed(batch.sessionId);
  }
  async function list(sessionId: string, sidecar: DeliveryClient | null): Promise<LiveList> {
    let result: LiveList | null = null;
    try {
      if (sidecar) result = await sidecar.call<LiveList>("agent.listSubagents", { sessionId });
    } catch (error) {
      if (![...views.values()].some(row => row.sessionId === sessionId)) throw error;
      deps.log("Subagent list unavailable; showing retained delivery notices", sessionId);
      return { pendingDeliveryCount: 0, hasActiveOrPending: true,
        subagents: merge(sessionId, snapshots.get(sessionId)?.subagents ?? []) };
    }
    const current = sidecar === deps.getSidecar() ? result : null;
    return { pendingDeliveryCount: 0, ...current, subagents: merge(sessionId, current?.subagents ?? []) };
  }
  function cancel(sessionId: string, ids?: string[]) {
    const selected = (row: SubagentLiveSummary) => row.sessionId === sessionId && (!ids || ids.includes(row.delegationId));
    for (const [id, run] of runs) if (selected(run.summary)) runs.delete(id);
    for (const [id, row] of views) if (selected(row)) views.delete(id);
    if (!ids) snapshots.delete(sessionId);
    changed(sessionId);
  }
  async function exited(owner: DeliveryClient, confirmed: boolean, claimed: Set<string>,
    recover: (sessionId: string, item: SubagentDeliveryItem) => void) {
    snapshots.clear();
    for (const [id, run] of [...runs]) {
      if (runs.get(id) !== run || run.owner !== owner || claimed.has(id)) continue;
      const row = { ...run.summary };
      const { sessionId, delegationId, parentToolCallId } = row;
      const host = deps.getHost();
      const valid = () => runs.get(id) === run && host === deps.getHost();
      const warn = (issue: Issue, useCache = true) => {
        if (useCache && run.delivery) Object.assign(row, { report: run.delivery.report, reportKind: run.delivery.reportKind });
        if (runs.get(id) !== run) return;
        views.set(id, { ...row, issue });
        runs.delete(id);
        changed(sessionId);
      };
      // Transcript rows can establish what to show, never grant authority.
      const stored = (detail?: Record<string, unknown>) => {
        if (!detail || !terminals.has(String(detail.status))) return warn("outcome_unconfirmed");
        row.status = detail.status as SubagentLiveSummary["status"];
        const error = detail.error as { code?: unknown; message?: unknown } | undefined;
        row.errorCode = typeof error?.code === "string" ? error.code : undefined;
        row.error = typeof error?.message === "string" ? error.message : undefined;
        row.report = typeof detail.report === "string" && detail.report.trim() ? detail.report : undefined;
        row.reportKind = detail.reportKind === "final" || detail.reportKind === "partial" || detail.reportKind === "diagnostic"
          ? detail.reportKind : undefined;
        warn(row.report ? "delivery_unconfirmed" : "report_missing", false);
      };
      let release: (() => void) | undefined;
      try {
        if (!host || !parentToolCallId) { warn(run.delivery ? "delivery_unconfirmed" : "outcome_unconfirmed"); continue; }
        release = await deps.acquireSessionOperation?.(sessionId);
        if (!valid()) { warn("outcome_unconfirmed"); continue; }
        const prior = await readTask(host, row);
        if (!valid() || !prior) { warn(run.delivery ? "delivery_unconfirmed" : "outcome_unconfirmed"); continue; }
        const { task, detail } = prior;
        if (detail.status !== "running") {
          if (run.delivery && detail.status === run.delivery.status && (!detail.report || detail.report === run.delivery.report) &&
              (!detail.error || (detail.error as { code?: string }).code === run.delivery.error?.code)) {
            recover(sessionId, run.delivery);
          } else stored(detail);
          continue;
        }
        if (!run.delivery && row.status !== "running") { warn("report_missing"); continue; }
        if (!run.delivery && (!confirmed || row.stopRequested)) { warn("outcome_unconfirmed"); continue; }
        const completedAt = row.completedAt ?? Date.now();
        const item = run.delivery ?? interrupted(row, completedAt);
        const result = {
          content: [{ type: "text", text: `Delegation ${delegationId}: ${item.status}.` }],
          details: { ...detail, status: item.status, error: item.error, completedAt, reportKind: item.reportKind,
            report: item.report, turns: item.turns, toolCalls: item.toolCalls, modelId: item.modelId ?? detail.modelId },
        };
        const message = { ...task, toolResult: result, content: JSON.stringify(result) };
        await host.call("session.appendMessage", { sessionId, turnId: task.turnId, message });
        if (!valid()) { warn("outcome_unconfirmed"); continue; }
        // Host ACKs duplicate IDs even when a different terminal snapshot won.
        const saved = await readTask(host, row);
        if (!valid()) { warn("outcome_unconfirmed"); continue; }
        if (saved?.detail.status !== item.status || saved.detail.report !== item.report ||
            (saved.detail.error as { code?: string } | undefined)?.code !== item.error?.code) {
          stored(saved?.detail);
          continue;
        }
        deps.onRecoveredTask?.(sessionId, saved.task);
        recover(sessionId, item);
      } catch (error) {
        deps.log("Could not verify interrupted delegation", error);
        warn(run.delivery ? "delivery_unconfirmed" : "outcome_unconfirmed");
      } finally {
        release?.();
      }
    }
  }
  function recovering(sessionId: string) {
    return [...runs.values()].some(run => run.summary.sessionId === sessionId && run.owner !== deps.getSidecar());
  }
  return { status, lifecycle, show, list, cancel, exited, recovering, key, hasOutstandingWork: () => runs.size > 0, dispose() { runs.clear(); views.clear(); snapshots.clear(); } };
}
