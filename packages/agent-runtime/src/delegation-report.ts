import type { SubagentDeliveryItem } from "@pi-desktop/shared";
import type { SubagentRunResult } from "./subagent.js";

export const MAX_SUBAGENT_REPORT_CHARS = 12_000;

type Failure = NonNullable<SubagentRunResult["error"]>;
type Output = Pick<SubagentDeliveryItem, "report" | "reportKind" | "error">;

// Only trusted classifications can select text. Never interpolate exception
// messages, provider payloads, network details, stderr or stacks here.
const reasons: Record<string, string> = {
  SUBAGENT_UNKNOWN_FAILURE: "The subagent failed for an undetermined reason.",
  SUBAGENT_NO_REPORT: "The subagent finished without a usable report.",
  SUBAGENT_OUTPUT_TRUNCATED: "The model reached its output token limit. The report is incomplete.",
  SUBAGENT_CONTEXT_OVERFLOW: "The subagent exceeded its context window. Narrow the task or use a model with a larger context window.",
  SUBAGENT_PARENT_FAILED: "The parent turn failed and interrupted this delegation.",
  SUBAGENT_RUNTIME_INTERRUPTED: "The runtime exited before this delegation finished.",
  UNEXPECTED_DELEGATION_REJECTION: "The subagent stopped unexpectedly after starting.",
  MUTATION_RETRY_BUDGET_EXHAUSTED: "Repeated unsuccessful file changes exhausted the allowed retries.",
  PROVIDER_RATE_LIMITED: "The model service continued to rate limit requests after retries.",
  PROVIDER_UNAUTHORIZED: "The model service denied authorization.",
  PROVIDER_ERROR: "The model service could not complete the request.",
  MODEL_NOT_CONFIGURED: "The configured model was unavailable.",
  NETWORK_ERROR: "A network error interrupted the model request.",
  STREAM_FAILED: "The model stream ended before the response completed.",
  CONTEXT_COMPACTION_FAILED: "The working context could not be compacted.",
  CONTEXT_TOO_LARGE: "The supplied context exceeds the model's context window.",
  HOST_OVERLOADED: "The host was overloaded.",
  HOST_UNAVAILABLE: "The host was unavailable.",
  TIMEOUT: "The request timed out.",
  SUBAGENT_IDLE_TIMEOUT: "The subagent reported an idle timeout.",
  SUBAGENT_DURATION_TIMEOUT: "The subagent reported a duration timeout.",
  SUBAGENT_TIMEOUT: "The subagent timed out.",
};

export function safeDelegationFailure(cause?: Partial<Failure>): Failure {
  const code = cause?.code && Object.hasOwn(reasons, cause.code) ? cause.code : "SUBAGENT_UNKNOWN_FAILURE";
  const resumeId = cause?.resumeId;
  const characters = cause?.charactersProduced;
  return {
    code, message: reasons[code],
    ...(resumeId && /^[a-zA-Z0-9_-]{1,128}$/.test(resumeId) ? { resumeId } : {}),
    ...(characters !== undefined && Number.isSafeInteger(characters) && characters >= 0 ? { charactersProduced: characters } : {}),
  };
}

export function boundedReport(value: string): string {
  const text = value.trim();
  if (text.length <= MAX_SUBAGENT_REPORT_CHARS) return text;
  const marker = "\n\n[subagent report truncated]\n\n";
  const available = MAX_SUBAGENT_REPORT_CHARS - marker.length;
  const head = Math.ceil(available / 2);
  const tail = Math.floor(available / 2);
  return `${text.slice(0, head)}${marker}${text.slice(-tail)}`;
}

/** A run supplies only its own assistant output, never the seed or tool rows. */
export function delegationReport(
  status: SubagentRunResult["status"],
  output: string,
  cause?: Partial<Failure>,
  note?: string,
): { report: string; reportKind: NonNullable<Output["reportKind"]>; error?: Failure } {
  const body = output.trim();
  const reportKind = !body ? "diagnostic" : status === "completed" ? "final" : "partial";
  const report = boundedReport([note, body || (status === "aborted" ? "The delegation was aborted." : "No usable report was received.")].filter(Boolean).join("\n\n"));
  if (status !== "failed" && status !== "timed_out") return { report, reportKind };
  const error = safeDelegationFailure(status === "timed_out" && !cause?.code ? { code: "SUBAGENT_TIMEOUT" } : cause);
  return { report, reportKind, error };
}

/** Normalize the terminal result before projecting it into any consumer. */
export function terminalDelegationResult(
  run: { delegationId: string; stopRequested: boolean; parentErrorInterrupted?: boolean },
  result: SubagentRunResult,
  notes: string[] = [],
): SubagentRunResult {
  const { error, report, reportKind, ...metadata } = result;
  let status = result.status;
  let cause = error;
  if (run.stopRequested) {
    status = "aborted";
  } else if (status === "aborted" && run.parentErrorInterrupted) {
    status = "failed";
    cause = safeDelegationFailure({ code: "SUBAGENT_PARENT_FAILED", resumeId: run.delegationId });
  } else if (status === "completed" && (!report.trim() || reportKind === "diagnostic")) {
    status = "failed";
    cause = safeDelegationFailure({ code: "SUBAGENT_NO_REPORT" });
  }
  const body = reportKind === "diagnostic" ? "" : report;
  const payload = delegationReport(status, body, cause);
  if (reportKind === "diagnostic" && result.status === status && report.trim()) payload.report = report;
  if (run.stopRequested && !body.trim()) payload.report = "The subagent was stopped by the user before completion.";
  payload.report = boundedReport([payload.report, ...notes].filter(Boolean).join("\n\n"));
  return { ...metadata, status, ...payload };
}
