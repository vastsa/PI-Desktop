import { createHash } from "node:crypto";
import { TRUSTED_LAN_WEBUI_TURN, type AgentHost, type Principal } from "@pi-desktop/agent-host";
import {
  LAN_ATTACHMENT_LIMITS,
  LAN_TEMPORARY_PROJECT,
  isTaskSlotOccupied,
  mayApprove,
  modelWireIdsEqual,
  trustedExtensionAgentKeyFromProviderId,
  type AgentEventEnvelope,
  type AgentPromptAttachment,
  type LanConversation,
  type LanMessage,
  type LanModelCatalog,
  type LanPage,
  type LanProject,
  type LanSession,
  type SessionTaskSlot,
  type ProjectGroupRecord,
  type PendingInteractiveRequests,
  type ToolPermissionRequest,
} from "@pi-desktop/shared";
import type { RacpCatalogAccess } from "@pi-desktop/racp";
import { PERMISSION_CEILING_UNAVAILABLE } from "@pi-desktop/host-runtime";
import { readLanSessionContext } from "./context";
import { projectLanAttachments, saveLanAttachmentBatch, type LanAttachmentBatch } from "./attachments";
import { readLanModelOptions, type ReadCachedModels } from "./models";
import { lanThinkingView, parseLanThinkingChoice, type ReadThinkingTarget } from "./thinking";
import { UPLOAD_MESSAGE_ID } from "./multipart";
import type { LanMeta, LanOrganization } from "./organization";
import { normalizeProjectKey } from "./organization";
import { LanError, type LanChange, type LanRequest } from "./ports";
import { findLanToolApproval, lanSubject, parseLanToolDecision } from "./tool-approvals";

export type LanHost = { call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> };
export type LanBridge = {
  agentHost: Pick<AgentHost, "startTurn" | "activeRuntimeTurnId" | "activeTurnId">;
  queue: {
    list(sessionId: string): Array<{ id: string; content: string; attachments?: AgentPromptAttachment[] }>;
    remove(turnId: string): Promise<void>;
  };
  pendingInteractiveRequests(sessionId: string): Promise<PendingInteractiveRequests>;
};
export type LanWorkspaceDeps = {
  dataDir: string;
  log(level: "warn", message: string): void;
  getHost(): LanHost | null;
  getBridge(): LanBridge | null;
  invoke(channel: string, args: unknown[]): Promise<unknown>;
  channels: { sessionCreate: string; sessionConfigure: string; sessionRename: string; projectGroupRename: string; agentAbort: string; toolResolvePermission: string };
  acquireSessionOperation(sessionId: string): Promise<() => void>;
  readCachedModels: ReadCachedModels;
  readThinkingTarget: ReadThinkingTarget;
  activeTurns: ReadonlyMap<string, string>;
  isTurnDispatchable(sessionId: string, turnId: string): boolean;
  organization: Pick<LanOrganization, "read" | "patch">;
  /** Refresh Desktop state without navigating. */
  notifyDesktop(sessionId?: string, reason?: "lan.webui" | "lan.webui.approval"): void;
};

type HostSession = {
  id: string;
  title?: string;
  projectPath?: string | null;
  mode?: string;
  source?: string;
  providerId?: string | null;
  modelId?: string | null;
  thinkingLevel?: string;
  scheduledRun?: boolean;
  remoteWorkspace?: unknown;
  expert?: unknown;
  task?: SessionTaskSlot;
  updatedAt?: string;
};
type HostMessage = { id: string; role: string; content?: unknown; toolName?: string; parentToolCallId?: string; attachments?: unknown };
type HostDetail = HostSession & { messages?: HostMessage[]; messageStart?: number; hasMoreBefore?: boolean };

const PAGE = 50;
const HISTORY_PAGE = 50;
const MAX_TEXT = 64 * 1024;
const MAX_TOOL_TEXT = 600;
const MAX_PROMPT = 256 * 1024;
const MAX_NAME = 120;

const revision = (...parts: unknown[]) =>
  createHash("sha1").update(JSON.stringify(parts)).digest("base64url").slice(0, 12);
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

function stringField(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === "string" ? value : undefined;
}

function oneOrganizeField(body: Record<string, unknown>): ["name", string] | ["pinned" | "archived", boolean] {
  const fields = (["name", "pinned", "archived"] as const).filter((key) => body[key] !== undefined);
  if (fields.length !== 1) throw new LanError(400, "INVALID_ARGUMENT");
  const field = fields[0]!;
  const value = body[field];
  if (field === "name") {
    const name = typeof value === "string" ? value.trim() : "";
    if (!name || name.length > MAX_NAME) throw new LanError(400, "INVALID_ARGUMENT");
    return ["name", name];
  }
  if (typeof value !== "boolean") throw new LanError(400, "INVALID_ARGUMENT");
  return [field, value];
}

/** The device a view is made for. */
type LanViewer = Pick<LanRequest, "deviceId" | "canApproveTools">;

