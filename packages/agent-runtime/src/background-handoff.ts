import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { isRecord } from "./agent-messages.js";

export const BACKGROUND_HANDOFF = "Do not poll. Continue independent work, or give a brief progress update and end this turn. Verify the automatic result when it arrives in a later turn.";

export const GOAL_HANDOFF = "The goal is still active. No completion or checkpoint was recorded. This turn ends now; verify the pending automatic results when they arrive in the same goal round.";

export const BACKGROUND_WORKFLOW = [
  "Background work in Agent and Goal modes: automatic results can resume you only after this turn ends.",
  "Choose Bash mode by lifetime even when the user asks to run in the background. For finite work (tests, builds, staggered jobs), omit runInBackground and let the host yield long commands. Use runInBackground: true only for persistent services; normal exit will not resume you.",
  "For Task reports and Bash delivery=on_settle, continue genuinely independent work. If blocked on the result, give one short progress update and end this turn without another tool call.",
  "This is not task completion; no user follow-up is needed. Verify the delivered result before claiming success.",
  "Never poll, including alternating BashList, BashOutput, TaskList or shell sleep loops. Inspect once only for a user status request, an actionable diagnostic, or an ID needed for control.",
].join(" ");

const STATUS_TOOLS = new Set(["BashOutput", "BashList", "TaskList"]);

function pendingBashId(snapshot: unknown): string | undefined {
  if (!isRecord(snapshot) || snapshot.state !== "running" || snapshot.delivery !== "on_settle") return;
  const job = snapshot.job;
  if (isRecord(job) && job.kind === "bash" && typeof job.id === "string") return job.id;
}

function automaticLaunch({ toolName, details, isError }: ToolResultMessage): boolean {
  if (isError || !isRecord(details)) return false;
  if (toolName === "Bash") return Boolean(pendingBashId(details));
  return toolName === "Task" && details.status === "running" && typeof details.delegationId === "string";
}

function queryKey({ toolName, details }: ToolResultMessage): string | undefined {
  if (!isRecord(details)) return;
  if (toolName === "BashOutput") {
    const id = pendingBashId(details.job);
    if (id) return `output:${id}`;
  }
  if (toolName === "BashList" && isRecord(details.backgroundJobs)) {
    const tasks = details.backgroundJobs.tasks;
    if (Array.isArray(tasks) && tasks.every(isRecord) && tasks.some(pendingBashId)) {
      return `bash:${JSON.stringify(tasks.map(task => [task.job, task.state, task.delivery]))}`;
    }
  }
  if (toolName === "TaskList" && details.reportPending === true &&
      Array.isArray(details.delegations) && details.delegations.every(isRecord)) {
    return `tasks:${JSON.stringify(details.delegations.map(task => [task.delegationId, task.status]))}`;
  }
}

export class BackgroundHandoff {
  private readonly queries = new Set<string>();
  canEndSilently = false;

  reset(): void {
    this.queries.clear();
    this.canEndSilently = false;
  }

  shouldEnd(results: ToolResultMessage[]): boolean {
    if (!results.length || results.some(result => result.isError || !STATUS_TOOLS.has(result.toolName))) {
      this.reset();
      this.canEndSilently = results.length > 0 && results.every(automaticLaunch);
      return false;
    }
    const keys = results.map(queryKey);
    const repeated = keys.every(key => key && this.queries.has(key));
    for (const key of keys) if (key) this.queries.add(key);
    this.canEndSilently = false;
    return repeated;
  }
}
