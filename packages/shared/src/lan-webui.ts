/**
 * The direct-to-Desktop LAN browser profile (proposed WebUI MVP).
 * No native paths, host RPC or provider secrets cross this boundary.
 */
import { RACP_WS_PATH, type RacpDevice, type RacpPermissionMode, type RacpRole } from "./racp.js";
import type { ExpertConfirmationRequest } from "./session-experts.js";
import type { ProposalKind, SessionThinkingLevel } from "./types.js";

export const LAN_TEMPORARY_PROJECT = "__temporary__";
export const LAN_ATTACHMENT_LIMITS = { count: 5, fileBytes: 10 * 1024 * 1024, totalBytes: 20 * 1024 * 1024 } as const;
export interface LanProject {
  id: string;
  label: string;
  pinned: boolean;
  archived: boolean;
  revision: string;
}
export type LanSessionStatus = "idle" | "running" | "waiting";
export interface LanSession {
  id: string;
  projectId: string | null;
  title: string;
  pinned: boolean;
  archived: boolean;
  revision: string;
  /** Visible, but written by something else than a person, so nothing can be sent. */
  readOnly: boolean;
  /** How the session works when it is not an ordinary Agent conversation. */
  mode?: "ptc" | "plan" | "goal" | "expert";
  status: LanSessionStatus;
  updatedAt: string;
  /**
   * Display name of the owning project, so cross-project lists can say where a
   * conversation lives. `null` for temporary conversations. Optional: absent
   * from responses of builds that predate it.
   */
  projectLabel?: string | null;
  /**
   * The parent project is archived. History stays readable, but nothing can
   * be sent or queued until the project is restored. Independent of the
   * session's own `archived` flag. Optional: absent from older builds.
   */
  projectArchived?: boolean;
  /** Works in its own Git checkout, which can be merged into the project. */
  isolated?: boolean;
}
export interface LanPage<T> {
  items: T[];
  nextCursor: string | null;
}
/** Filename, size, and for images a logical blob ref (never a native path or inline bytes). */
export interface LanAttachmentSummary {
  kind: "file" | "image";
  name: string;
  size?: number;
  ref?: string;
  mimeType?: string;
}
export interface LanMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  attachments?: LanAttachmentSummary[];
  /** What a tool worked on: its command, file or search, on one line. */
  summary?: string;
  failed?: boolean;
}
/** A pending tool request, with what the tool would do. Sent only to a device that may decide it. */
export interface LanToolApproval {
  requestId: string;
  turnId: string;
  toolName: string;
  reason: string;
  risk: "low" | "medium" | "high";
  /** The subagent that asked. */
  agentName?: string;
  /** The tool's arguments in reading order; long values are cut. */
  details: Array<{ name: string; text: string }>;
  /** Requests waiting behind this one. */
  more: number;
}
/** Questions the agent waits on. Sent only to a device that may answer. */
export interface LanInputRequest {
  inputId: string;
  questions: Array<{ question: string; options: Array<{ label: string; description?: string }>; multiSelect: boolean }>;
}
/** An expert's result to confirm. Sent only to a device that may decide it. */
export type LanExpertConfirmation = Pick<ExpertConfirmationRequest, "confirmationId" | "sessionId" | "title" | "summary" | "expertLabel" | "actions">;
/** A Plan or Goal waiting for approval. Sent only to a device that may decide it. */
export interface LanProposal {
  approvalId: string;
  kind: ProposalKind;
  title: string;
  question: string;
  markdown: string;
  permissionModes: RacpPermissionMode[];
}
export interface LanConversation {
  session: LanSession;
  messages: LanPage<LanMessage>;
  /** Streaming assistant text of the active turn, not yet persisted. */
  liveText: string | null;
  activeTurnId: string | null;
  waiting: "approval" | "input" | null;
  /** What this device may decide or answer now. Older Desktop builds omit these. */
  toolApproval?: LanToolApproval | null;
  input?: LanInputRequest | null;
  proposal?: LanProposal | null;
  confirmation?: LanExpertConfirmation | null;
  queue: Array<{ id: string; text: string; attachments?: LanAttachmentSummary[] }>;
  modelLabel: string | null;
  /** Whether the session is eligible for model changes when idle. */
  canSelectModel?: boolean;
  /** Reasoning choice for the current model. Present only with `canSelectModel`; older Desktop builds omit it. */
  thinking?: LanThinking | null;
  /** Present only where this browser can send attachments. */
  attachmentLimits?: { count: number; fileBytes: number; totalBytes: number };
}
/** The session's next-turn reasoning level and the levels its model accepts. */
export interface LanThinking {
  level: SessionThinkingLevel;
  /** Ordered choices; a single entry means the model has no reasoning control. */
  levels: SessionThinkingLevel[];
  /** Compare-before-write token; changes when the session's project or model moves. */
  revision: string;
}
/** A checked-file summary of one session, never a native path. */
export interface LanContextFile {
  /** Workspace-relative path; anything outside the root is shown as `.../name`. */
  path: string;
  /** Provenance label such as `workspace`, never a native path. */
  root?: string;
  additions: number;
  deletions: number;
}
export type LanContextTodoStatus = "pending" | "in_progress" | "completed" | "cancelled";
export interface LanContextTodo {
  content: string;
  status: LanContextTodoStatus;
}
/**
 * The read-only session context shown by the WebUI's context card: the branch,
 * the files this session changed and the live checklist. Optional groups are
 * empty when the session has none; `failed` reports a partial read.
 */
