/** Main may time out while the sidecar is still restoring history. Track only
 * in-flight TaskReport requests; revocation must precede the first RPC await. */
const pending = new Map<string, Set<ReportAdmission>>();

export class ReportAdmission {
  private revoked = false;
  dispatched = false;

  static receive(method: string, params: {
    sessionId?: unknown; scope?: unknown; delegationIds?: unknown; suppressDelivery?: unknown;
    backgroundCompletion?: { toolName?: unknown };
  }) {
    const id = String(params.sessionId);
    if (method === "agent.disposeSession" || (method === "agent.abort" && params.scope === "all") ||
        (method === "agent.stopSubagents" && params.delegationIds === undefined && params.suppressDelivery === true)) {
      for (const admission of pending.get(id) ?? []) admission.revoked = true;
      pending.delete(id);
    }
    if (method !== "agent.prompt" || params.backgroundCompletion?.toolName !== "TaskReport") return;
    const admission = new ReportAdmission(id);
    const group = pending.get(id) ?? new Set<ReportAdmission>();
    group.add(admission);
    pending.set(id, group);
    return admission;
  }

  private constructor(private readonly sessionId: string) {}

  check() {
    if (this.revoked) throw Object.assign(new Error("Subagent delivery revoked"), { errorCode: "SUBAGENT_DELIVERY_REVOKED" });
  }

  dispatch() {
    this.check();
    this.dispatched = true;
  }

  release() {
    const group = pending.get(this.sessionId);
    if (group?.delete(this) && !group.size) pending.delete(this.sessionId);
  }
}
