import type { UiMessage } from "@pi-desktop/shared";
import type { AssistantActivityItem, AssistantTurnEntry } from "./assistant-turns";
import { continuationSource } from "./continuation-source";
import { toolResultPayload } from "./tool-presentation";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function backgroundBashId(message: UiMessage): string | undefined {
  if (message.toolName !== "Bash") return;
  const result = toolResultPayload(message);
  if (record(result) && typeof result.backgroundTaskId === "string") return result.backgroundTaskId;
}

export function attachRequestResults(segments: AssistantTurnEntry[]) {
  const jobs = new Map<string, AssistantActivityItem>();
  const reports: UiMessage[] = [];
  const delegates = new Set<AssistantTurnEntry>();
  for (const segment of segments) {
    for (const part of segment.parts) {
      if (part.kind !== "activity") continue;
      for (const item of part.items) {
        if (item.kind !== "tool") continue;
        const message = item.message;
        if (message.toolName === "Task") delegates.add(segment);
        const id = backgroundBashId(message);
        if (id) jobs.set(id, item);
        const source = continuationSource(message);
        if (!source) continue;
        if (message.toolName === "TaskReport") {
          reports.push(message);
          continue;
        }
        const details = toolResultPayload(message);
        if (!record(details)) continue;
        for (const snapshot of Array.isArray(details.jobs) ? details.jobs : [details.job]) {
          if (!record(snapshot) || !record(snapshot.job) || snapshot.job.kind !== "bash" || typeof snapshot.job.id !== "string") continue;
          const launch = jobs.get(snapshot.job.id);
          if (!launch || launch.message.turnId !== source.sourceTurnId) continue;
          const original = toolResultPayload(launch.message);
          if (!record(original)) continue;
          launch.message = {
            ...launch.message,
            toolResult: { details: { ...original, ...snapshot } },
            ...(typeof snapshot.elapsedMs === "number" && snapshot.elapsedMs >= 0 ? { toolDurationMs: snapshot.elapsedMs } : {}),
          };
          jobs.delete(snapshot.job.id);
        }
      }
    }
  }
  if (reports.length && segments.length > 1) {
    for (const segment of delegates) segment.reports = reports;
  }
}
