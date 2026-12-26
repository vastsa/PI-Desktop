import { randomUUID } from "node:crypto";
import { parseContextCardItems, resolvePluginLocalizedString } from "@pi-desktop/plugin-sdk";
import { normalizeProjectPath, type ContextCardActionRequest, type ContextCardGroup } from "@pi-desktop/shared";
import type { PluginRuntime } from "./plugin-runtime";

type SelectedSession = { id: string; projectPath: string | null; isolatedWorktree?: boolean };
type Dependencies = {
  plugins: Pick<PluginRuntime, "listLoaded" | "getLoaded" | "callContextCard">;
  selection: () => SelectedSession | null;
  currentWorkspacePath: () => string | null;
  pluginActiveInProject: (pluginId: string, path: string | null) => boolean;
  locale: () => string;
  sendRefresh?: (sessionId: string, cards: { pluginId: string; id: string }[]) => void;
};
type Loaded = NonNullable<ReturnType<PluginRuntime["getLoaded"]>>;
type Grant = Pick<ContextCardGroup, "id" | "pluginId" | "onAction"> & {
  runtimeId: string;
  scopeVersion: number;
  rows: Map<string, string>;
};
type Snapshot = {
  session: SelectedSession; workspace: string | null; locale: string;
  grants: Map<string, Grant>; reads: AbortController;
};
const MAX_GROUPS = 32;
const MAX_BYTES = 256 * 1024;
const FILE_MANAGER_PLUGIN_ID = "pi.file-manager";
const FILE_MANAGER_HISTORY_CARD_ID = "history";
export function sameProjectPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const a = normalizeProjectPath(left);
  const b = normalizeProjectPath(right);
  if (a === b) return true;
  if (platform === "win32" || platform === "darwin") {
    return a.toLowerCase() === b.toLowerCase();
  }
  return false;
}
const suppressesCard = (
  pluginId: string,
  cardId: string,
  session: SelectedSession,
  workspace: string | null,
) =>
  pluginId === FILE_MANAGER_PLUGIN_ID &&
  cardId === FILE_MANAGER_HISTORY_CARD_ID &&
  Boolean(session.isolatedWorktree || (session.projectPath && workspace && !sameProjectPath(session.projectPath, workspace)));
const localId = (id: unknown): id is string => typeof id === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id) && !/^(?:remote|remote-project|native-pi):/.test(id);
const error = (errorCode: string, message: string) => Object.assign(new Error(message), { errorCode });
const stale = () => error("NOT_FOUND", "Context card action is no longer available");

// A scope change need not reload the child. Switching away and back must not
// revive an older snapshot. Weak keys avoid retaining disposed processes.
const scopeVersions = new WeakMap<Loaded, number>();
const scopeVersion = (plugin: Loaded) => scopeVersions.get(plugin) ?? 0;
export function invalidateContextCardScope(plugin: Loaded | undefined): void {
  if (plugin) scopeVersions.set(plugin, scopeVersion(plugin) + 1);
}

function actionRequest(input: unknown): input is ContextCardActionRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const request = input as Record<string, unknown>;
  return Object.keys(request).every(k => ["sessionId", "pluginId", "id", "generation", "itemId"].includes(k)) &&
    localId(request.sessionId) && typeof request.pluginId === "string" && request.pluginId.length <= 128 &&
    typeof request.id === "string" && request.id.length <= 64 &&
    typeof request.generation === "string" && request.generation.length === 36 &&
    (!("itemId" in request) || (typeof request.itemId === "string" && request.itemId.length <= 128));
}

