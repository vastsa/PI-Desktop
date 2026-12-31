/** Turns Desktop's own activity into RACP Host events, so remote views follow the computer. */
import type { AgentHost, SessionSummary } from "@pi-desktop/agent-host";
import { IPC } from "@pi-desktop/shared";
import { HOST_EVENT_TOPICS } from "@pi-desktop/shared/racp-parity";

const SETTLE_MS = 150;
const PROGRESS_GAP_MS = 300;
const PROGRESS_CHANNELS = new Set<string>([IPC.event.pluginInstallProgress, IPC.event.updatesState, IPC.event.configSyncProgress]);
const topics = new Map<string, string>(
  Object.entries(HOST_EVENT_TOPICS).flatMap(([name, topic]) => (topic ? [[IPC.event[name as keyof typeof IPC.event], topic] as const] : [])),
);
/** Handlers whose effect only the calling renderer knows about. */
const TOPIC_OF_CHANNEL = new Map<string, string>([
  ...[IPC.invoke.settingsSet, IPC.invoke.secretsSet, IPC.invoke.secretsDelete].map((channel) => [channel, "setting"] as const),
  ...[
    IPC.invoke.providersCreate, IPC.invoke.providersUpdate, IPC.invoke.providersDelete, IPC.invoke.providersReorder, IPC.invoke.providersSetSecret,
    IPC.invoke.providersSetModelContextPercent, IPC.invoke.providersOauthDelete, IPC.invoke.modelConfigImportRun,
  ].map((channel) => [channel, "provider"] as const),
  [IPC.invoke.agentInstructionsSave, "instruction"],
]);
/** Desktop saves names, pins and archives with its sidebar, not in the session list. */
const ORGANIZE_CHANNEL: string = IPC.invoke.sidebarPreferencesSet;
/** Handlers that change the session list without telling the renderer that called them. */
const CATALOG_CHANNELS = new Set<string>([
  IPC.invoke.sessionCreate, IPC.invoke.sessionFork, IPC.invoke.sessionDelete, IPC.invoke.sessionRename, IPC.invoke.sessionDeriveTitle,
  IPC.invoke.sessionConfigure, IPC.invoke.sessionConfigureModel, IPC.invoke.sessionMoveProject, IPC.invoke.sessionImportRun,
]);
const PROJECT_CHANNELS = new Set<string>([
  IPC.invoke.projectOpen, IPC.invoke.projectRemove, IPC.invoke.projectGroupCreate, IPC.invoke.projectGroupRename, IPC.invoke.projectGroupUpdate,
]);

const fingerprint = (session: SessionSummary) => JSON.stringify([
  session.title, session.projectId, session.mode, session.permissionMode, session.planningState, session.updatedAt,
]);

export function createChangeFeed(deps: {
  getAgentHost(): AgentHost | null;
  listSessions(): Promise<SessionSummary[]>;
  warn(message: string, error: unknown): void;
}) {
  let known: Map<string, { summary: SessionSummary; print: string }> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;
  let disposed = false;

  /** Download progress arrives many times a second; one notice covers what gathers meanwhile. */
  const progressTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const publishProgress = (topic: string) => {
    if (progressTimers.has(topic) || disposed) return;
    const pending = setTimeout(() => { progressTimers.delete(topic); publishTopic(topic); }, PROGRESS_GAP_MS);
    pending.unref?.();
    progressTimers.set(topic, pending);
  };
  const publishTopic = (topic: string) => {
    deps.getAgentHost()?.hub.publish({ scope: "host", kind: "host.changed", revision: 0, payload: { topic } });
  };

  async function refresh(): Promise<void> {
    if (running) { again = true; return; }
    running = true;
    try {
      const sessions = await deps.listSessions();
      const agentHost = deps.getAgentHost();
      if (disposed || !agentHost) return;
      const next = new Map(sessions.map((summary) => [summary.id, { summary, print: fingerprint(summary) }]));
      if (known) {
        for (const [id, entry] of next) {
          const before = known.get(id);
          if (!before) agentHost.publishSessionChange("session.created", entry.summary);
          else if (before.print !== entry.print) agentHost.publishSessionChange("session.changed", entry.summary);
        }
        // Deletion has no kind of its own; `archived` removes a row from every client.
        for (const [id, entry] of known) if (!next.has(id)) agentHost.publishSessionChange("session.archived", entry.summary);
      }
      known = next;
    } catch (error) {
      deps.warn("racp session refresh failed", error);
    } finally {
      running = false;
      if (again && !disposed) { again = false; schedule(); }
    }
  }
  function schedule(): void {
    if (timer || disposed) return;
    timer = setTimeout(() => { timer = null; void refresh(); }, SETTLE_MS);
    timer.unref?.();
  }

  return {
    /** Learn the current list, so only later differences are published. */
    start: () => refresh(),
    observeEvent(channel: string): void {
      const topic = topics.get(channel);
      if (topic) (PROGRESS_CHANNELS.has(channel) ? publishProgress : publishTopic)(topic);
      if (channel === IPC.event.sessionsChanged) schedule();
    },
    observeInvoke(channel: string): void {
      const topic = TOPIC_OF_CHANNEL.get(channel);
      if (topic) publishTopic(topic);
      if (CATALOG_CHANNELS.has(channel)) schedule();
      else if (PROJECT_CHANNELS.has(channel)) { publishTopic("project"); schedule(); }
      else if (channel === ORGANIZE_CHANNEL) publishTopic("project");
    },
    dispose(): void {
      disposed = true;
      if (timer) clearTimeout(timer);
      for (const pending of progressTimers.values()) clearTimeout(pending);
      progressTimers.clear();
      timer = null;
    },
  };
}
