import { IPC } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

export type BackgroundTasksIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  continuations?: { isPaused(sessionId: string): boolean; resume(sessionId: string): boolean };
};

/** The renderer sends `{ id }`; accept a bare string too for direct callers. */
function backgroundTaskId(payload: unknown): { id: string } {
  const candidate =
    typeof payload === "string"
      ? payload
      : (payload as { id?: unknown } | undefined)?.id;
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw new Error("background task id required");
  }
  return { id: candidate };
}

function backgroundTaskOutputParams(payload: unknown): {
  id: string;
  stdoutOffset?: number;
  stderrOffset?: number;
} {
  const { id } = backgroundTaskId(payload);
  if (typeof payload !== "object" || payload === null) return { id };
  const record = payload as { stdoutOffset?: unknown; stderrOffset?: unknown };
  const stdoutOffset =
    typeof record.stdoutOffset === "number" && Number.isFinite(record.stdoutOffset) && record.stdoutOffset >= 0
      ? Math.floor(record.stdoutOffset)
      : undefined;
  const stderrOffset =
    typeof record.stderrOffset === "number" && Number.isFinite(record.stderrOffset) && record.stderrOffset >= 0
      ? Math.floor(record.stderrOffset)
      : undefined;
  return {
    id,
    ...(stdoutOffset !== undefined ? { stdoutOffset } : {}),
    ...(stderrOffset !== undefined ? { stderrOffset } : {}),
  };
}

function backgroundTaskStopParams(payload: unknown): {
  id: string;
  suppressDelivery?: boolean;
} {
  const { id } = backgroundTaskId(payload);
  if (typeof payload === "object" && payload !== null) {
    const suppress = (payload as { suppressDelivery?: unknown }).suppressDelivery;
    if (typeof suppress === "boolean") return { id, suppressDelivery: suppress };
  }
  return { id };
}

function backgroundTasksStopSessionParams(payload: unknown): {
  sessionId: string;
  suppressDelivery?: boolean;
} {
  const record = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
  const sessionId = typeof payload === "string" ? payload : record.sessionId;
  if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
    throw new Error("sessionId required");
  }
  return {
    sessionId: sessionId.trim(),
    suppressDelivery: record.suppressDelivery !== false,
  };
}

/**
 * Chat-started background tasks (dev servers, watchers) live in host-core.
 * Main only relays the calls; the lifecycle — including app-exit
 * cleanup — is host-owned so a renderer reload never kills a running server.
 */
export function registerBackgroundTasksIpc({
  registrar,
  getHost,
  continuations,
}: BackgroundTasksIpcDependencies): void {
  const callHost = (method: string, params?: unknown) => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    // A background call returns as soon as the process is spawned, so the
    // default host-call timeout applies to relay latency only.
    return params === undefined ? host.call(method) : host.call(method, params);
  };

  registrar.handleWithEvent(IPC.invoke.backgroundContinuationStatus, async (event, payload: unknown) => {
    registrar.assertMainWindowSender(event);
    const { sessionId } = backgroundTasksStopSessionParams(payload);
    return { paused: continuations?.isPaused(sessionId) ?? false };
  });
  registrar.handleWithEvent(IPC.invoke.backgroundContinuationResume, async (event, payload: unknown) => {
    registrar.assertMainWindowSender(event);
    const { sessionId } = backgroundTasksStopSessionParams(payload);
    return { resumed: continuations?.resume(sessionId) ?? false };
  });
  registrar.handle(IPC.invoke.backgroundTasksList, () =>
    callHost("backgroundTasks.list"),
  );
  registrar.handle(IPC.invoke.backgroundTasksOutput, (payload: unknown) =>
    callHost("backgroundTasks.output", backgroundTaskOutputParams(payload)),
  );
  registrar.handle(IPC.invoke.backgroundTasksCancelContinuation, (payload: unknown) =>
    callHost("backgroundContinuations.cancel", backgroundTaskId(payload)),
  );
  registrar.handle(IPC.invoke.backgroundTasksStop, (payload: unknown) =>
    callHost("backgroundTasks.stop", backgroundTaskStopParams(payload)),
  );
  registrar.handle(IPC.invoke.backgroundTasksStopSession, (payload: unknown) =>
    callHost("backgroundTasks.stopSession", backgroundTasksStopSessionParams(payload)),
  );
}
