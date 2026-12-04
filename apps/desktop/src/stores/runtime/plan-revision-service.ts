import { pendingRevisionPlan } from "../../lib/plan-mode-state";
import { sessionAllows } from "../../lib/remote-session-safety";
import type { AppState } from "../app-state";
import type { StoreAccess } from "../slices/types";

export function createPlanRevisionService({ get, set }: StoreAccess): Pick<AppState, "sendPlanRevision"> {
  return {
    sendPlanRevision: async (proposal, content, draft) => {
      const { id, sessionId, turnId, toolCallId, version } = proposal;
      const session = get().sessions.find((row) => row.id === sessionId);
      const current = pendingRevisionPlan(session, get().planCheckpoints[sessionId], get().pendingPlans[sessionId]);
      if (current?.id !== id || !content.trim()) return false;
      if (draft?.fileReferences.length && !sessionAllows(session, "canAttach")) return false;
      if (get().runningSessions[sessionId] || get().revisingSessions.has(sessionId)) return false;
      set({ revisingSessions: new Set(get().revisingSessions).add(sessionId) });
      try {
        const result = await get().resolvePlan({ proposalId: id, sessionId, turnId, toolCallId, version, action: "reject" });
        // A concurrent approval can win the shared resolution request.
        if (result.proposal.status !== "rejected" || result.state !== "planning") return false;
        if (get().runningSessions[sessionId] || get().planCheckpoints[sessionId]?.id !== id ||
            get().sessions.find((row) => row.id === sessionId)?.mode !== "plan") return false;
        return await get().sendPrompt(content, draft, sessionId, undefined, id);
      } catch (error) {
        get().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
        return false;
      } finally {
        const remaining = new Set(get().revisingSessions);
        remaining.delete(sessionId);
        set({ revisingSessions: remaining });
      }
    },
  };
}
