/**
 * Electron IPC handlers for Session Experts (`experts:*`) and the exclusive
 * Host Task Slot (`task:*`).
 */
import {
  ErrorCodes,
  IPC,
  type ExpertConfirmationResolution,
  type SessionExpertBinding,
  type SessionTaskSlot,
} from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { ExpertConfirmationBroker } from "../experts/expert-confirmation-broker";
import type { ExpertRegistry } from "../experts/expert-registry";
import type { IpcRegistrar } from "./types";

export type ExpertsIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  registry: ExpertRegistry;
  confirmations: ExpertConfirmationBroker;
};

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) {
    throw Object.assign(new Error(`${label} is invalid`), {
      errorCode: ErrorCodes.INVALID_ARGUMENT,
    });
  }
  return value.trim();
}

export function registerExpertsIpc({
  registrar,
  getHost,
  registry,
  confirmations,
}: ExpertsIpcDependencies): void {
  registrar.handle(IPC.invoke.expertsList, async (req?: { projectPath?: string | null }) => {
    const projectPath = typeof req?.projectPath === "string" ? req.projectPath : null;
    return { experts: registry.listLatestExperts(projectPath) };
  });

  registrar.handle(IPC.invoke.expertsResolve, async (req: { sessionId?: string; binding?: SessionExpertBinding }) => {
    let binding: SessionExpertBinding | null | undefined = req?.binding;
    if (!binding && typeof req?.sessionId === "string" && req.sessionId.trim()) {
      const host = getHost();
      if (!host) throw Object.assign(new Error("Host unavailable"), { errorCode: ErrorCodes.HOST_UNAVAILABLE });
      const res = await host.call<{ expert?: SessionExpertBinding | null }>("experts.binding.get", {
        sessionId: req.sessionId.trim(),
      });
      binding = res.expert;
    }
    if (!binding) return { resolution: null };
    const resolved = await registry.resolveSessionExpert(binding);
    return {
      resolution: resolved.ok ? resolved.resolved.resolution : resolved.status,
    };
  });

  registrar.handle(IPC.invoke.expertsConfirmResolve, async (req: ExpertConfirmationResolution) => {
    const confirmationId = requireNonEmptyString(req?.confirmationId, "confirmationId");
    const sessionId = requireNonEmptyString(req?.sessionId, "sessionId");
    const actionId = requireNonEmptyString(req?.actionId, "actionId");
    const note = typeof req?.note === "string" ? req.note : undefined;
    const confirmation = await confirmations.resolveConfirmation({
      confirmationId,
      sessionId,
      actionId,
      ...(note !== undefined ? { note } : {}),
    });
    return { confirmation };
  });

  registrar.handle(IPC.invoke.expertsPendingConfirmations, async (sessionId: unknown) => {
    const sid = requireNonEmptyString(sessionId, "sessionId");
    const list = await confirmations.listForSession(sid);
    return { confirmations: list };
  });

  registrar.handle(IPC.invoke.taskEnterPlan, async (req: { sessionId: string; filePath?: string }) => {
    const host = getHost();
    if (!host) throw Object.assign(new Error("Host unavailable"), { errorCode: ErrorCodes.HOST_UNAVAILABLE });
    const sessionId = requireNonEmptyString(req?.sessionId, "sessionId");
    return host.call<{ ok: true; task: SessionTaskSlot }>("task.enterPlan", {
      sessionId,
      ...(typeof req?.filePath === "string" && req.filePath.trim() ? { filePath: req.filePath.trim() } : {}),
    });
  });

  registrar.handle(IPC.invoke.taskExitPlan, async (req: { sessionId: string }) => {
    const host = getHost();
    if (!host) throw Object.assign(new Error("Host unavailable"), { errorCode: ErrorCodes.HOST_UNAVAILABLE });
    const sessionId = requireNonEmptyString(req?.sessionId, "sessionId");
    return host.call<{ ok: true; task: SessionTaskSlot }>("task.exitPlan", { sessionId });
  });

  registrar.handle(
    IPC.invoke.taskStartGoal,
    async (req: { sessionId: string; objective: string; acceptance?: string; maxTurns?: number }) => {
      const host = getHost();
      if (!host) throw Object.assign(new Error("Host unavailable"), { errorCode: ErrorCodes.HOST_UNAVAILABLE });
      const sessionId = requireNonEmptyString(req?.sessionId, "sessionId");
      const objective = typeof req?.objective === "string" && req.objective.trim() ? req.objective.trim() : "";
      if (!objective) {
        throw Object.assign(new Error("Goal objective is required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      return host.call<{ ok: true; task: SessionTaskSlot; goal: unknown }>("task.startGoal", {
        sessionId,
        objective,
        ...(typeof req?.acceptance === "string" ? { acceptance: req.acceptance } : {}),
        ...(typeof req?.maxTurns === "number" && Number.isSafeInteger(req.maxTurns) && req.maxTurns > 0
          ? { maxTurns: req.maxTurns }
          : {}),
      });
    },
  );
}
