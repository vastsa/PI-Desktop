import { createHash } from "node:crypto";
import type { AgentHost, Principal } from "@pi-desktop/agent-host";
import type { RacpParams, RacpResult, SessionSearchPage } from "@pi-desktop/shared";
import {
  LAN_ATTACHMENT_LIMITS,
  LAN_TEMPORARY_PROJECT,
  isTaskSlotOccupied,
  mayApprove,
  modelWireIdsEqual,
  trustedExtensionAgentKeyFromProviderId,
  type AgentEventEnvelope,
  type AgentPromptAttachment,
  type ExpertConfirmationRequest,
  type LanConversation,
  type LanMessage,
  type LanModelCatalog,
  type LanPage,
  type LanProject,
  type LanSession,
  type SessionTaskSlot,
  type SessionThinkingLevel,
  type ProjectGroupRecord,
  type PendingInteractiveRequests,
  type PlanProposal,
  type RacpApprovalRequest,
} from "@pi-desktop/shared";
import { readLanSessionContext } from "./context.js";
import { projectGeneratedImages, projectLanAttachments } from "./attachments.js";
import { readLanModelOptions, type ReadCachedModels } from "./models.js";
import { lanThinkingView, parseLanThinkingChoice, type ReadThinkingTarget } from "./thinking.js";
import { normalizeProjectKey, type LanMeta, type LanOrganizationStore } from "./organization.js";
import { LanError } from "./error.js";
import { inputRequest, proposalView, toolApproval, toolSummary } from "./tool-approvals.js";

export type LanHost = { call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> };
export type LanBridge = {
  agentHost: Pick<AgentHost, "activeTurnId" | "pendingApprovals">;
  queue: {
    list(sessionId: string): Array<{ id: string; content: string; attachments?: AgentPromptAttachment[] }>;
  };
  pendingInteractiveRequests(sessionId: string): Promise<PendingInteractiveRequests>;
};
type HeldSessionConfig = {
  mode: "agent";
  providerId: string;
  modelId: string;
  thinkingLevel?: SessionThinkingLevel;
  expectedAgentModel: { projectPath: string | null; providerId: string | null; modelId: string | null };
};
export type LanWorkspaceDeps = {
  log(level: "warn", message: string): void;
  getHost(): LanHost | null;
  getBridge(): LanBridge | null;
  invoke(channel: string, args: unknown[]): Promise<unknown>;
  channels: { sessionRename: string; projectGroupRename: string };
  /** Not reentrant: nothing called while holding it may acquire it again. */
  acquireSessionOperation(sessionId: string): Promise<() => void>;
  /** Saves the configuration; the caller holds the session operation. */
  configureHeldSession(sessionId: string, config: HeldSessionConfig): Promise<unknown>;
  readCachedModels: ReadCachedModels;
  readThinkingTarget: ReadThinkingTarget;
  activeTurns: ReadonlyMap<string, string>;
  organization: LanOrganizationStore;
  /** Refresh Desktop state without navigating. */
  notifyDesktop(sessionId?: string): void;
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
  worktree?: { branch?: string } | null;
  remoteWorkspace?: unknown;
  expert?: unknown;
  task?: SessionTaskSlot;
  updatedAt?: string;
};
type HostMessage = { id: string; role: string; content?: unknown; toolName?: string; toolArgs?: unknown; toolResult?: unknown; toolStatus?: string; parentToolCallId?: string; attachments?: unknown };
type HostDetail = HostSession & { messages?: HostMessage[]; messageStart?: number; hasMoreBefore?: boolean };

const PAGE = 50;
const SEARCH_PAGE = 30;
const HISTORY_PAGE = 50;
const MAX_TEXT = 64 * 1024;
const MAX_TOOL_TEXT = 600;
const MAX_NAME = 120;

const revision = (...parts: unknown[]) =>
  createHash("sha1").update(JSON.stringify(parts)).digest("base64url").slice(0, 12);
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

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

type CatalogQuery = { query?: string; archived?: boolean; cursor?: string };
/** The device a view is made for. */
type LanViewer = { mayDecide: boolean; mayAnswer: boolean };

type CatalogOperation = "project/catalog" | "project/organize" | "session/catalog" | "session/search" | "session/organize" | "session/conversation"
  | "session/transcript" | "session/models" | "session/selectModel" | "session/selectThinking" | "session/context";
type SessionCatalogOperations = { [K in CatalogOperation]: (input: RacpParams<K>, principal: Principal) => Promise<RacpResult<K>> };

/**
 * Projects, conversations and their choices as every remote view shows them.
 * Desktop and aiuo-host both offer it over their own host-core and Agent Host.
 */
