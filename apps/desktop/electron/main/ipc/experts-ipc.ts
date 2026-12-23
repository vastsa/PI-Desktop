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

  registrar.handle(
    IPC.invoke.expertsResolve,
    async (req: { sessionId?: string; binding?: SessionExpertBinding; projectPath?: string | null }) => {
      let binding: SessionExpertBinding | null | undefined = req?.binding;
      let projectPath: string | null | undefined =
        typeof req?.projectPath === "string"
          ? req.projectPath
          : req?.projectPath === null
            ? null
            : undefined;
      if (typeof req?.sessionId === "string" && req.sessionId.trim() && (!binding || projectPath === undefined)) {
        const host = getHost();
        if (!host) throw Object.assign(new Error("Host unavailable"), { errorCode: ErrorCodes.HOST_UNAVAILABLE });
        const sid = req.sessionId.trim();
        if (projectPath === undefined) {
          const detail = await host
            .call<{ session?: { projectPath?: string | null; expert?: SessionExpertBinding | null } | null }>(
              "session.get",
              { id: sid, messageLimit: 1, contentLimit: 1 },
            )
            .catch(() => null);
          if (detail?.session) {
            projectPath = detail.session.projectPath ?? null;
            if (!binding) binding = detail.session.expert;
          }
        }
        if (!binding) {
          const res = await host.call<{ expert?: SessionExpertBinding | null }>("experts.binding.get", {
            sessionId: sid,
          });
          binding = res.expert;
        }
      }
      if (!binding) return { resolution: null };
      const resolved = await registry.resolveSessionExpert(binding, projectPath);
      return {
        resolution: resolved.ok ? resolved.resolved.resolution : resolved.status,
      };
    },
  );

  registrar.handleWithEvent(IPC.invoke.expertsConfirmResolve, async (event, req: ExpertConfirmationResolution) => {
    registrar.assertMainWindowSender(event);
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

  registrar.handleWithEvent(IPC.invoke.taskEnterPlan, async (event, req: { sessionId: string; filePath?: string }) => {
    registrar.assertMainWindowSender(event);
    const host = getHost();
    if (!host) throw Object.assign(new Error("Host unavailable"), { errorCode: ErrorCodes.HOST_UNAVAILABLE });
    const sessionId = requireNonEmptyString(req?.sessionId, "sessionId");
    return host.call<{ ok: true; task: SessionTaskSlot }>("task.enterPlan", {
      sessionId,
      ...(typeof req?.filePath === "string" && req.filePath.trim() ? { filePath: req.filePath.trim() } : {}),
    });
  });

  registrar.handleWithEvent(IPC.invoke.taskExitPlan, async (event, req: { sessionId: string }) => {
    registrar.assertMainWindowSender(event);
    const host = getHost();
    if (!host) throw Object.assign(new Error("Host unavailable"), { errorCode: ErrorCodes.HOST_UNAVAILABLE });
    const sessionId = requireNonEmptyString(req?.sessionId, "sessionId");
    return host.call<{ ok: true; task: SessionTaskSlot }>("task.exitPlan", { sessionId });
  });

  registrar.handleWithEvent(
    IPC.invoke.taskStartGoal,
    async (event, req: { sessionId: string; objective: string; acceptance?: string; maxTurns?: number }) => {
      registrar.assertMainWindowSender(event);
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
