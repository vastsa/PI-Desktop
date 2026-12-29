import {
  IPC,
  type ExpertCatalogEntry,
  type ExpertConfirmationRequest,
  type ExpertConfirmationResolution,
  type ExpertResolutionStatus,
  type SessionExpertBinding,
  type SessionTaskSlot,
} from "@pi-desktop/shared";
import { invoke } from "../../lib/api";

export const expertsApi = {
  listLatest: (projectPath?: string | null) =>
    invoke<{ experts: ExpertCatalogEntry[] }>(IPC.invoke.expertsList, {
      projectPath: projectPath ?? null,
    }).then((res) => res.experts ?? []),

  resolve: (input: { sessionId?: string; binding?: SessionExpertBinding }) =>
    invoke<{ resolution: ExpertResolutionStatus | null }>(IPC.invoke.expertsResolve, input).then(
      (res) => res.resolution ?? null,
    ),

  resolveConfirmation: (req: ExpertConfirmationResolution) =>
    invoke<{ confirmation: ExpertConfirmationRequest }>(IPC.invoke.expertsConfirmResolve, req).then(
      (res) => res.confirmation,
    ),

  listConfirmations: (sessionId: string) =>
    invoke<{ confirmations: ExpertConfirmationRequest[] }>(
      IPC.invoke.expertsPendingConfirmations,
      sessionId,
    ).then((res) => res.confirmations ?? []),

  enterPlan: (sessionId: string, filePath?: string) =>
    invoke<{ ok: true; task: SessionTaskSlot }>(IPC.invoke.taskEnterPlan, {
      sessionId,
      ...(filePath ? { filePath } : {}),
    }),

  exitPlan: (sessionId: string) =>
    invoke<{ ok: true; task: SessionTaskSlot }>(IPC.invoke.taskExitPlan, { sessionId }),

  startGoal: (req: {
    sessionId: string;
    objective: string;
    acceptance?: string;
    maxTurns?: number;
  }) => invoke<{ ok: true; task: SessionTaskSlot; goal: unknown }>(IPC.invoke.taskStartGoal, req),
};