export interface LanSessionContext {
  branch: string | null;
  /** A checkout with a tip but no branch (detached HEAD). */
  detached: boolean;
  changes: { total: number; files: LanContextFile[] };
  todos: { items: LanContextTodo[]; done: number; total: number } | null;
  /** At least one of branch, files or checklist could not be read. */
  failed?: boolean;
}
export interface LanModelRef {
  providerId: string;
  modelId: string;
}
/** An intentionally narrow projection of a configured chat model. */
export interface LanModelOption extends LanModelRef {
  label: string;
  providerLabel: string;
}
export interface LanModelCatalog {
  items: LanModelOption[];
  selected: LanModelRef | null;
  revision: string;
}
export interface LanDevice {
  id: string;
  label: string;
  lastActiveAt: number;
  kind: RacpDevice["kind"];
  roles: RacpRole[];
}
/** The access levels Settings offers, as role sets (ADR racp-unified-control). */
export const DEVICE_ACCESS_LEVELS = {
  view: ["viewer"],
  operate: ["controller"],
  approve: ["controller", "approver"],
  full: ["owner"],
} as const satisfies Record<string, readonly RacpRole[]>;
export type DeviceAccessLevel = keyof typeof DEVICE_ACCESS_LEVELS;

export function deviceAccessLevel(roles: readonly RacpRole[]): DeviceAccessLevel {
  if (roles.includes("owner")) return "full";
  if (roles.includes("controller")) return roles.includes("approver") ? "approve" : "operate";
  return "view";
}

export const mayApprove = (roles: readonly RacpRole[]): boolean => roles.includes("owner") || roles.includes("approver");

export interface LanInterface {
  address: string;
  name: string;
}
export const PUBLIC_WEBUI_DEFAULT_PORT = 37181;
export const PUBLIC_WEBUI_MIN_PASSWORD = 15;

/** Normalize a user-supplied public HTTPS domain/URL to its canonical `https://<host>` origin. */
export function normalizePublicUrl(input: string): string | null {
  if (typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 512 || /\s/.test(trimmed)) return null;
  if (/^(?:http|ws):\/\//i.test(trimmed)) return null;
  const candidate = /^wss:\/\//i.test(trimmed)
    ? trimmed.replace(/^wss:\/\//i, "https://")
    : /^https:\/\//i.test(trimmed)
      ? trimmed
      : /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
        ? ""
        : `https://${trimmed}`;
  if (!candidate) return null;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash) return null;
  if (!/^[a-z0-9.\-:\[\]]+$/i.test(url.host)) return null;
  if (url.pathname !== "/" && url.pathname !== RACP_WS_PATH) return null;
  return url.origin;
}

/** Convert a normalized `https://<host>` origin into its `wss://<host>/v1/racp/ws` endpoint. */
export function publicRacpEndpoint(origin: string): string {
  return `${origin.replace(/^https:/, "wss:")}${RACP_WS_PATH}`;
}
export interface PublicWebUiView {
  enabled: boolean;
  running: boolean;
  port: number;
  /** Saved public HTTPS origin (for example `https://pi.example.com`) for phone app pairing QR codes. */
  publicUrl?: string | null;
  /** Single-use QR payload for pairing the phone app over the public HTTPS endpoint. */
  appPairing?: { uri: string; expiresAt: number } | null;
  devices: LanDevice[];
  error: string | null;
}
export type PublicWebUiAction =
  | { kind: "public"; action: "start"; port: number; password: string }
  | { kind: "public"; action: "password"; password: string }
  | { kind: "public"; action: "stop" | "retry" | "resetAppKey" }
  | { kind: "public"; action: "issueAppPairing"; publicUrl: string }
  | { kind: "public"; action: "revoke"; id: string }
  | { kind: "public"; action: "setRoles"; id: string; roles: RacpRole[] };
export interface LanAdminView {
  publicAccess?: PublicWebUiView;
  /** Saved preference; a failed bind can leave the service enabled but not running. */
  enabled: boolean;
  running: boolean;
  origin: string | null;
  /** Last successfully selected binding, even when unavailable or disabled. */
  address: string | null;
  port: number | null;
  code: { value: string; expiresAt: number } | null;
  /** The QR payload an installed app scans. It holds a single-use secret. */
  appPairing?: { uri: string; expiresAt: number } | null;
  devices: LanDevice[];
  interfaces: LanInterface[];
  error: string | null;
}
export type LanAdminAction =
  | PublicWebUiAction
  | { kind: "state" | "stop" | "issueCode" | "issueAppPairing" }
  /** New Host key: every paired app is removed and must scan again. */
  | { kind: "resetAppKey" }
  | { kind: "start"; address: string; port: number }
  | { kind: "revoke"; id: string }
  | { kind: "setRoles"; id: string; roles: RacpRole[] }
  /** The renderer applied organization patches up to `seq`. */
  | { kind: "ack"; seq: number };

export type LanOrganizationPatch =
  | { kind: "project"; key: string; patch: { name?: string; pinned?: boolean; archived?: boolean } }
  | { kind: "session"; key: string; patch: { pinned?: boolean; archived?: boolean; manualTitle?: boolean } };
export interface LanCatalogChangedEvent {
  seq: number;
  patches: LanOrganizationPatch[];
}
