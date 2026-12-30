import { askToolOptionDescription, askToolOptionLabel } from "@pi-desktop/shared";
import type { AskToolRequest, LanInputRequest, LanProposal, LanToolApproval, PlanProposal, RacpApprovalRequest, ToolPermissionRequest } from "@pi-desktop/shared";

export const lanSubject = (deviceId: string) => `lan:${deviceId}`;

const MAX_DETAIL = 16 * 1024;
const MAX_SUMMARY = 200;
/** Read first: what runs, where, then with what. */
const ORDER = ["command", "path", "file_path", "url", "pattern", "query", "description"];
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
const record = (value: unknown): Record<string, unknown> =>
  (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

function argumentsOf(args: unknown): LanToolApproval["details"] {
  const rank = (name: string) => (ORDER.includes(name) ? ORDER.indexOf(name) : ORDER.length);
  return Object.entries(record(args))
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([name, value]) => ({ name, text: clip(typeof value === "string" ? value : JSON.stringify(value, null, 2), MAX_DETAIL) }))
    .sort((a, b) => rank(a.name) - rank(b.name));
}

/** One line for a finished step; files read relative to the session's folder. */
export function toolSummary(args: unknown, root?: string | null): string {
  const values = record(args);
  const value = ORDER.map((name) => values[name]).find((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
  const line = value?.trim().split("\n", 1)[0] ?? "";
  const folder = root?.trim();
  return clip(folder && line.startsWith(`${folder}/`) ? line.slice(folder.length + 1) : line, MAX_SUMMARY);
}

/** The oldest request the Agent Host can still settle; `open` are its ids. */
export function toolApproval(permissions: readonly ToolPermissionRequest[], open: ReadonlySet<string>): LanToolApproval | null {
  const pending = permissions.filter(({ requestId }) => requestId && open.has(requestId));
  const [request] = pending;
  if (!request) return null;
  return {
    requestId: request.requestId, turnId: request.turnId ?? "", toolName: request.toolName,
    reason: request.reason, risk: request.risk, ...(request.agentName ? { agentName: request.agentName } : {}),
    details: argumentsOf(request.argsPreview), more: pending.length - 1,
  };
}

export function inputRequest([request]: readonly AskToolRequest[]): LanInputRequest | null {
  if (!request) return null;
  return {
    inputId: request.requestId,
    questions: request.questions.map(({ question, options, multiSelect }) => ({
      question, multiSelect: multiSelect ?? false,
      options: options.map((option) => {
        const description = askToolOptionDescription(option);
        return { label: askToolOptionLabel(option), ...(description ? { description } : {}) };
      }),
    })),
  };
}

export function proposalView(approval: RacpApprovalRequest, proposal: PlanProposal): LanProposal {
  return {
    approvalId: approval.id, kind: proposal.kind, title: proposal.title, question: proposal.question,
    markdown: proposal.markdown, permissionModes: approval.allowedPermissionModes ?? [],
  };
}
