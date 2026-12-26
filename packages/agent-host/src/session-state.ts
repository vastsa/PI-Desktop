import type {
  AskToolRequest,
  RacpInputRequest,
  RacpItemSummary,
  RacpPermissionMode,
  RacpPlanningState,
  RacpSessionStatus,
} from "@pi-desktop/shared";

import type { TurnRecord } from "./turn-state.js";

/** What the Agent Host keeps in memory for one session it has seen. */
export type SessionState = {
  id: string;
  revision: number;
  status: RacpSessionStatus;
  planningState: RacpPlanningState;
  permissionMode: RacpPermissionMode;
  activeTurnId?: string;
  turns: Map<string, TurnRecord>;
  activeItems: Map<string, RacpItemSummary>;
  pendingInputs: Map<string, { request: RacpInputRequest; original: AskToolRequest }>;
  /** True while at least one remote subscriber is attached. */
  remoteSubscribers: number;
};

export function createSessionState(id: string): SessionState {
  return {
    id,
    revision: 0,
    status: "idle",
    planningState: "inactive",
    permissionMode: "ask",
    turns: new Map(),
    activeItems: new Map(),
    pendingInputs: new Map(),
    remoteSubscribers: 0,
  };
}
