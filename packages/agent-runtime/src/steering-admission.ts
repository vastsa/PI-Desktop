import { randomUUID } from "node:crypto";
import type { RuntimeHost } from "./host-client.js";

const reason = "Skipped because new user input is waiting.";

export class SteeringAdmission {
  private readonly pending = new Map<string, string>();
  private readonly skipped = new Set<string>();

  register(toolCallId: string) {
    const admissionId = randomUUID();
    this.pending.set(admissionId, toolCallId);
    return admissionId;
  }

  settle(admissionId?: string) {
    if (admissionId) this.pending.delete(admissionId);
  }

  invalidate(host: RuntimeHost, sessionId: string) {
    for (const [admissionId, toolCallId] of this.pending) {
      this.pending.delete(admissionId);
      void host.call("tools.skipPending", { sessionId, toolCallId, admissionId }).catch(() => {
        console.warn("[agent-runtime] Could not invalidate pending call; awaiting Host settlement");
      });
    }
  }

  block(toolCallId: string) {
    this.skipped.add(toolCallId);
    return { block: true, reason };
  }

  skip(toolCallId: string) {
    this.skipped.add(toolCallId);
    return { content: [{ type: "text" as const, text: reason }], details: { steeringSkipped: true }, isError: true };
  }

  finish(toolCallId: string) {
    return this.skipped.delete(toolCallId);
  }

  reset() {
    this.pending.clear();
    this.skipped.clear();
  }
}