/** Owns at most one selection's action allowlist; retains neither row text nor plugin processes. */
export function createPluginContextCards({ plugins, selection, currentWorkspacePath, pluginActiveInProject, locale, sendRefresh }: Dependencies) {
  let current: Snapshot | null = null;
  let latestRead = 0;
  let waitingForSelection: (() => void) | undefined;
  const pending = new Map<string, { plugin: Loaded; id: string; revision: number }>();
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;

  function invalidate() {
    current?.reads.abort();
    current = null;
  }
  function selectionChanged() {
    invalidate();
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    pending.clear();
    waitingForSelection?.();
  }
  // A child React effect can issue the read one IPC turn before the shell
  // publishes the selection. Wait for the push; never infer authority from a read.
  function nextSelection(): Promise<void> {
    waitingForSelection?.();
    return new Promise(resolve => {
      const finish = () => { clearTimeout(timer); waitingForSelection = undefined; resolve(); };
      const timer = setTimeout(finish, 250);
      waitingForSelection = finish;
    });
  }
  function isCurrent(state: Snapshot) {
    return current === state && selection() === state.session && currentWorkspacePath() === state.workspace && locale() === state.locale;
  }
  function eligible(plugin: Loaded, session: SelectedSession) {
    const id = plugin.manifest.id;
    return plugin.ready && !plugin.disposing && !!plugin.child && plugin.permissions.has("ui.contextCards") &&
      plugins.getLoaded(id) === plugin && pluginActiveInProject(id, session.projectPath) && pluginActiveInProject(id, currentWorkspacePath());
  }

  function refresh(plugin: Loaded, id: unknown, sessionId: unknown) {
    if (!plugin.permissions.has("ui.contextCards")) throw error("PERMISSION_DENIED", "Context card grant required");
    if (typeof id !== "string" || !plugin.manifest.contributes?.contextCards?.some(card => card.id === id) || !localId(sessionId)) {
      throw error("INVALID_ARGUMENT", "A declared context card and local session ID are required");
    }
    const session = selection();
    const workspace = currentWorkspacePath();
    if (!session || session.id !== sessionId || session.projectPath?.startsWith("remote-project:") ||
        workspace?.startsWith("remote-project:") || !eligible(plugin, session) ||
        suppressesCard(plugin.manifest.id, id, session, workspace)) return;
    const key = JSON.stringify([plugin.manifest.id, id]);
    if (pending.size < MAX_GROUPS || pending.has(key)) pending.set(key, { plugin, id, revision: scopeVersion(plugin) });
    refreshTimer ??= setTimeout(() => {
      refreshTimer = undefined;
      const batch = [...pending.values()];
      pending.clear();
      if (selection() !== session || currentWorkspacePath() !== workspace) return;
      const admitted = batch.filter(row => eligible(row.plugin, session) && row.revision === scopeVersion(row.plugin))
        .map(row => ({ pluginId: row.plugin.manifest.id, id: row.id }));
      if (admitted.length) sendRefresh?.(sessionId, admitted);
    }, 350);
    refreshTimer.unref?.();
  }

  async function read(sessionId: unknown, ownsSelection: () => boolean): Promise<ContextCardGroup[]> {
    if (!localId(sessionId)) return [];
    const serial = ++latestRead;
    if (selection()?.id !== sessionId || !ownsSelection()) await nextSelection();
    const session = selection();
    const workspace = currentWorkspacePath();
    if (serial !== latestRead || !ownsSelection() || !session || session.id !== sessionId ||
        session.projectPath?.startsWith("remote-project:") || workspace?.startsWith("remote-project:")) return [];
    invalidate();
    const state: Snapshot = { session, workspace, locale: locale(), grants: new Map(), reads: new AbortController() };
    current = state;
    const candidates = plugins.listLoaded()
      .filter(plugin => plugin.manifest.id.length <= 128 && eligible(plugin, session))
      .flatMap(plugin => (plugin.manifest.contributes?.contextCards ?? [])
        // File Manager's commit history reads the parent checkout via workspace.get().
        // Suppress it when the session runs in an isolated worktree (its header branch
        // belongs to the worktree) or while a cross-project workspace switch is mid-flight.
        .filter(card => !suppressesCard(plugin.manifest.id, card.id, session, workspace))
        .map(card => ({ plugin, card, revision: scopeVersion(plugin) })))
      .sort((a, b) => (a.card.order ?? 0) - (b.card.order ?? 0) ||
        a.plugin.manifest.id.localeCompare(b.plugin.manifest.id) || a.card.id.localeCompare(b.card.id))
      .slice(0, MAX_GROUPS);
    const answers = await Promise.allSettled(candidates.map(async ({ plugin, card, revision }) => {
      const allowed = () => isCurrent(state) && eligible(plugin, session) && revision === scopeVersion(plugin);
      if (!allowed()) throw stale();
      const rows = await plugins.callContextCard(plugin, { id: card.id, sessionId, locale: state.locale }, state.reads.signal);
      if (!allowed()) throw stale();
      return parseContextCardItems(rows);
    }));
    if (!isCurrent(state)) return [];
    let bytes = 2; // JSON brackets; include separators and admit whole groups only.
    const groups: ContextCardGroup[] = [];
    answers.forEach((answer, i) => {
      const { plugin, card, revision } = candidates[i];
      if (!eligible(plugin, session) || revision !== scopeVersion(plugin)) return;
      const pluginId = plugin.manifest.id;
      if (answer.status === "rejected") {
        console.warn("Context card read failed", { pluginId, id: card.id });
        return;
      }
      const group: ContextCardGroup = {
        pluginId, id: card.id, generation: randomUUID(), title: resolvePluginLocalizedString(card.title, state.locale, card.id),
        previewCount: card.previewCount ?? 3, items: answer.value, ...(card.onAction && { onAction: card.onAction }),
        ...(card.layout && { layout: card.layout, maxVisibleRows: card.maxVisibleRows, rowStyle: card.rowStyle }),
      };
      const size = Buffer.byteLength(JSON.stringify(group)) + (groups.length ? 1 : 0);
      if (bytes + size > MAX_BYTES) return;
      bytes += size;
      groups.push(group);
      state.grants.set(group.generation, {
        pluginId, id: card.id, runtimeId: plugin.runtimeId, scopeVersion: revision, onAction: card.onAction,
        rows: new Map(group.items.flatMap(row => row.onSelect ? [[row.id, row.onSelect] as const] : [])),
      });
    });
    return groups;
  }

  async function act(input: unknown): Promise<void> {
    if (!actionRequest(input)) throw error("INVALID_ARGUMENT", "Invalid context card action request");
    const state = current;
    const grant = state?.grants.get(input.generation);
    if (!state || !grant || grant.id !== input.id || grant.pluginId !== input.pluginId || state.session.id !== input.sessionId) throw stale();
    const plugin = plugins.getLoaded(grant.pluginId);
    const stillAllowed = () => !!plugin && isCurrent(state) && plugin.runtimeId === grant.runtimeId &&
      scopeVersion(plugin) === grant.scopeVersion && eligible(plugin, state.session);
    const action = input.itemId === undefined ? grant.onAction : grant.rows.get(input.itemId);
    if (!action || !plugin || !stillAllowed()) throw stale();
    try {
      await plugins.callContextCard(plugin, { id: grant.id, sessionId: input.sessionId, locale: state.locale, action,
        ...(input.itemId !== undefined && { itemId: input.itemId }) });
    } catch {
      // Neither raw plugin errors nor arbitrary success payloads enter the shell.
      if (selection()?.id !== state.session.id) return;
      throw error("PLUGIN_ACTION_FAILED", "Context card action failed");
    }
    // Opening another session can be the intended effect. There is no result
    // data (or old-session error) to deliver there.
    if (selection()?.id !== state.session.id) return;
    if (!stillAllowed()) throw stale();
  }
  return { read, act, selectionChanged, refresh };
}
