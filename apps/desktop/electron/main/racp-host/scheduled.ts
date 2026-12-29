/** Scheduled tasks for the owner's devices. */
import type { RacpAdminAccess } from "@pi-desktop/racp";
import { IPC, type ProjectRecord, type SessionSummary } from "@pi-desktop/shared";

type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;

export function createScheduledOperations(invoke: Invoke) {
  return {
    "scheduled/list": () => invoke(IPC.invoke.scheduledList),
    "scheduled/create": (input) => invoke(IPC.invoke.scheduledCreate, input),
    "scheduled/update": (input) => invoke(IPC.invoke.scheduledUpdate, input),
    "scheduled/delete": async ({ id }) => { await invoke(IPC.invoke.scheduledDelete, id); return { ok: true }; },
    // Started by a person, so the run is not marked automatic.
    "scheduled/execute": async ({ id }) => ({ sessionId: (await invoke<{ sessionId: string }>(IPC.invoke.scheduledExecute, id)).sessionId }),
    "scheduled/listRuns": (input) => invoke(IPC.invoke.scheduledListRuns, input),
    "scheduled/targets": async () => {
      const [{ projects }, { sessions }] = await Promise.all([
        invoke<{ projects: ProjectRecord[] }>(IPC.invoke.projectList), invoke<{ sessions: SessionSummary[] }>(IPC.invoke.sessionList),
      ]);
      return {
        projects,
        sessions: sessions.filter((session) => !session.scheduledRun)
          .map(({ id, title, projectPath, mode, updatedAt }) => ({ id, title, projectPath, mode, updatedAt })),
      };
    },
  } satisfies RacpAdminAccess;
}
