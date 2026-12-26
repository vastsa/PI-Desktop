/** Model-facing references preserve the execution owner's native identifier. */
export type JobReference = { kind: "bash" | "delegation"; id: string };

export type BackgroundJobKind = "yielded" | "daemon";

export type BackgroundJobSummary = {
  job: JobReference;
  kind?: BackgroundJobKind;
  delivery?: "on_settle" | "on_failure" | "none";
  command: string;
  commandTruncated?: boolean;
  state: "running" | "exited" | "failed" | "stopped";
  elapsedMs: number;
  exitCode: number | null;
  artifactError?: { code: "ARTIFACT_UNAVAILABLE"; message: string };
  stopRequested: boolean;
};

export type BackgroundJobSnapshot = BackgroundJobSummary & {
  stdout: string;
  stderr: string;
  truncated: boolean;
};

export const BACKGROUND_JOBS_VERSION = 1;
