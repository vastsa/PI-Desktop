/** A conversation's records, running work, goal and isolated checkout for paired devices. */
import { RacpError } from "@pi-desktop/agent-host";
import type { RacpAdminAccess } from "@pi-desktop/racp";
import { IPC } from "@pi-desktop/shared";

type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;

/** `sessionIds` are this computer's own conversations: not those of an SSH host or another tool. */
export function createLocalSessions(sessionIds: () => Promise<ReadonlySet<string>>) {
  const known = async (sessionId: string) => {
    if (!(await sessionIds()).has(sessionId)) throw new RacpError("NOT_FOUND", `session ${sessionId} is unknown`);
  };
  const local = <Input extends { sessionId: string }, Result>(run: (input: Input) => Promise<Result>) =>
    async (input: Input): Promise<Result> => { await known(input.sessionId); return run(input); };
  return { known, local };
}
export type LocalSessions = ReturnType<typeof createLocalSessions>;

export function createConversationOperations({ invoke, sessions: { known, local }, projectPath }: {
  invoke: Invoke; sessions: LocalSessions; projectPath(projectId: string): Promise<string>;
}) {
  return {
    "session/searchContext": local((input) => invoke(IPC.invoke.sessionSearchContext, input)),
    "session/usageCost": local((input) => invoke(IPC.invoke.sessionUsageCost, input)),
    "session/collaboration": local((input) => invoke(IPC.invoke.sessionCollaboration, input)),
    "session/deleteMessage": local((input) => invoke(IPC.invoke.sessionDeleteMessage, input)),
    "session/replaceMessages": local((input) => invoke(IPC.invoke.sessionReplaceMessages, input)),
    "workspace/resolveRef": local((input) => invoke(IPC.invoke.fsResolveRef, input)),
    "subagentRun/list": local((input) => invoke(IPC.invoke.subagentsList, input)),
    "subagentRun/stop": local((input) => invoke(IPC.invoke.agentStopSubagents, input)),
    "backgroundTask/stopSession": local((input) => invoke(IPC.invoke.backgroundTasksStopSession, input)),
    "goal/start": local((input) => invoke(IPC.invoke.goalsStart, input)),
    "goal/update": local((input) => invoke(IPC.invoke.goalsUpdate, input)),
    "goal/setStatus": local((input) => invoke(IPC.invoke.goalsSetStatus, input)),
    "worktree/preview": local((input) => invoke(IPC.invoke.worktreePreview, input)),
    "worktree/merge": local((input) => invoke(IPC.invoke.worktreeMerge, input)),
    "worktree/sync": local((input) => invoke(IPC.invoke.worktreeSync, input)),
    "worktree/pendingWork": local((input) => invoke(IPC.invoke.worktreePendingWork, input)),
    "worktree/setupLog": local((input) => invoke(IPC.invoke.worktreeSetupLog, input)),
    "workspace/index": local((input) => invoke(IPC.invoke.fsIndex, input)),
    "workspace/search": local((input) => invoke(IPC.invoke.fsSearch, input)),
    "workspace/reviewTurns": local((input) => invoke(IPC.invoke.workspaceReviewTurns, input)),
    "workspace/reviewChanges": local((input) => invoke(IPC.invoke.workspaceReviewChanges, input)),
    "workspace/reviewContext": local((input) => invoke(IPC.invoke.workspaceReviewContext, input)),
    "workspace/reviewRollback": local((input) => invoke(IPC.invoke.workspaceReviewRollback, input)),
    "workspace/reviewRollbackFile": local((input) => invoke(IPC.invoke.workspaceReviewRollbackFile, input)),
    "composer/commands": async (input) => {
      if (input.sessionId !== undefined) await known(input.sessionId);
      return invoke(IPC.invoke.composerCommands, input);
    },
    "session/importScan": () => invoke(IPC.invoke.sessionImportScan),
    "turn/reorder": (input) => invoke(IPC.invoke.agentQueueReorder, input),
    "backgroundTask/list": () => invoke(IPC.invoke.backgroundTasksList),
    "backgroundTask/output": (input) => invoke(IPC.invoke.backgroundTasksOutput, input),
    "backgroundTask/stop": (input) => invoke(IPC.invoke.backgroundTasksStop, input),
    "backgroundTask/cancelContinuation": (input) => invoke(IPC.invoke.backgroundTasksCancelContinuation, input),
    "worktree/behindAll": () => invoke(IPC.invoke.worktreeBehindAll),
    "stat/getTokenUsageHistory": (input) => invoke(IPC.invoke.statsGetTokenUsageHistory, input),
    "session/moveProject": local(async ({ sessionId, projectId }: { sessionId: string; projectId: string | null }) => {
      await invoke(IPC.invoke.sessionMoveProject, { sessionId, projectPath: projectId === null ? null : await projectPath(projectId) });
      return { ok: true };
    }),
    "session/importRun": ({ items }) => invoke(IPC.invoke.sessionImportRun, items),
    "goal/get": local(({ sessionId }: { sessionId: string }) => invoke(IPC.invoke.goalsGet, sessionId)),
    "goal/clear": local(({ sessionId }: { sessionId: string }) => invoke(IPC.invoke.goalsClear, sessionId)),
    "worktree/behind": local(async (input: { sessionId: string }) => ({ commits: await invoke<number>(IPC.invoke.worktreeBehind, input) })),
    "worktree/probe": async ({ projectId }) => invoke(IPC.invoke.worktreeProbe, { projectPath: await projectPath(projectId) }),
    "worktree/setupCommandGet": async ({ projectId }) => invoke(IPC.invoke.worktreeSetupCommandGet, { projectPath: await projectPath(projectId) }),
    "worktree/setupCommandSet": async ({ projectId, command }) => invoke(IPC.invoke.worktreeSetupCommandSet, { projectPath: await projectPath(projectId), command }),
  } satisfies RacpAdminAccess;
}