export function createLanWorkspace(deps: LanWorkspaceDeps) {
  const live = new Map<string, string>();
  /** Sends past their archive check whose turn the Agent Host has not yet admitted. */
  const admitting = new Map<string, number>();
  /**
   * Sessions with a turn the WebUI admitted. Desktop never held that prompt as
   * an optimistic row, so the turn's end re-reads Desktop's open transcript.
   * Desktop's own turns already hold their live rows; re-reading those would
   * reload the open conversation after every turn. A session stays marked while
   * a queued turn, possibly the WebUI's, can still end.
   */
  const webTurnSessions = new Set<string>();
  const listeners = new Set<(change: LanChange) => void>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const hasQueuedTurns = (sessionId: string) => {
    const runtime = deps.getBridge();
    return !runtime || runtime.queue.list(sessionId).length > 0;
  };

  const emit = (change: LanChange) => {
    for (const listener of listeners) listener(change);
  };
  const emitSoon = (sessionId: string) => {
    if (timers.has(sessionId)) return;
    timers.set(sessionId, setTimeout(() => {
      timers.delete(sessionId);
      emit({ sessionId });
    }, 200));
  };

  const host = (): LanHost => {
    const value = deps.getHost();
    if (!value) throw new LanError(503, "DESKTOP_UNAVAILABLE");
    return value;
  };
  const bridge = (): LanBridge => {
    const value = deps.getBridge();
    if (!value) throw new LanError(503, "DESKTOP_UNAVAILABLE");
    return value;
  };

  async function groups(): Promise<ProjectGroupRecord[]> {
    const result = await host().call<{ groups?: ProjectGroupRecord[] }>("project.groups.list");
    return (result.groups ?? []).filter((group) => !group.remote);
  }

  function projectView(group: ProjectGroupRecord, meta: LanMeta): LanProject {
    const own = meta.projectMeta[normalizeProjectKey(group.primaryPath)] ?? {};
    const label = own.name ?? group.name;
    const pinned = own.pinned ?? group.pinned;
    const archived = own.archived === true;
    return { id: group.id, label, pinned, archived, revision: revision(label, pinned, archived) };
  }

  /**
   * Folder-named legacy projects often share a name (several `apps`). Add the
   * parent folder name to repeated labels; never the absolute path.
   */
  function distinctViews(list: ProjectGroupRecord[], meta: LanMeta) {
    const entries = list.map((group) => ({ group, view: projectView(group, meta) }));
    const counts = new Map<string, number>();
    for (const { view } of entries) counts.set(view.label, (counts.get(view.label) ?? 0) + 1);
    for (const entry of entries) {
      if ((counts.get(entry.view.label) ?? 0) < 2) continue;
      const parts = normalizeProjectKey(entry.group.primaryPath).split("/").filter(Boolean);
      const parent = parts.length > 1 ? parts[parts.length - 2] : "";
      if (parent) entry.view = { ...entry.view, label: `${entry.view.label} · ${parent}` };
    }
    return entries;
  }

  /** Root path → group id, so a session can be attributed to one project. */
  function rootIndex(list: ProjectGroupRecord[]): Map<string, ProjectGroupRecord> {
    const index = new Map<string, ProjectGroupRecord>();
    // Keep legacy chats on an exclusive secondary visible. Shared paths
    // require an explicit primary owner, independent of catalog order.
    const seen = new Set<string>();
    for (const group of list) {
      for (const root of group.roots ?? []) {
        const key = normalizeProjectKey(root.path);
        if (seen.has(key)) index.delete(key);
        else index.set(key, group);
        seen.add(key);
      }
    }
    for (const group of list) index.set(normalizeProjectKey(group.primaryPath), group);
    return index;
  }

  /** `undefined` = not attributable (hidden); `null` = temporary. */
  function projectOf(session: HostSession, index: Map<string, ProjectGroupRecord>): string | null | undefined {
    const path = session.projectPath?.trim();
    if (!path) return null;
    return index.get(normalizeProjectKey(path))?.id;
  }

  function sessionView(
    session: HostSession,
    projectId: string | null,
    meta: LanMeta,
    projectLabel: string | null = null,
    projectArchived = false,
  ): LanSession {
    const own = meta.sessionMeta[session.id] ?? {};
    const title = session.title?.trim() || "";
    const pinned = own.pinned === true;
    const archived = own.archived === true;
    const running = deps.activeTurns.has(session.id);
    const hasExpert = Boolean(session.expert);
    return {
      id: session.id,
      projectId,
      title,
      pinned,
      archived,
      revision: revision(title, pinned, archived),
      readOnly: hasExpert || isTaskSlotOccupied(session.task) ||
        (session.mode ?? "agent") !== "agent" || (session.source !== undefined && session.source !== "desktop"),
      ...(hasExpert
        ? { readOnlyReason: "expert" as const }
        : session.mode === "ptc"
          ? { readOnlyReason: "ptc" as const }
          : {}),
      status: running ? "running" : "idle",
      updatedAt: session.updatedAt ?? "",
      projectLabel,
      // The parent's flag, never folded into the session's own archive state.
      projectArchived,
    };
  }

  const isLocalDesktopSession = (session: HostSession) =>
    !session.id.startsWith("remote:") && !session.id.startsWith("native-pi:");

  async function hostSessions(): Promise<HostSession[]> {
    const result = await host().call<{ sessions?: HostSession[] }>("session.list");
    return (result.sessions ?? []).filter(isLocalDesktopSession);
  }

  /** Resolve only sessions in the current local catalog or temporary workspace. */
  async function requireLocalSession(sessionId: string) {
    if (!sessionId || sessionId.startsWith("remote:") || sessionId.startsWith("native-pi:")) {
      throw new LanError(404, "NOT_FOUND");
    }
    const [list, sessions] = await Promise.all([groups(), hostSessions()]);
    const session = sessions.find((candidate) => candidate.id === sessionId);
    if (!session) throw new LanError(404, "NOT_FOUND");
    const projectId = projectOf(session, rootIndex(list));
    if (projectId === undefined) throw new LanError(404, "NOT_FOUND");
    const meta = deps.organization.read();
    const label = projectId === null ? null : projectLabels(list, meta).get(projectId) ?? null;
    const group = projectId === null ? undefined : list.find((candidate) => candidate.id === projectId);
    const projectArchived = group !== undefined && projectView(group, meta).archived;
    return { session, view: sessionView(session, projectId, meta, label, projectArchived), projectArchived, group };
  }

  function projectLabels(list: ProjectGroupRecord[], meta: LanMeta): Map<string, string> {
    return new Map(distinctViews(list, meta).map(({ group, view }) => [group.id, view.label]));
  }

  async function requireLocalProject(projectId: string) {
    const list = await groups();
    const group = list.find((candidate) => candidate.id === projectId);
    if (!group) throw new LanError(404, "NOT_FOUND");
    const meta = deps.organization.read();
    return { group, list, view: projectView(group, meta) };
  }

  function page<T>(items: T[], cursor: string | null): LanPage<T> {
    const start = Math.max(0, Number.parseInt(cursor ?? "0", 10) || 0);
    const slice = items.slice(start, start + PAGE);
    return { items: slice, nextCursor: start + PAGE < items.length ? String(start + PAGE) : null };
  }

  const matches = (text: string, query: string) => !query || text.toLowerCase().includes(query.toLowerCase());

  async function listProjects(query: URLSearchParams): Promise<LanPage<LanProject>> {
    const meta = deps.organization.read();
    const archivedOnly = query.get("archived") === "1";
    const q = (query.get("q") ?? "").trim();
    const list = distinctViews(await groups(), meta)
      .filter(({ view }) => view.archived === archivedOnly && matches(view.label, q))
      .sort((a, b) => Number(b.view.pinned) - Number(a.view.pinned) || b.group.lastOpenedAt - a.group.lastOpenedAt)
      .map(({ view }) => view);
    return page(list, query.get("cursor"));
  }

  /**
   * Sessions of one project, of the Temporary scope, or — without a
   * `projectId` — of every visible scope, most recent first with running work
   * lifted to the top. The all-scope list leaves out sessions of archived
   * projects unless archived items are requested.
   */
  async function listSessions(query: URLSearchParams): Promise<LanPage<LanSession>> {
    const everywhere = !query.has("projectId");
    const requested = query.get("projectId") ?? "";
    const wantTemporary = requested === LAN_TEMPORARY_PROJECT;
    const [list, sessions] = await Promise.all([groups(), hostSessions()]);
    if (!everywhere && !wantTemporary && !list.some((group) => group.id === requested)) throw new LanError(404, "NOT_FOUND");
    const index = rootIndex(list);
    const meta = deps.organization.read();
    const labels = projectLabels(list, meta);
    const archivedOnly = query.get("archived") === "1";
    const archivedProjects = new Set(list.filter((group) => projectView(group, meta).archived).map((group) => group.id));
    const q = (query.get("q") ?? "").trim();
    const items: LanSession[] = [];
    for (const session of sessions) {
      const projectId = projectOf(session, index);
      if (projectId === undefined) continue;
      if (!everywhere && projectId !== (wantTemporary ? null : requested)) continue;
      if (everywhere && !archivedOnly && projectId !== null && archivedProjects.has(projectId)) continue;
      const view = sessionView(
        session, projectId, meta, projectId === null ? null : labels.get(projectId) ?? null,
        projectId !== null && archivedProjects.has(projectId),
      );
      if (view.archived === archivedOnly && matches(view.title, q)) items.push(view);
    }
    items.sort(everywhere
      ? (a, b) => Number(b.status === "running") - Number(a.status === "running") || b.updatedAt.localeCompare(a.updatedAt)
      : (a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
    return page(items, query.get("cursor"));
  }

  function projectMessage(message: HostMessage): LanMessage | null {
    if (message.parentToolCallId) return null;
    const text = typeof message.content === "string" ? message.content : "";
    if (message.role === "user" || message.role === "assistant") {
      const attachments = projectLanAttachments(message.attachments);
      return { id: message.id, role: message.role, text: clip(text, MAX_TEXT), ...(attachments.length ? { attachments } : {}) };
    }
    if (message.role === "tool") {
      const label = message.toolName ? `${message.toolName}` : "";
      return { id: message.id, role: "tool", text: clip(label, MAX_TOOL_TEXT) };
    }
    return null;
  }

  async function history(sessionId: string, cursor: string | null): Promise<LanPage<LanMessage>> {
    const before = cursor === null ? undefined : Number.parseInt(cursor, 10);
    if (before !== undefined && (!Number.isInteger(before) || before < 0)) throw new LanError(400, "INVALID_ARGUMENT");
    const result = await host().call<{ session?: HostDetail | null }>("session.get", {
      id: sessionId,
      messageLimit: HISTORY_PAGE,
      contentLimit: MAX_TEXT,
      ...(before !== undefined ? { messageBefore: before } : {}),
    });
    const detail = result.session;
    if (!detail) throw new LanError(404, "NOT_FOUND");
    const items = (detail.messages ?? []).map(projectMessage).filter((m): m is LanMessage => m !== null);
    const start = detail.messageStart ?? 0;
    return { items, nextCursor: detail.hasMoreBefore && start > 0 ? String(start) : null };
  }

  async function conversation(request: LanViewer, sessionId: string): Promise<LanConversation> {
    const local = await requireLocalSession(sessionId);
    const { session, view } = local;
    const runtime = deps.getBridge();
    const [messages, pending] = await Promise.all([
      history(sessionId, null),
      runtime?.pendingInteractiveRequests(sessionId).catch(() => ({ asks: [], permissions: [] })) ??
        Promise.resolve({ asks: [], permissions: [] }),
    ]);
    const waiting = pending.permissions.length ? "approval" : pending.asks.length ? "input" : null;
    const queue = (deps.getBridge()?.queue.list(sessionId) ?? []).map((entry) => {
      const attachments = projectLanAttachments(entry.attachments);
      return { id: entry.id, text: clip(entry.content, 2000), ...(attachments.length ? { attachments } : {}) };
    });
    return {
      session: { ...view, status: waiting ? "waiting" : view.status },
      messages,
      liveText: live.get(sessionId) ?? null,
      activeTurnId: deps.activeTurns.get(sessionId) ?? null,
      waiting,
      toolApproval: runtime === deps.getBridge() ? toolApprovalFor(request, local, runtime, pending.permissions) : null,
      queue,
      modelLabel: session.modelId ?? null,
      canSelectModel: !writableAgentRestriction(local),
      ...(writableAgentRestriction(local) ? {} : { thinking: (await thinkingFor(local))?.view ?? null }),
      ...(writableAgentRestriction(local) ? {} : { attachmentLimits: LAN_ATTACHMENT_LIMITS }),
    };
  }
  type LocalSession = Awaited<ReturnType<typeof requireLocalSession>>;

  /** The session or its parent project is archived in the current record. */
  function archivedNow({ session, group }: LocalSession): boolean {
    const meta = deps.organization.read();
    if (meta.sessionMeta[session.id]?.archived === true) return true;
    return group !== undefined && projectView(group, meta).archived;
  }

  /** Running, waiting, queued, or a send still being admitted. */
  function sessionBusy(sessionId: string): boolean {
    return deps.activeTurns.has(sessionId) || (admitting.get(sessionId) ?? 0) > 0 ||
      (deps.getBridge()?.queue.list(sessionId).length ?? 0) > 0;
  }
  function writableAgentRestriction({ session, view, projectArchived }: LocalSession) {
    if (view.readOnly || session.remoteWorkspace || session.scheduledRun ||
      (session.providerId && trustedExtensionAgentKeyFromProviderId(session.providerId))) return "READ_ONLY";
    if (view.archived || projectArchived) return "ARCHIVED";
    return null;
  }

  function toolApprovalFor(
    request: LanViewer, local: LocalSession, runtime: LanBridge | null,
    pending: readonly ToolPermissionRequest[], requestId?: string,
  ) {
    if (!pending.length || !request.canApproveTools() || writableAgentRestriction(local) || archivedNow(local)) return null;
    const sessionId = local.session.id;
    const turnId = runtime?.agentHost.activeRuntimeTurnId(sessionId, lanSubject(request.deviceId));
    return turnId && deps.isTurnDispatchable(sessionId, turnId)
      ? findLanToolApproval(pending, sessionId, turnId, requestId) : null;
  }

  async function resolveToolApproval(request: LanRequest, sessionId: string, requestId: string) {
    const { turnId, decision } = parseLanToolDecision(requestId, request.body);
    if (!request.canApproveTools()) throw new LanError(403, "TOOL_APPROVAL_DISABLED");
    const currentHost = host();
    const runtime = bridge();
    const local = await requireLocalSession(sessionId);
    const { permissions } = await runtime.pendingInteractiveRequests(sessionId);
    // Nothing awaits between the last authorization check and the existing
    // resolver. The Host removes the immutable request id atomically; a
    // competing Desktop answer or cancellation cannot be applied twice.
    if (!request.canApproveTools()) throw new LanError(403, "TOOL_APPROVAL_DISABLED");
    if (currentHost !== deps.getHost() || runtime !== deps.getBridge() ||
      toolApprovalFor(request, local, runtime, permissions, requestId)?.turnId !== turnId) {
      throw new LanError(409, "TOOL_APPROVAL_STALE");
    }
    try {
      await deps.invoke(deps.channels.toolResolvePermission, [{ requestId, decision }]);
      deps.notifyDesktop(sessionId, "lan.webui.approval");
      return { ok: true };
    } catch (error) {
      if ((error as { errorCode?: unknown })?.errorCode === "NOT_FOUND") throw new LanError(409, "TOOL_APPROVAL_STALE");
      throw error;
    } finally {
      emitSoon(sessionId);
    }
  }

  function modelPrecondition({ session }: LocalSession) {
    return {
      projectPath: session.projectPath ?? null,
      providerId: session.providerId ?? null,
      modelId: session.modelId ?? null,
    };
  }

  async function requireModelSession(sessionId: string) {
    const local = await requireLocalSession(sessionId);
    const denied = writableAgentRestriction(local);
    if (denied) throw new LanError(409, denied);
    return { ...local, modelRevision: revision(sessionId, local.view.projectId, modelPrecondition(local)) };
  }

  async function listSessionModels(sessionId: string): Promise<LanModelCatalog> {
    const local = await requireModelSession(sessionId);
    const items = await readLanModelOptions(host(), deps.readCachedModels);
    const activeModelId = local.session.modelId;
    const selected = activeModelId && items.find(({ providerId, modelId }) =>
      providerId === local.session.providerId && modelWireIdsEqual(modelId, activeModelId));
    return { items, selected: selected ? { providerId: selected.providerId, modelId: selected.modelId } : null, revision: local.modelRevision };
  }

  /** Configuration waits for the running, waiting and queued work to finish. */
  function assertIdle(runtime: LanBridge, pending: PendingInteractiveRequests, sessionId: string, busy: string) {
    if (pending.asks.length || pending.permissions.length || deps.activeTurns.has(sessionId) ||
      runtime.queue.list(sessionId).length) throw new LanError(409, busy);
  }

  /** Host refusals of a guarded `session.configure`, in browser terms. */
  function configureError(error: unknown, busy: string): unknown {
    const code = (error as { errorCode?: unknown })?.errorCode;
    if (code === "CONFLICT") return new LanError(409, "CONFLICT");
    if (code === "NOT_FOUND") return new LanError(404, "NOT_FOUND");
    return code === "PLAN_CONFIGURATION_BLOCKED" ? new LanError(409, busy) : error;
  }

  async function setSessionModel(sessionId: string, body: Record<string, unknown>) {
    const { providerId, modelId, revision: expectedRevision } = body;
    if (Object.keys(body).length !== 3 || typeof providerId !== "string" || !providerId ||
      typeof modelId !== "string" || !modelId || typeof expectedRevision !== "string" ||
      !/^[A-Za-z0-9_-]{12}$/.test(expectedRevision)) throw new LanError(400, "INVALID_ARGUMENT");

    const release = await deps.acquireSessionOperation(sessionId);
    try {
      const before = await requireModelSession(sessionId);
      if (expectedRevision !== before.modelRevision) throw new LanError(409, "CONFLICT");
      const options = await readLanModelOptions(host(), deps.readCachedModels, providerId);
      if (!options.some((option) => option.modelId === modelId)) throw new LanError(409, "MODEL_UNAVAILABLE");
      const runtime = bridge();
      const pending = await runtime.pendingInteractiveRequests(sessionId);
      const local = await requireModelSession(sessionId);
      if (expectedRevision !== local.modelRevision) throw new LanError(409, "CONFLICT");
      assertIdle(runtime, pending, sessionId, "MODEL_BUSY");
      // The Host repeats the scope/model comparison under its write lock.
      await deps.invoke(deps.channels.sessionConfigure, [sessionId, {
        mode: "agent", providerId, modelId, expectedAgentModel: modelPrecondition(local),
      }]);
      deps.notifyDesktop();
      emit({ sessionId });
      return { ok: true };
    } catch (error) {
      throw configureError(error, "MODEL_BUSY");
    } finally {
      release();
    }
  }

  /** The next turn's model and reasoning choice; a catalog failure hides the control, not the conversation. */
  async function thinkingFor(local: LocalSession) {
    const target = await deps.readThinkingTarget(local.session).catch((error: unknown) => {
      deps.log("warn", `lan webui reasoning lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    });
    return target && { target, view: lanThinkingView(local.session, target,
      revision("thinking", local.session.id, local.view.projectId, modelPrecondition(local), target.providerId, target.modelId)) };
  }

  async function requireThinkingSession(sessionId: string) {
    const local = await requireModelSession(sessionId);
    const thinking = await thinkingFor(local);
    if (!thinking) throw new LanError(409, "THINKING_UNAVAILABLE");
    return { ...local, thinking };
  }

  async function setSessionThinking(sessionId: string, body: Record<string, unknown>) {
    const { level, revision: expectedRevision } = parseLanThinkingChoice(body);
    const release = await deps.acquireSessionOperation(sessionId);
    try {
      const before = await requireThinkingSession(sessionId);
      if (expectedRevision !== before.thinking.view.revision) throw new LanError(409, "CONFLICT");
      if (!before.thinking.view.levels.includes(level)) throw new LanError(409, "THINKING_UNAVAILABLE");
      const runtime = bridge();
      const pending = await runtime.pendingInteractiveRequests(sessionId);
      const local = await requireThinkingSession(sessionId);
      if (expectedRevision !== local.thinking.view.revision) throw new LanError(409, "CONFLICT");
      assertIdle(runtime, pending, sessionId, "THINKING_BUSY");
      // Pin the resolved model with the level, as Desktop's Composer does; the
      // Host refuses the write if the project or model moved meanwhile.
      const { providerId, modelId } = local.thinking.target;
      await deps.invoke(deps.channels.sessionConfigure, [sessionId, {
        mode: "agent", providerId, modelId, thinkingLevel: level, expectedAgentModel: modelPrecondition(local),
      }]);
      deps.notifyDesktop();
      emit({ sessionId });
      return { ok: true };
    } catch (error) {
      throw configureError(error, "THINKING_BUSY");
    } finally {
      release();
    }
  }

  async function createSession(body: Record<string, unknown>) {
    const projectId = body.projectId === null ? null : stringField(body, "projectId");
    if (projectId === undefined) throw new LanError(400, "INVALID_ARGUMENT");
    let path: string | undefined;
    if (projectId !== null) path = await projectPath(projectId);
    const created = (await deps.invoke(deps.channels.sessionCreate, [path ? { projectPath: path } : {}])) as {
      session?: { id?: string } | null;
    };
    const id = created?.session?.id;
    if (!id) throw new LanError(500, "FAILED");
    deps.notifyDesktop();
    emit({});
    return { id };
  }

  async function organizeProject(projectId: string, body: Record<string, unknown>) {
    const [field, value] = oneOrganizeField(body);
    const { group, list, view } = await requireLocalProject(projectId);
    if (body.revision !== view.revision) throw new LanError(409, "CONFLICT");
    if (field === "archived" && value === true) {
      const index = rootIndex(list);
      const busy = (await hostSessions()).some(
        (session) => projectOf(session, index) === group.id && sessionBusy(session.id),
      );
      // Checked and written without an intervening await, so a send either
      // sees this archive or is already counted as busy here.
      if (busy) throw new LanError(409, "BUSY");
    }
    if (field === "name") {
      await deps.invoke(deps.channels.projectGroupRename, [{ groupId: group.id, name: value }]);
    }
    deps.organization.patch({ kind: "project", key: group.primaryPath, patch: { [field]: value } });
    deps.notifyDesktop();
    emit({});
    return { ok: true };
  }

  async function organizeSession(sessionId: string, body: Record<string, unknown>) {
    const [field, value] = oneOrganizeField(body);
    const { view } = await requireLocalSession(sessionId);
    if (body.revision !== view.revision) throw new LanError(409, "CONFLICT");
    if (field === "archived" && value === true && sessionBusy(sessionId)) throw new LanError(409, "BUSY");
    if (field === "name") {
      await deps.invoke(deps.channels.sessionRename, [sessionId, value]);
      deps.organization.patch({ kind: "session", key: sessionId, patch: { manualTitle: true } });
    } else {
      deps.organization.patch({ kind: "session", key: sessionId, patch: { [field]: value } });
    }
    deps.notifyDesktop(sessionId);
    emit({ sessionId });
    return { ok: true };
  }

  async function sendTurn(request: LanRequest, sessionId: string, key: string | null) {
    const { deviceId, body, files } = request;
    const text = stringField(body, "text")?.trim() ?? "";
    if ((!text && !files?.length) || body.attachments !== undefined || (files && (!key || !UPLOAD_MESSAGE_ID.test(key)))) {
      throw new LanError(400, "INVALID_ARGUMENT");
    }
    if (Buffer.byteLength(text) > MAX_PROMPT) throw new LanError(413, "PAYLOAD_TOO_LARGE");
    const local = await requireLocalSession(sessionId);
    if (local.view.readOnly) throw new LanError(409, "READ_ONLY");
    const restriction = writableAgentRestriction(local);
    if (files && restriction) throw new LanError(409, restriction);
    // Re-read the organization record in the same synchronous step that
    // counts this send as admitting: a concurrent web archive then either
    // wins (and is seen here) or finds this session busy.
    if (archivedNow(local)) throw new LanError(409, "ARCHIVED");
    const principal: Principal = { subject: lanSubject(deviceId), roles: ["viewer", "controller"], pairedDevice: false };
    admitting.set(sessionId, (admitting.get(sessionId) ?? 0) + 1);
    let batch: LanAttachmentBatch | undefined;
    let dispatched = false;
    try {
      const runtime = bridge();
      if (files) {
        const currentHost = host();
        request.requireActive();
        batch = await saveLanAttachmentBatch(deps.dataDir, sessionId, files, (message) => deps.log("warn", message));
        const refreshed = await requireLocalSession(sessionId);
        const denied = writableAgentRestriction(refreshed);
        if (denied) throw new LanError(409, denied);
        if (refreshed.view.projectId !== local.view.projectId || refreshed.session.projectPath !== local.session.projectPath ||
          currentHost !== deps.getHost() || runtime !== deps.getBridge()) throw new LanError(409, "CONFLICT");
      }
      request.requireActive();
      dispatched = true;
      // Marked before admission: a turn can end before its start call returns.
      // A refused send at most re-reads once more at the session's next end.
      webTurnSessions.add(sessionId);
      const result = await runtime.agentHost.startTurn(principal, {
        ...(restriction ? {} : { [TRUSTED_LAN_WEBUI_TURN]: true }),
        sessionId,
        admission: body.queue === true ? "queue" : "reject_if_busy",
        ...(key ? { idempotencyKey: batch ? `lan:${deviceId}:${sessionId}:${key}` : `lan:${deviceId}:${key}` } : {}),
        input: { text, ...(batch && key ? { attachments: batch.attachments, userMessageId: key } : {}) },
        context: { requestId: `lan-${Date.now().toString(36)}` },
      });
      deps.notifyDesktop(sessionId);
      emitSoon(sessionId);
      return { id: result.turn.id };
    } catch (error) {
      const failure = error as { code?: unknown; errorCode?: unknown } | null;
      const code = failure?.code ?? failure?.errorCode;
      // A late runtime failure may follow a persisted user message. Keep its
      // files unless we know the turn never took ownership of the snapshot.
      if (batch && (!dispatched || code === "AGENT_BUSY" || code === "FORBIDDEN" || code === "AGENT_UNAVAILABLE" ||
        code === PERMISSION_CEILING_UNAVAILABLE || code === "MODEL_NOT_CONFIGURED" || code === "IDEMPOTENCY_CONFLICT")) await batch.discard();
      if (error instanceof LanError) throw error;
      if (files && !dispatched) deps.log("warn", "lan webui could not prepare an attachment upload");
      if (code === "MODEL_NOT_CONFIGURED") throw new LanError(409, "MODEL_NOT_CONFIGURED");
      if (code === "IDEMPOTENCY_CONFLICT") throw new LanError(409, "CONFLICT");
      if (code === "AGENT_BUSY") throw new LanError(409, "BUSY");
      if (code === "FORBIDDEN") throw new LanError(403, "FORBIDDEN");
      if (code === "AGENT_UNAVAILABLE") throw new LanError(503, "DESKTOP_UNAVAILABLE");
      // Refuse the send if the Host could not record the turn's ceiling.
      if (code === PERMISSION_CEILING_UNAVAILABLE) throw new LanError(503, "PERMISSION_CEILING_UNAVAILABLE");
      throw new LanError(500, "FAILED");
    } finally {
      const pending = (admitting.get(sessionId) ?? 1) - 1;
      if (pending > 0) admitting.set(sessionId, pending);
      else admitting.delete(sessionId);
    }
  }

  /** Where a new session of a catalog project runs. */
  async function projectPath(projectId: string): Promise<string> {
    const { group, view } = await requireLocalProject(projectId);
    if (view.archived) throw new LanError(409, "ARCHIVED");
    return group.primaryPath;
  }

  /** Counts a remote send as busy from its archive check until it is admitted. */
  async function admitTurn(sessionId: string): Promise<() => void> {
    // The Agent Host decides whether the session exists; this list omits sessions outside every project.
    const local = await requireLocalSession(sessionId).catch((error: unknown) => {
      if (error instanceof LanError && error.code === "NOT_FOUND") return null;
      throw error;
    });
    if (local && archivedNow(local)) throw new LanError(409, "ARCHIVED");
    admitting.set(sessionId, (admitting.get(sessionId) ?? 0) + 1);
    return () => {
      const pending = (admitting.get(sessionId) ?? 1) - 1;
      if (pending > 0) admitting.set(sessionId, pending);
      else admitting.delete(sessionId);
    };
  }

  const listQuery = ({ query, archived, cursor }: { query?: string; archived?: boolean; cursor?: string }, projectId?: string) =>
    new URLSearchParams({
      q: query ?? "", ...(archived ? { archived: "1" } : {}), ...(cursor ? { cursor } : {}), ...(projectId ? { projectId } : {}),
    });

  /** The same views and rules over RACP. Subjects are `lan:` device ids. */
  const catalog: RacpCatalogAccess = {
    "project/catalog": (input) => listProjects(listQuery(input)),
    "project/organize": ({ projectId, ...body }) => organizeProject(projectId, body),
    "session/catalog": ({ projectId, ...input }) => listSessions(listQuery(input, projectId)),
    "session/organize": ({ sessionId, ...body }) => organizeSession(sessionId, body),
    "session/conversation": async ({ sessionId }, principal) => {
      const view = await conversation({
        deviceId: principal.subject.slice(lanSubject("").length), canApproveTools: () => mayApprove(principal.roles),
      }, sessionId);
      // Stop addresses the Agent Host's turn, which may differ from the runtime's.
      return { ...view, activeTurnId: view.activeTurnId && (deps.getBridge()?.agentHost.activeTurnId(sessionId) ?? view.activeTurnId) };
    },
    "session/transcript": async ({ sessionId, cursor }) => {
      await requireLocalSession(sessionId);
      return history(sessionId, cursor);
    },
    "session/models": ({ sessionId }) => listSessionModels(sessionId),
    "session/selectModel": ({ sessionId, ...body }) => setSessionModel(sessionId, body),
    "session/selectThinking": ({ sessionId, ...body }) => setSessionThinking(sessionId, body),
    "session/context": async ({ sessionId }) => {
      await requireLocalSession(sessionId);
      return readLanSessionContext(host(), sessionId);
    },
  };

  async function interrupt(turnId: string, body: Record<string, unknown>) {
    const sessionId = stringField(body, "sessionId") ?? "";
    await requireLocalSession(sessionId);
    if (deps.activeTurns.get(sessionId) !== turnId) return { ok: true, stopped: false };
    await deps.invoke(deps.channels.agentAbort, [{ sessionId, turnId }]);
    emitSoon(sessionId);
    return { ok: true, stopped: true };
  }

  async function cancel(turnId: string, body: Record<string, unknown>) {
    const sessionId = stringField(body, "sessionId") ?? "";
    await requireLocalSession(sessionId);
    const queue = bridge().queue;
    if (!queue.list(sessionId).some((entry) => entry.id === turnId)) return { ok: true, canceled: false };
    await queue.remove(turnId);
    emitSoon(sessionId);
    return { ok: true, canceled: true };
  }

  return {
    catalog,
    admitTurn,
    projectPath,
    async handle(request: LanRequest, key: string | null): Promise<unknown> {
      const { method, path, query, body } = request;
      const parts = path.split("/").filter(Boolean).map(decodeURIComponent); // ["v1", ...]
      const [, resource, id, sub, target] = parts;
      if (method === "GET") {
        if (resource === "projects" && !id) return listProjects(query);
        if (resource === "sessions" && !id) return listSessions(query);
        if (resource === "sessions" && id && !sub) return conversation(request, id);
        if (resource === "sessions" && id && sub === "models" && parts.length === 4) return listSessionModels(id);
        if (resource === "sessions" && id && sub === "context" && parts.length === 4) {
          await requireLocalSession(id);
          return readLanSessionContext(host(), id);
        }
        if (resource === "sessions" && id && sub === "history") {
          await requireLocalSession(id);
          return history(id, query.get("cursor"));
        }
      } else {
        if (resource === "sessions" && !id) return createSession(body);
        if (resource === "projects" && id && sub === "organize") return organizeProject(id, body);
        if (resource === "sessions" && id && sub === "organize") return organizeSession(id, body);
        if (resource === "sessions" && id && sub === "turns") return sendTurn(request, id, key);
        if (resource === "sessions" && id && sub === "model" && parts.length === 4) return setSessionModel(id, body);
        if (resource === "sessions" && id && sub === "thinking" && parts.length === 4) return setSessionThinking(id, body);
        if (resource === "sessions" && id && sub === "tool-approvals" && target && parts.length === 5) return resolveToolApproval(request, id, target);
        if (resource === "turns" && id?.endsWith(":interrupt")) return interrupt(id.slice(0, -10), body);
        if (resource === "turns" && id?.endsWith(":cancel")) return cancel(id.slice(0, -7), body);
      }
      throw new LanError(404, "NOT_FOUND");
    },

    /** Session-scoped change notifications; the listener filters out non-local ids. */
    subscribe(listener: (change: LanChange) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Whether a change for `sessionId` belongs to a visible local session. */
    async mayReveal(sessionId: string): Promise<boolean> {
      try {
        await requireLocalSession(sessionId);
        return true;
      } catch {
        return false;
      }
    },

    /** Catalog changes made on Desktop (or by another device). */
    catalogChanged(): void {
      emit({});
    },

    invalidateSession(sessionId: string): void {
      emitSoon(sessionId);
    },

    ingest(envelope: AgentEventEnvelope): void {
      if (envelope.parentToolCallId) return;
      const { sessionId, event } = envelope;
      switch (event.type) {
        case "message_start":
          if (event.message.role === "assistant") live.set(sessionId, "");
          break;
        case "message_update": {
          if (event.message.role !== "assistant") break;
          if (event.stream === "delta") {
            const base = event.resetText ? "" : live.get(sessionId) ?? "";
            live.set(sessionId, clip(base + (event.deltaText ?? ""), MAX_TEXT));
          } else {
            live.set(sessionId, clip(event.message.content ?? "", MAX_TEXT));
          }
          break;
        }
        case "message_end":
          live.delete(sessionId);
          break;
        case "agent_end":
          live.delete(sessionId);
          if (webTurnSessions.has(sessionId)) {
            if (!hasQueuedTurns(sessionId)) webTurnSessions.delete(sessionId);
            deps.notifyDesktop(sessionId);
          }
          break;
        case "tool_start":
        case "tool_end":
        case "tool_permission_request":
        case "asktool_request":
        case "agent_start":
        case "status":
        case "user_message_persisted":
          break;
        default:
          return;
      }
      emitSoon(sessionId);
    },

    dispose(): void {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      listeners.clear();
      live.clear();
      webTurnSessions.clear();
    },
  };
}

export type LanWorkspace = ReturnType<typeof createLanWorkspace>;
