import { IPC, PROTOCOL_VERSION, type Result } from "@pi-desktop/shared";
import type { AppState } from "../stores/app-store";
import { previewAgents, previewCommands, previewIndex, projectPath, record, type Fixtures } from "./live-fixtures";

// There is no forwarding path. Unknown channels (including prompts, secrets,
// files, browser operations and native commands) fail in the preview document.
export function installLiveServices(read: () => AppState, fixtures: () => Fixtures) {
  if (window.piDesktop) throw new Error("Live preview requires an empty preload environment");
  // Some shared renderer controls use browser APIs rather than IPC. Keep
  // these masked for the entire isolated document, including async teardown.
  Object.defineProperties(window.navigator, {
    clipboard: { configurable: true, value: {
      read: async () => [], readText: async () => "", write: async () => {}, writeText: async () => {},
    } },
    mediaDevices: { configurable: true, value: undefined },
  });
  Object.defineProperties(window, {
    AudioContext: { configurable: true, value: undefined },
    open: { configurable: true, value: () => null },
  });
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const channels = IPC.invoke;
  function respond(channel: string, input: unknown, config?: unknown): unknown {
    switch (channel) {
      case channels.appGetVersion: return { name: "PadDesk", platform: "win32", arch: "x64", version: "0.0.0", protocolVersion: PROTOCOL_VERSION };
      case channels.todosGet: return { sessionId: record(input).sessionId, todos: [], revision: 0, updatedAt: 0 };
      case channels.traySetSessionPreferences: return { ok: true };
      case channels.settingsGet: return read().settings;
      case channels.systemFontsList: return ["Arial", "Consolas", "Segoe UI"];
      case channels.providersList: return { providers: read().providers };
      case channels.providersListModels: return { models: [], source: "cache" };
      case channels.sessionList: return { sessions: read().sessions };
      case channels.sessionConfigure:
      case channels.sessionConfigureModel: {
        const session = read().sessions.find(s => s.id === input);
        if (!session) return undefined;
        const values = record(config);
        const next = { ...session };
        for (const key of ["mode", "providerId", "modelId", "thinkingLevel", "permissionMode", "fastMode", "fastModeTier"]) {
          if (typeof values[key] === "string" || typeof values[key] === "boolean") Object.assign(next, { [key]: values[key] });
        }
        return { session: next };
      }
      case channels.sessionGitContext: return { branch: "main", head: null };
      case channels.sessionContextFiles: {
        const thread = fixtures().sessions.find(s => s.id === record(input).sessionId);
        const rows = thread?.messages.filter(row => row.role === "tool" && row.toolStatus === "success" &&
          (row.toolName === "edit" || row.toolName === "write")) ?? [];
        const files = rows.map(row => ({ id: row.id, path: record(row.toolArgs).path, additions: 12, deletions: 3, snapshotIds: [row.id] }));
        return { total: files.length, files };
      }
      case channels.pluginContextCardsRead: return [];
      case channels.sessionGet: {
        const session = fixtures().sessions.find(s => s.id === record(input).id);
        return { session: session ? { ...read().sessions.find(s => s.id === session.id), ...session } : null };
      }
      case channels.subagentsList: return { subagents: [], pendingDeliveryCount: 0 };
      case channels.backgroundTasksList: return { tasks: [] };
      case channels.agentQueueList: return { prompts: [] };
      case channels.modesCatalog: return { modes: [], diagnostics: [], directory: "" };
      case channels.modesRunGet: return { run: null };
      case channels.fsIndex: return previewIndex;
      case channels.fsResolveRef: {
        const request = record(input);
        const entry = previewIndex.entries.find(item => item.path === request.ref);
        if (!entry || (entry.kind === "dir" && request.allowDirectory !== true)) return { match: null };
        return { match: { root: "workspace", relativePath: entry.path, absolutePath: `${projectPath}/${entry.path}`,
          matchedBy: "exact-relative", target: entry.kind === "dir" ? "directory" : "file" } };
      }
      case channels.subagentCatalog: return { subagents: previewAgents, builtins: previewAgents.map(agent => ({ ...agent, enabled: true })),
        diagnostics: [], projectPath };
      case channels.composerCommands: return { commands: previewCommands };
      case channels.commandPaletteSearch: return { commands: [] };
      case channels.workspaceReviewTurns: return { turns: [] };
      case channels.workspaceReviewChanges: return { turnId: null, changes: [] };
      case channels.pluginList: return { plugins: [] };
      case channels.pluginThemes:
      case channels.pluginServices:
      case channels.pluginProviderCatalog:
      case channels.pluginViews:
      case channels.browserGetPages: return [];
      case channels.windowSetWorkPanelReservation: return { requested: 0, reserved: 0 };
      case channels.updatesGetState: return { status: "idle" };
      case channels.windowControl: return { maximized: false, fullScreen: false };
      case channels.settingsSet:
      case channels.notificationSetViewingSession:
      case channels.pluginSessionActive:
      case channels.lifecycleDialogReady:
      case channels.menuRendererReady:
      case channels.windowSetBackgroundColor: return { ok: true };
      default: return undefined;
    }
  }
  const bridge: NonNullable<Window["piDesktop"]> = {
    channels: IPC, platform: "win32", locale: "en", startupAnimation: null,
    async invoke<T>(channel: string, input?: unknown, config?: unknown): Promise<Result<T>> {
      const data = respond(channel, input, config);
      return data === undefined ? { ok: false, error: { code: "PREVIEW_ONLY", message: "Unavailable in theme preview" } }
        : { ok: true, data: structuredClone(data) as T };
    },
    on(channel, listener) {
      const group = listeners.get(channel) ?? new Set();
      listeners.set(channel, group);
      group.add(listener);
      return () => group.delete(listener);
    },
  };
  Object.defineProperty(window, "piDesktop", { value: bridge, configurable: true });
  return {
    toggleSidebar() { listeners.get(IPC.event.menuCommand)?.forEach(fn => fn({ command: "toggleSidebar" })); },
    dispose() {
      listeners.clear();
      if (window.piDesktop === bridge) delete window.piDesktop;
    },
  };
}
