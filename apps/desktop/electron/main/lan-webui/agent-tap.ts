import type { AgentEventEnvelope } from "@pi-desktop/shared";

type Observation = AgentEventEnvelope | { sessionId: string; approvalResolved: true };
type Listener = (event: Observation) => void;
const listeners = new Set<Listener>();

/** Fan out agent activity to the LAN WebUI, never throwing. */
export function publishLanAgentEvent(envelope: Observation): void {
  for (const listener of listeners) {
    try {
      listener(envelope);
    } catch {
      // A browser-side observer must never disturb the desktop event stream.
    }
  }
}

export function onLanAgentEvent(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
