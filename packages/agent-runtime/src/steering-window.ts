import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { DelegationUserPrompt } from "./delegation-brief.js";

const QUIET_MS = 2_000;

/** One runtime turn owns the deadline. No timer runs while a tool or provider is busy. */
export class SteeringWindow {
  readonly pending = new Map<AgentMessage, { id: string; toolNames: string[]; delegationPrompt?: DelegationUserPrompt }>();
  latest?: { messageId: string; since: number };
  private wake?: () => void;

  accept(messageId: string) {
    this.latest = { messageId, since: Date.now() };
  }

  reset() {
    this.latest = undefined;
    this.wake?.();
  }

  /**
   * Core drains synchronously on assistant-tail continue(), and polls only
   * once after preparation if its earlier poll returned nothing. Hand off the
   * entire FIFO here, after preparation, never from the admission path.
   * Keep the identity map until core emits each user message_end.
   */
  async handOff(agent: Agent) {
    while (this.latest) {
      const remaining = this.latest.since + QUIET_MS - Date.now();
      if (remaining <= 0) {
        for (const message of this.pending.keys()) agent.steer(message);
        return;
      }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, remaining);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = undefined;
      // A later acceptance extends the deadline; Stop clears it entirely.
    }
  }
}