export function createLanWorkspace(deps: LanWorkspaceDeps) {
  const live = new Map<string, string>();
  /** Sends past their archive check whose turn the Agent Host has not yet admitted. */
  const admitting = new Map<string, number>();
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

  /** What sets the session apart from an ordinary Agent conversation, if anything. */
  function sessionMode({ expert, task, mode }: HostSession): LanSession["mode"] {
    if (expert) return "expert";
    if (task && task.kind !== "none" && isTaskSlotOccupied(task)) return task.kind;
    return mode === "ptc" || mode === "plan" || mode === "goal" ? mode : undefined;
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
    const mode = sessionMode(session);
    return {
      id: session.id,
      projectId,
      title,
      pinned,
      archived,
      revision: revision(title, pinned, archived),
      readOnly: session.source !== undefined && session.source !== "desktop",
      ...(mode ? { mode } : {}),
      status: running ? "running" : "idle",
      updatedAt: session.updatedAt ?? "",
      projectLabel,
      // The parent's flag, never folded into the session's own archive state.
      projectArchived,
      ...(session.worktree?.branch ? { isolated: true } : {}),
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

  function page<T>(items: T[], cursor?: string): LanPage<T> {
    const start = Math.max(0, Number.parseInt(cursor ?? "0", 10) || 0);
    const slice = items.slice(start, start + PAGE);
    return { items: slice, nextCursor: start + PAGE < items.length ? String(start + PAGE) : null };
  }

  const matches = (text: string, query: string) => !query || text.toLowerCase().includes(query.toLowerCase());

  async function listProjects({ query = "", archived: archivedOnly = false, cursor }: CatalogQuery): Promise<LanPage<LanProject>> {
    const meta = deps.organization.read();
    const q = query.trim();
    const list = distinctViews(await groups(), meta)
      .filter(({ view }) => view.archived === archivedOnly && matches(view.label, q))
      .sort((a, b) => Number(b.view.pinned) - Number(a.view.pinned) || b.group.lastOpenedAt - a.group.lastOpenedAt)
      .map(({ view }) => view);
    return page(list, cursor);
  }

  /**
   * Sessions of one project, of the Temporary scope, or — without a
   * `projectId` — of every visible scope, most recent first with running work
   * lifted to the top. The all-scope list leaves out sessions of archived
   * projects unless archived items are requested.
   */
  async function listSessions({ query = "", archived: archivedOnly = false, cursor, projectId: requested }: CatalogQuery & { projectId?: string }): Promise<LanPage<LanSession>> {
    const everywhere = requested === undefined;
    const wantTemporary = requested === LAN_TEMPORARY_PROJECT;
    const [list, sessions] = await Promise.all([groups(), hostSessions()]);
    if (!everywhere && !wantTemporary && !list.some((group) => group.id === requested)) throw new LanError(404, "NOT_FOUND");
    const index = rootIndex(list);
    const meta = deps.organization.read();
    const labels = projectLabels(list, meta);
    const archivedProjects = new Set(list.filter((group) => projectView(group, meta).archived).map((group) => group.id));
    const q = query.trim();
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
    return page(items, cursor);
  }

  /** Full text; hits outside the visible catalog are left out, so a page may be short. */
  async function searchSessions(query: string, cursor?: string) {
    const offset = Math.max(0, Number.parseInt(cursor ?? "0", 10) || 0);
    const [list, sessions, found] = await Promise.all([
      groups(), hostSessions(), host().call<SessionSearchPage>("search.sessions", { query, offset, limit: SEARCH_PAGE }),
    ]);
    const index = rootIndex(list);
    const meta = deps.organization.read();
    const labels = projectLabels(list, meta);
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const items = found.hits.flatMap((hit) => {
      const session = byId.get(hit.session.id);
      const projectId = session && projectOf(session, index);
      if (!session || projectId === undefined) return [];
      const group = list.find((candidate) => candidate.id === projectId);
      return [{
        session: sessionView(session, projectId, meta, projectId === null ? null : labels.get(projectId) ?? null, group !== undefined && projectView(group, meta).archived),
        matches: hit.matches.map(({ messageId, role, snippet }) => ({ messageId, role, snippet: clip(snippet, 400) })),
      }];
    });
    return { items, nextCursor: found.nextOffset === null ? null : String(found.nextOffset) };
  }

  function projectMessage(message: HostMessage, root?: string | null): LanMessage | null {
    if (message.parentToolCallId) return null;
    const text = typeof message.content === "string" ? message.content : "";
    if (message.role === "user" || message.role === "assistant") {
      const attachments = projectLanAttachments(message.attachments);
      return { id: message.id, role: message.role, text: clip(text, MAX_TEXT), ...(attachments.length ? { attachments } : {}) };
    }
    if (message.role === "tool") {
      const label = message.toolName ? `${message.toolName}` : "";
      const summary = toolSummary(message.toolArgs, root);
      const attachments = projectGeneratedImages(message.toolName, message.toolResult, message.content);
      return {
        id: message.id, role: "tool", text: clip(label, MAX_TOOL_TEXT),
        ...(summary ? { summary } : {}), ...(message.toolStatus === "error" ? { failed: true } : {}),
        ...(attachments.length ? { attachments } : {}),
      };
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
    const items = (detail.messages ?? []).map((message) => projectMessage(message, detail.projectPath)).filter((m): m is LanMessage => m !== null);
    const start = detail.messageStart ?? 0;
    return { items, nextCursor: detail.hasMoreBefore && start > 0 ? String(start) : null };
  }

  async function conversation(viewer: LanViewer, sessionId: string): Promise<LanConversation> {
    const local = await requireLocalSession(sessionId);
    const { session, view } = local;
    const runtime = deps.getBridge();
    const [messages, pending] = await Promise.all([
      history(sessionId, null),
      runtime?.pendingInteractiveRequests(sessionId).catch(() => ({ asks: [], permissions: [] })) ??
        Promise.resolve({ asks: [], permissions: [] }),
    ]);
    const approvals = runtime?.agentHost.pendingApprovals(sessionId) ?? [];
    const contract = approvals.find(({ kind }) => kind !== "tool");
    const confirmation = view.mode === "expert" ? await confirmationFor(sessionId) : null;
    const waiting = pending.permissions.length || contract || confirmation ? "approval" : pending.asks.length ? "input" : null;
    // An archived conversation is restored before anything in it goes on.
    const closed = view.readOnly || archivedNow(local);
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
      toolApproval: viewer.mayDecide && !closed ? toolApproval(pending.permissions, new Set(approvals.map(({ id }) => id))) : null,
      input: viewer.mayAnswer && !closed ? inputRequest(pending.asks) : null,
      proposal: viewer.mayDecide && !closed && contract ? await proposalFor(sessionId, contract) : null,
      confirmation: viewer.mayDecide && !closed ? confirmation : null,
      queue,
      modelLabel: session.modelId ?? null,
      canSelectModel: !writableAgentRestriction(local),
      ...(writableAgentRestriction(local) ? {} : { thinking: (await thinkingFor(local))?.view ?? null }),
      ...(closed || extensionAgent(session) ? {} : { attachmentLimits: LAN_ATTACHMENT_LIMITS }),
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
  const extensionAgent = ({ providerId }: HostSession) => Boolean(providerId && trustedExtensionAgentKeyFromProviderId(providerId));
  /** Why the model and reasoning cannot be changed from here. */
  function writableAgentRestriction({ session, view, projectArchived }: LocalSession) {
    if (view.readOnly || view.mode || session.remoteWorkspace || session.scheduledRun || extensionAgent(session)) return "READ_ONLY";
    if (view.archived || projectArchived) return "ARCHIVED";
    return null;
  }

  /** An expert may ask for its result to be confirmed before the turn ends. */
  async function confirmationFor(sessionId: string): Promise<LanConversation["confirmation"]> {
    const { confirmations = [] } = await host().call<{ confirmations?: ExpertConfirmationRequest[] }>("experts.confirmations.list", { sessionId, statuses: ["pending"] });
    const [asked] = confirmations;
    if (!asked) return null;
    const { confirmationId, title, summary, expertLabel, actions } = asked;
    return { confirmationId, sessionId, title, summary, expertLabel, actions };
  }

  /** The Plan or Goal text lives in the Host's pending proposal, not in the approval. */
  async function proposalFor(sessionId: string, approval: RacpApprovalRequest) {
    const { plans = [] } = await host().call<{ plans?: PlanProposal[] }>("plans.pending", { sessionId });
    const proposal = plans.find(({ id }) => id === approval.id);
    return proposal ? proposalView(approval, proposal) : null;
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
      await deps.configureHeldSession(sessionId, {
        mode: "agent", providerId, modelId, expectedAgentModel: modelPrecondition(local),
      });
      deps.notifyDesktop();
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
      await deps.configureHeldSession(sessionId, {
        mode: "agent", providerId, modelId, thinkingLevel: level, expectedAgentModel: modelPrecondition(local),
      });
      deps.notifyDesktop();
      return { ok: true };
    } catch (error) {
      throw configureError(error, "THINKING_BUSY");
    } finally {
      release();
    }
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
    return { ok: true };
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

  /** The page's views over RACP. Subjects are `lan:` device ids. */
  const catalog: SessionCatalogOperations = {
    "project/catalog": (input) => listProjects(input),
    "project/organize": ({ projectId, ...body }) => organizeProject(projectId, body),
    "session/catalog": (input) => listSessions(input),
    "session/search": ({ query, cursor }) => searchSessions(query, cursor),
    "session/organize": ({ sessionId, ...body }) => organizeSession(sessionId, body),
    "session/conversation": async ({ sessionId }, principal) => {
      const owner = principal.roles.includes("owner");
      const view = await conversation({ mayDecide: mayApprove(principal.roles), mayAnswer: owner || principal.roles.includes("controller") }, sessionId);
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

  return {
    catalog,
    admitTurn,
    projectPath,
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
          break;
        default:
          break;
      }
    },

    dispose(): void {
      live.clear();
    },
  };
}

export type LanWorkspace = ReturnType<typeof createLanWorkspace>;
