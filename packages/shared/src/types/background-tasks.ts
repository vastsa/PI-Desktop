/** One chat-started background command reported by host-core. */
export type BackgroundTaskSummary = {
  id: string;
  sessionId: string;
  command: string;
  commandShellId: string;
  kind?: "yielded" | "daemon";
  state: "running" | "exited" | "failed" | "stopped";
  elapsedMs: number;
  exitCode?: number;
  continuation?: "pending" | "started" | "consumed" | "cancelled" | "failed";
};

export type BackgroundTasksListResult = {
  tasks: BackgroundTaskSummary[];
  version: number;
};

export type BackgroundTaskOutput = {
  id: string;
  kind?: "yielded" | "daemon";
  state: "running" | "exited" | "failed" | "stopped";
  exitCode?: number;
  stdout: string;
  stderr: string;
  stdoutOffset?: number;
  stderrOffset?: number;
  stdoutReset?: boolean;
  stderrReset?: boolean;
  reset?: boolean;
  truncated: boolean;
};
