import { clipboard } from "electron";
import { registerSidebarPreferencesIpc } from "./sidebar-preferences-ipc";
import { readComposerClipboardDirectories } from "../composer-clipboard-directories";
import { pasteComposerClipboardFiles } from "../composer-file-references";
import { BrowserWindow, dialog, shell, type OpenDialogOptions } from "electron";
import { dirname } from "node:path";
import { homedir } from "node:os";
import { existsSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  ErrorCodes,
  IPC,
  isBrowserAction,
  type ComposerPasteFile,
  type FsChatRefProjectRoot,
  type FsChatRefResolveResult,
  type ProjectGroupRecord,
  type ProjectRecord,
  type RemoteWorkspace,
  type WorkspaceFilesRequest,
} from "@pi-desktop/shared";
import {
  loadComposerTemplates,
  type ComposerTemplate,
} from "@pi-desktop/agent-runtime";
import { remoteWorkspaceForFiles, sessionForFiles } from "../remote/workspace-file-scope";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import { cloneGitRepository } from "../git-clone";
import {
  importComposerFiles,
  saveComposerPasteFiles,
} from "../composer-paste";
import {
  consumeComposerPickerSelection,
  rememberComposerPickerSelection,
} from "../composer-picker";
import { collectWorkspaceDiff } from "@pi-desktop/host-runtime";
import { parseAllowedExternalUrl } from "../safe-open-external";
import {
  isAttachmentBlobRef,
  listDir,
  readOpenableFile,
  readOpenableImage,
  readUserOpenableFile,
  resolveRealOpenablePath,
  resolveUserOpenablePath,
} from "@pi-desktop/host-runtime";
import { openReviewedFile } from "../reviewed-file-open";
import { openableMp4Path } from "../open-attachment-video";
import { isChatRefOutsideRoots, resolveChatFileRef, resolveExternalChatRef } from "../chat-ref-resolve";
import { rebaseWorktreeRef, type WorktreeRefContext } from "../worktree-ref";
import { getWorkspaceFileIndex, searchWorkspaceFiles } from "../fs-index";
import {
  projectFolderPaths,
  refreshProjectGroups,
  rememberProjectGroups,
  workspaceRootsFor,
} from "../workspace-roots";
import { BROWSER_PLUGIN_ID, type BrowserHost } from "../browser-host";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { ClipboardHistory } from "../clipboard-history";
import { getModuleDirectory } from "../module-path";
import type { PluginRuntime } from "../plugin-runtime";
import type { IpcRegistrar } from "./types";

type WorkspaceRecord = { path: string; name: string };

export function createComposerTemplateLoader(
  logger: Pick<Logger, "app">,
): (root: string | null) => Promise<ComposerTemplate[]> {
  let cache: { key: string; at: number; templates: ComposerTemplate[] } | null = null;
  return async (root) => {
    const key = root ?? "";
    const now = Date.now();
    if (cache && cache.key === key && now - cache.at < 5000) {
      return cache.templates;
    }
    const { templates, diagnostics } = await loadComposerTemplates(root);
    for (const diagnostic of diagnostics) {
      logger.app("diagnostics", "warn", "composer template diagnostic", { data: diagnostic });
    }
    cache = { key, at: now, templates };
    return templates;
  };
}

export type WorkspaceIpcDependencies = {
  registrar: IpcRegistrar;
  getMainWindow: () => Electron.BrowserWindow | null;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  dataDir: string;
  isDevelopmentBuild: boolean;
  plugins: PluginRuntime;
  browserHost: BrowserHost;
  clipboardHistory: ClipboardHistory;
  recordPastedClipboardFiles: (files: ComposerPasteFile[]) => void;
  currentWorkspacePath: () => string | null;
  setCurrentWorkspacePath: (path: string | null) => void;
  /** Release what other surfaces keep for a removed project (plugin view pages). */
  onProjectRemoved?: (projectPath: string) => void;
  withGitBranch: (workspace: WorkspaceRecord | null) => Promise<unknown>;
  stripWinLongPrefix: (path: string) => string;
};

export function registerWorkspaceIpc({
  registrar,
  getMainWindow,
  getHost,
  getSidecar,
  dataDir,
  isDevelopmentBuild,
  plugins,
  browserHost,
  clipboardHistory,
  recordPastedClipboardFiles,
  currentWorkspacePath,
  setCurrentWorkspacePath,
  withGitBranch,
  stripWinLongPrefix,
  onProjectRemoved,
}: WorkspaceIpcDependencies): void {
  let host: HostProcess | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      getSidecar();
      return fn(...args);
    });
  };
  const handleWithEvent = (
    channel: string,
    fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => Promise<any>,
  ) => {
    registrar.handleWithEvent(channel, async (event, ...args) => {
      host = getHost();
      getSidecar();
      return fn(event, ...args);
    });
  };
  const invalidateCacheWarming = async () => {
    await getSidecar()?.call("agent.invalidateCacheWarming", { all: true }).catch(() => undefined);
  };
  const assertMainWindowSender = registrar.assertMainWindowSender;
  registerSidebarPreferencesIpc({ registrar, dataDir });
  let composerPickerActive = false;
  let projectPickerActive = false;

  // Native composer dialogs are process-wide; reject duplicate requests while
  // one is open instead of queueing another dialog behind it.
  const openComposerPicker = async (
    event: Electron.IpcMainInvokeEvent,
    options: OpenDialogOptions,
  ): Promise<{ token: string | null; canceled: boolean }> => {
    if (composerPickerActive) return { token: null, canceled: true };
    composerPickerActive = true;
    try {
      const owner = BrowserWindow.fromWebContents(event.sender);
      const result = owner
        ? await dialog.showOpenDialog(owner, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || result.filePaths.length === 0) {
        return { token: null, canceled: true };
      }
      return {
        token: rememberComposerPickerSelection(result.filePaths, event.sender.id),
        canceled: false,
      };
    } finally {
      composerPickerActive = false;
    }
  };

  const openProjectPicker = async (options: OpenDialogOptions) => {
    if (projectPickerActive) return null;
    projectPickerActive = true;
    try {
      const owner = getMainWindow();
      return owner
        ? await dialog.showOpenDialog(owner, options)
        : await dialog.showOpenDialog(options);
    } finally {
      projectPickerActive = false;
    }
  };

  const managedProjectPath = async (input: unknown): Promise<string> => {
    if (!host) throw new Error("host unavailable");
    const requestedPath = typeof input === "string" ? input.trim() : "";
    if (!requestedPath) {
      throw Object.assign(new Error("project path required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const projectPath = requestedPath.startsWith("remote-project:") ? requestedPath : resolve(requestedPath);
    const listed = (await host.call("projects.list")) as {
      projects?: Array<{ path?: string }>;
    };
    const known = (listed.projects ?? []).some((project) => {
      const candidate = String(project?.path ?? "").trim();
      return candidate && resolve(candidate) === projectPath;
    });
    if (!known) {
      throw Object.assign(new Error("project not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
      throw Object.assign(new Error("project folder not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    return projectPath;
  };

  handle(IPC.invoke.projectGet, async () => {
    if (!host) throw new Error("host unavailable");
    let res = (await host.call("workspace.get")) as {
      workspace: { path: string; name: string } | null;
    };
    // Dev convenience only: never auto-open the app bundle directory as the
    // workspace in a packaged build.
    const seed =
      process.env.PI_DESKTOP_SEED_WORKSPACE ||
      process.env.PI_DESKTOP_WORKSPACE ||
      (isDevelopmentBuild
        ? join(getModuleDirectory(import.meta.url), "../../..")
        : "");
    if (!res.workspace && seed) {
      try {
        res = (await host.call("workspace.set", { path: seed })) as {
          workspace: { path: string; name: string } | null;
        };
      } catch {
        // ignore seed failures
      }
    }
    return { workspace: await withGitBranch(res.workspace) };
  });
  handle(IPC.invoke.projectGroupCreateRemote, async (input: { name?: unknown; hostKey?: unknown; path?: unknown } = {}) => {
    if (!host) throw new Error("host unavailable");
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const hostKey = typeof input.hostKey === "string" ? input.hostKey.trim() : "";
    const path = typeof input.path === "string" ? input.path.trim() : "";
    if (!name || Array.from(name).length > 80 || !hostKey || hostKey.length > 200 || hostKey.includes(":")
      || !path.startsWith("/") || path.length > 4096 || /[\u0000-\u001f]/.test(hostKey + path)) {
      throw Object.assign(new Error("invalid remote project"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    const boot = getActiveRemoteHostsBoot();
    if (!boot) throw new Error("remote hosts unavailable");
    const directory = await boot.browseProjects(hostKey, path);
    const created = await host.call("project.group.createRemote", { name, remote: { hostKey, path: directory.path } });
    void refreshProjectGroups(host);
    return created;
  });
  handle(IPC.invoke.projectList, async () => {
    if (!host) throw new Error("host unavailable");
    return host.call("projects.list");
  });
  // Resolve raw persisted spellings onto Host-confirmed project identities.
  // Alias confirmation is native filesystem resolution plus the projects
  // table, never renderer-side case folding: two spellings of the same local
  // directory realpath to identical strings (the on-disk casing on Windows),
  // while distinct case-sensitive directories stay apart, and only a Host
  // project row turns a resolution into an identity. A spelling that cannot
  // be resolved or matches no row stays unconfirmed (null) and keeps its own
  // sidebar entry.
  handle(IPC.invoke.projectIdentities, async (input: { rawPaths?: unknown } = {}) => {
    if (!host) throw new Error("host unavailable");
    const requested = [...new Set((Array.isArray(input.rawPaths) ? input.rawPaths : [])
      .filter((p): p is string => typeof p === "string" && isAbsolute(p)
        && p.length <= 4096 && !/[\u0000-\u001f]/.test(p)))];
    const { projects } = (await host.call("projects.list")) as { projects?: ProjectRecord[] };
    const byReal = new Map<string, ProjectRecord>();
    await Promise.all((projects ?? []).map(async (project) => {
      if (typeof project?.path !== "string") return;
      const real = await realpath(project.path).catch(() => null);
      if (real && !byReal.has(real)) byReal.set(real, project);
    }));
    const identities: Record<string, { id: number; path: string } | null> = {};
    await Promise.all(requested.map(async (raw) => {
      const real = await realpath(raw).catch(() => null);
      const hit = real ? byReal.get(real) : undefined;
      identities[raw] = hit ? { id: hit.id, path: hit.path } : null;
    }));
    return { identities };
  });
  handle(IPC.invoke.projectGroupList, async () => {
    if (!host) throw new Error("host unavailable");
    const result = (await host.call("project.groups.list")) as {
      groups?: ProjectGroupRecord[];
    };
    // Main answers the plugin-facing workspace payload from this snapshot, so
    // the one authoritative list call is what keeps it warm.
    rememberProjectGroups(result?.groups ?? null);
    return result;
  });
  handle(
    IPC.invoke.projectGroupCreate,
    async (input: { name?: unknown; folders?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const folders = Array.isArray(input.folders)
        ? input.folders.filter((path): path is string => typeof path === "string")
        : [];
      if (!name || folders.length === 0) {
        throw Object.assign(new Error("project group name and folders required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const safeFolders = [
        ...new Set(
          folders
            .map((path) => path.trim())
            .filter((path) => path.length > 0)
            .map((path) => resolve(path)),
        ),
      ];
      if (safeFolders.some((path) => !existsSync(path) || !statSync(path).isDirectory())) {
        throw Object.assign(new Error("project group folders must be directories"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const created = await host.call("project.group.create", {
        name,
        folders: safeFolders,
      });
      await invalidateCacheWarming();
      void refreshProjectGroups(host);
      return created;
    },
  );
  handle(
    IPC.invoke.projectGroupUpdate,
    async (input: {
      groupId?: unknown;
      name?: unknown;
      folders?: unknown;
      primary?: unknown;
    } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      const name = typeof input.name === "string" ? input.name.trim() : "";
      const folders = Array.isArray(input.folders)
        ? input.folders.filter((path): path is string => typeof path === "string")
        : [];
      const primary = typeof input.primary === "string" ? input.primary.trim() : "";
      if (!groupId || !name || folders.length === 0) {
        throw Object.assign(new Error("project group id, name and folders required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      if (folders.every((path) => path.startsWith("remote-project:"))) {
        const result = await host.call("project.group.update", {
          groupId,
          name,
          folders,
          ...(primary ? { primary } : {}),
        });
        await invalidateCacheWarming();
        void refreshProjectGroups(host);
        return result;
      }
      const safeFolders = [
        ...new Set(
          folders
            .map((path) => path.trim())
            .filter((path) => path.length > 0)
            .map((path) => resolve(path)),
        ),
      ];
      // No blanket existence pre-check here: the host validates the submitted
      // roots (folders new to the group must exist on disk) while roots the
      // group already owns may have been renamed or unmounted externally and
      // must stay editable so the group can be healed (#1869).
      // The promoted primary must be one of the folders this call keeps.
      const safePrimary = primary ? resolve(primary) : "";
      if (safePrimary && !safeFolders.includes(safePrimary)) {
        throw Object.assign(new Error("project group primary must be one of its folders"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const updated = await host.call("project.group.update", {
        groupId,
        name,
        folders: safeFolders,
        ...(safePrimary ? { primary: safePrimary } : {}),
      });
      await invalidateCacheWarming();
      void refreshProjectGroups(host);
      return updated;
    },
  );
  handle(
    IPC.invoke.projectGroupRename,
    async (input: { groupId?: unknown; name?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!groupId || !name) {
        throw Object.assign(new Error("project group id and name required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const renamed = await host.call("project.group.rename", { groupId, name });
      await invalidateCacheWarming();
      void refreshProjectGroups(host);
      return renamed;
    },
  );
  handle(IPC.invoke.projectGroupMemoryGet, async (input: { groupId?: unknown } = {}) => {
    if (!host) throw new Error("host unavailable");
    const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
    if (!groupId) throw new Error("project group id required");
    return host.call("project.group.memory.get", { groupId });
  });
  handle(
    IPC.invoke.projectGroupMemorySave,
    async (input: { groupId?: unknown; entries?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      if (!groupId || !Array.isArray(input.entries)) {
        throw new Error("project group id and entries required");
      }
      const result = await host.call("project.group.memory.set", { groupId, entries: input.entries });
      await invalidateCacheWarming();
      return result;
    },
  );
  handle(
    IPC.invoke.projectGroupInstructionsGet,
    async (input: { groupId?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      if (!groupId) throw new Error("project group id required");
      return host.call("project.group.instructions.get", { groupId });
    },
  );
  handle(
    IPC.invoke.projectGroupInstructionsSave,
    async (input: { groupId?: unknown; content?: unknown } = {}) => {
      if (!host) throw new Error("host unavailable");
      const groupId = typeof input.groupId === "string" ? input.groupId.trim() : "";
      const content = typeof input.content === "string" ? input.content : "";
      if (!groupId) throw new Error("project group id required");
      const result = await host.call("project.group.instructions.set", { groupId, content });
      await invalidateCacheWarming();
      return result;
    },
  );
  handle(IPC.invoke.projectOpenFolder, async (path: string) => {
    if (!host) throw new Error("host unavailable");
    const requestedPath = String(path ?? "").trim();
    if (!requestedPath) {
      throw Object.assign(new Error("project path required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    // Open only known project records so the renderer cannot probe arbitrary
    // filesystem paths through this channel.
    const listed = (await host.call("projects.list")) as {
      projects?: Array<{ path?: string }>;
    };
    const projectPath = requestedPath.startsWith("remote-project:") ? requestedPath : resolve(requestedPath);
    const known = (listed.projects ?? []).some((project) => {
      const candidate = String(project?.path ?? "").trim();
      return candidate && resolve(candidate) === projectPath;
    });
    if (!known) {
      throw Object.assign(new Error("project not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    if (!existsSync(projectPath) || !statSync(projectPath).isDirectory()) {
      throw Object.assign(new Error("folder not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    const openError = await shell.openPath(stripWinLongPrefix(projectPath));
    if (openError) throw new Error(openError);
    return { ok: true, path: projectPath };
  });
  handle(IPC.invoke.projectOpen, async () => {
    if (!host) throw new Error("host unavailable");
    const result = await openProjectPicker({
      properties: ["openDirectory", "createDirectory"],
    });
    if (!result || result.canceled || !result.filePaths[0]) {
      return { workspace: null, canceled: true };
    }
    const res = (await host.call("workspace.set", {
      path: result.filePaths[0],
    })) as { workspace: { path: string; name: string } | null };
    setCurrentWorkspacePath(res.workspace?.path ?? result.filePaths[0]);
    return { workspace: await withGitBranch(res.workspace), canceled: false };
  });
  handle(IPC.invoke.projectPickFolders, async () => {
    const result = await openProjectPicker({
      properties: ["openDirectory", "multiSelections", "createDirectory"],
    });
    if (!result || result.canceled || result.filePaths.length === 0) {
      return { folders: [], canceled: true };
    }
    return { folders: result.filePaths, canceled: false };
  });
  handle(IPC.invoke.projectClone, async (input: { url?: string } = {}) => {
    const parentDefault = currentWorkspacePath()
      ? dirname(currentWorkspacePath()!)
      : homedir();
    const picked = await openProjectPicker({
      defaultPath: parentDefault,
      properties: ["openDirectory", "createDirectory"],
    });
    if (!picked || picked.canceled || !picked.filePaths[0]) {
      return { workspace: null, canceled: true };
    }
    const dest = await cloneGitRepository({
      url: input.url ?? "",
      parentPath: picked.filePaths[0],
    });
    const workspace = await withGitBranch({
      path: dest,
      name: dest.split(/[\\/]/).filter(Boolean).at(-1) || dest,
    });
    return { workspace, canceled: false };
  });

  handle(
    IPC.invoke.projectCloneCheckout,
    async (input: { url?: unknown; parentPath?: unknown } = {}) => {
      const url = typeof input.url === "string" ? input.url.trim() : "";
      const parentPath =
        typeof input.parentPath === "string" ? input.parentPath.trim() : "";
      if (!url || !parentPath) {
        throw Object.assign(
          new Error("repository URL and parent folder required"),
          { errorCode: ErrorCodes.INVALID_ARGUMENT },
        );
      }
      // Clone only. The renderer still creates the logical project group, so
      // the active host workspace stays untouched until activation.
      const dest = await cloneGitRepository({ url, parentPath });
      return {
        path: dest,
        name: dest.split(/[\\/]/).filter(Boolean).at(-1) || dest,
      };
    },
  );
  handle(IPC.invoke.projectSet, async (path: string) => {
    if (!host) throw new Error("host unavailable");
    const res = (await host.call("workspace.set", { path })) as {
      workspace: { path: string; name: string } | null;
    };
    setCurrentWorkspacePath(res.workspace?.path ?? null);
    return { workspace: await withGitBranch(res.workspace) };
  });
  handle(IPC.invoke.projectClear, async () => {
    setCurrentWorkspacePath(null);
    if (!host) throw new Error("host unavailable");
    return host.call("workspace.clear");
  });
  handle(IPC.invoke.projectRemove, async (input: { path?: unknown; deleteGroup?: unknown } = {}) => {
    const requestedPath = typeof input.path === "string" ? input.path.trim() : "";
    if (!requestedPath) throw Object.assign(new Error("project path required"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    if (!host) throw new Error("host unavailable");
    // Deletion only touches host records, so a moved/deleted folder stays deletable.
    const resolveLocal = (raw: string) => (raw.startsWith("remote-project:") ? raw : resolve(raw));
    const projectPath = resolveLocal(requestedPath);
    const result = (await host.call("projects.remove", {
      path: projectPath,
      ...(input.deleteGroup === true ? { deleteGroup: true } : {}),
    })) as { removed?: boolean; sessionsRemoved?: number; removedPaths?: unknown };
    const removed = Boolean(result?.removed);
    const removedPaths = Array.isArray(result?.removedPaths)
      ? result.removedPaths.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [projectPath];
    const affected = [...new Set([projectPath, ...removedPaths].map(resolveLocal))];
    if (removed) {
      for (const path of affected) onProjectRemoved?.(path);
      void refreshProjectGroups(host);
    }
    const workspacePath = currentWorkspacePath();
    if (removed && workspacePath && affected.includes(resolveLocal(workspacePath))) {
      setCurrentWorkspacePath(null);
      await host.call("workspace.clear");
    }
    return { removed, sessionsRemoved: Number(result?.sessionsRemoved ?? 0), removedPaths };
  });

  handle(
    IPC.invoke.projectMemoryGet,
    async (input: { projectPath?: unknown } = {}) => {
      const projectPath = await managedProjectPath(input.projectPath);
      if (!host) throw new Error("host unavailable");
      return host.call("project.memory.get", { path: projectPath });
    },
  );

  handle(
    IPC.invoke.projectMemorySave,
    async (input: {
      projectPath?: unknown;
      content?: unknown;
      entries?: unknown;
    } = {}) => {
      const projectPath = await managedProjectPath(input.projectPath);
      if (!host) throw new Error("host unavailable");
      const result = await host.call("project.memory.set", {
        path: projectPath,
        ...(Array.isArray(input.entries)
          ? { entries: input.entries }
          : { content: typeof input.content === "string" ? input.content : "" }),
      });
      await invalidateCacheWarming();
      return result;
    },
  );

  handleWithEvent(IPC.invoke.composerPickFiles, async (event) =>
    openComposerPicker(event, {
      properties: ["openFile", "multiSelections"],
    }),
  );

  handleWithEvent(IPC.invoke.composerPickPhotos, async (event) =>
    openComposerPicker(event, {
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "heic", "tif", "tiff"] },
      ],
    }),
  );

  handleWithEvent(
    IPC.invoke.composerImportFiles,
    async (
      event,
      input: { sessionId?: unknown; token?: unknown; reference?: unknown } = {},
    ) => {
      assertMainWindowSender(event);
      if (!host) throw new Error("host unavailable");
      const sessionId =
        typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      if (!sessionId) {
        throw Object.assign(new Error("session required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const session = (await host.call("session.get", { id: sessionId, messageLimit: 1 })) as {
        session?: { projectPath?: string; remoteWorkspace?: unknown };
      };
      if (!session.session) {
        throw Object.assign(new Error("session not found"), {
          errorCode: ErrorCodes.NOT_FOUND,
        });
      }
      const paths = consumeComposerPickerSelection(input.token, event.sender.id);
      if (input.reference === true) {
        const localProject = session.session.remoteWorkspace ? undefined : session.session.projectPath;
        return { files: await pasteComposerClipboardFiles(dataDir, sessionId, localProject, paths) };
      }
      return {
        files: await importComposerFiles(
          dataDir,
          sessionId,
          paths,
        ),
      };
    },
  );

  handleWithEvent(
    IPC.invoke.clipboardRecordPaste,
    async (event, input: { text?: unknown } = {}) => {
      assertMainWindowSender(event);
      if (typeof input.text !== "string") {
        throw Object.assign(new Error("text must be a string"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      clipboardHistory.recordText(input.text);
      return { ok: true };
    },
  );

  handleWithEvent(IPC.invoke.composerReadClipboardDirectories, async (event) => {
  assertMainWindowSender(event);
  return readComposerClipboardDirectories(clipboard, paths => rememberComposerPickerSelection(paths, event.sender.id));
});

handleWithEvent(
    IPC.invoke.composerPasteFiles,
    async (event, input: { sessionId?: unknown; files?: unknown } = {}) => {
      assertMainWindowSender(event);
      if (!host) throw new Error("host unavailable");
      const sessionId =
        typeof input.sessionId === "string" ? input.sessionId.trim() : "";
      if (!sessionId) {
        throw Object.assign(new Error("session required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const session = (await host.call("session.get", { id: sessionId, messageLimit: 1 })) as {
        session?: unknown;
      };
      if (!session.session) {
        throw Object.assign(new Error("session not found"), {
          errorCode: ErrorCodes.NOT_FOUND,
        });
      }
      if (!Array.isArray(input.files)) {
        throw Object.assign(new Error("files must be an array"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      const files = input.files as ComposerPasteFile[];
      const saved = await saveComposerPasteFiles(dataDir, sessionId, files);
      recordPastedClipboardFiles(files);
      return { files: saved };
    },
  );

  const remoteFileWorkspace = (sessionId?: string) => remoteWorkspaceForFiles(getHost, sessionId, getSidecar);
  const readRemoteFiles = (remote: RemoteWorkspace, operation: WorkspaceFilesRequest["operation"], ref?: string, mimeType?: string) => {
    const boot = getActiveRemoteHostsBoot();
    if (!boot) throw new Error("remote hosts unavailable");
    return boot.workspaceFiles(remote.hostKey, { path: remote.path, operation, ...(ref ? { ref } : {}), ...(mimeType ? { mimeType } : {}) });
  };
  const localFileStores = [join(dataDir, "scratch"), join(dataDir, "attachments")];
  const isLocalStoredFile = async (ref: string) => isAttachmentBlobRef(ref) || !!(await resolveRealOpenablePath(ref, null, localFileStores));

  handle(IPC.invoke.workspaceDiff, async (input: { sessionId?: string } = {}) => {
    const remote = await remoteFileWorkspace(input.sessionId);
    if (remote) return readRemoteFiles(remote, "diff");
    if (!host) throw new Error("host unavailable");
    const res = (await host.call("workspace.get")) as {
      workspace: { path: string } | null;
    };
    const cwd = res.workspace?.path;
    if (!cwd) {
      return { repo: false, clean: true, files: [] };
    }
    return collectWorkspaceDiff(cwd);
  });
  for (const [channel, method] of [
    [IPC.invoke.workspaceReviewTurns, "review.turns"],
    [IPC.invoke.workspaceReviewChanges, "review.changes"],
    [IPC.invoke.workspaceReviewContext, "review.context"],
    [IPC.invoke.sessionContextFiles, "review.sessionFiles"],
  ] as const) {
    handle(channel, async (input: unknown) => {
      if (!host) throw new Error("host unavailable");
      return host.call(method, input);
    });
  }
  handle(
    IPC.invoke.workspaceReviewRollback,
    async (input: { sessionId: string; snapshotId: string }) => {
      if (!host) throw new Error("host unavailable");
      return host.call("review.rollback", input);
    },
  );

  handle(IPC.invoke.workspaceReviewRollbackFile, async (input: unknown) => {
    if (!host) throw new Error("host unavailable");
    return host.call("review.rollbackFile", input);
  });
  handleWithEvent(IPC.invoke.workspaceReviewOpenFile, async (event, input: unknown) => {
    assertMainWindowSender(event);
    const owner = getHost();
    if (!owner) throw new Error("host unavailable");
    return openReviewedFile(input, {
      target: (sessionId, snapshotId) => owner.call<{ path: string }>("review.fileTarget", { sessionId, snapshotId }),
      isCurrent: () => getHost() === owner,
      stripPrefix: stripWinLongPrefix,
      openPath: path => shell.openPath(path),
      reveal: path => shell.showItemInFolder(path),
    });
  });

  handle(
    IPC.invoke.statsGetTokenUsageHistory,
    async (input?: { startDate?: number; endDate?: number; bucket?: string }) => {
      if (!host) throw new Error("host unavailable");
      return host.call("stats.getTokenUsageHistory", input ?? {});
    },
  );

  handle(
    IPC.invoke.browserNavigate,
    async (input: { url?: string; sessionId?: string } = {}) => {
      if (!plugins.getLoaded(BROWSER_PLUGIN_ID)) {
        throw Object.assign(new Error("Browser plugin is disabled"), {
          errorCode: "UNAVAILABLE",
        });
      }
      return browserHost.navigate(
        { url: String(input.url ?? "") },
        input.sessionId,
      );
    },
  );

  handle(IPC.invoke.browserAction, async (input: { action?: string } = {}) => {
    if (!plugins.getLoaded(BROWSER_PLUGIN_ID)) {
      throw Object.assign(new Error("Browser plugin is disabled"), {
        errorCode: "UNAVAILABLE",
      });
    }
    const action = input.action;
    if (isBrowserAction(action)) {
      browserHost.action(action);
    }
    return { ok: true };
  });

  handle(
    IPC.invoke.browserSetBounds,
    async () => {
      // Plugin chrome owns the clamped hole. Unclamped renderer bounds must
      // not place the guest over chat/composer.
      return { ok: true };
    },
  );

  handle(IPC.invoke.browserSetVisible, async (input: { visible?: boolean } = {}) => {
    if (!plugins.getLoaded(BROWSER_PLUGIN_ID) || input.visible !== true) {
      browserHost.setGuestVisible(BROWSER_PLUGIN_ID, false);
      return { ok: true };
    }
    browserHost.setGuestVisible(BROWSER_PLUGIN_ID, true);
    return { ok: true };
  });

  handle(IPC.invoke.browserOpenExternal, async (input: { url?: string } = {}) => {
    const raw = String(input.url ?? "").trim();
    if (raw) {
      const allowed = parseAllowedExternalUrl(raw);
      if (allowed) await shell.openExternal(allowed);
      return { ok: true };
    }
    browserHost.openExternal();
    return { ok: true };
  });

  handle(IPC.invoke.browserGetState, async () => {
    return browserHost.getState();
  });

  handle(IPC.invoke.browserGetPages, async (input: { sessionId?: string } = {}) => {
    const sessionId = String(input.sessionId ?? "").trim();
    if (!sessionId) return [];
    return browserHost.getPages(sessionId);
  });

  type WorkspaceRootInfo = {
    root: string;
    /** Present only for an isolated session's worktree checkout. */
    worktree?: string;
    /** The parent checkout a worktree session's project identity points at. */
    parent?: string;
  };

  const workspaceRootInfo = async (
    sessionId?: string,
  ): Promise<WorkspaceRootInfo> => {
    const owner = getHost();
    if (!owner) throw new Error("host unavailable");
    let root: string | undefined;
    let worktree: string | undefined;
    let parent: string | undefined;
    if (sessionId) {
      const session = await sessionForFiles(getHost, sessionId, getSidecar);
      const projectPath = session?.projectPath?.trim();
      if (session?.worktree) {
        // Chat references and source reads must see the same files as the
        // session's tools, not a same-named file in the parent checkout.
        worktree =
          (await owner.call<{ path?: string }>("worktree.location", { sessionId })).path?.trim() ||
          undefined;
        root = worktree;
        // A reference captured from this checkout rebases onto the worktree
        // (issue #1747); the opaque remote identity is never a local parent.
        parent =
          projectPath && !projectPath.startsWith("remote-project:")
            ? projectPath
            : undefined;
      } else {
        root = projectPath;
      }
    } else {
      root = (await owner.call<{ workspace?: { path: string } }>("workspace.get")).workspace?.path;
    }
    if (getHost() !== owner) throw Object.assign(new Error("host replaced"), { errorCode: ErrorCodes.HOST_UNAVAILABLE });
    if (!root) throw Object.assign(new Error("workspace required"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    return {
      root,
      ...(worktree ? { worktree } : {}),
      ...(parent ? { parent } : {}),
    };
  };

  const requireWorkspaceRoot = async (sessionId?: string) =>
    (await workspaceRootInfo(sessionId)).root;

  handle(IPC.invoke.fsList, async (input: { path?: string; sessionId?: string } = {}) => {
    const remote = await remoteFileWorkspace(input.sessionId);
    if (remote) return readRemoteFiles(remote, "list", input.path);
    const root = await requireWorkspaceRoot(input.sessionId);
    return { entries: await listDir(root, String(input.path ?? "")) };
  });

  /**
   * Roots the host file tab may read besides the workspace: the session stores,
   * plus every *other* folder of the project group. ADR 0249 §5 makes a
   * registered group root a valid containment base, so a chat reference that
   * resolves in a sibling folder still opens instead of failing containment —
   * which is what a user without the file view would otherwise see.
   *
   * Both the spelling of the root and its `realpath` are returned: a producer
   * that canonicalizes what it records (image generation realpaths its output
   * directory) would otherwise write a path that no listed root contains when
   * `dataDir` or a project folder sits behind a link (`/var` on macOS, a linked
   * or synced folder). The two entries name the same directory, and every
   * candidate is still re-checked through `realpath` before a read is allowed.
   */
  const fsExtraRoots = async (workspaceRoot: string | null): Promise<string[]> => {
    const roots = [
      join(dataDir, "scratch"),
      join(dataDir, "attachments"),
      ...projectFolderPaths(workspaceRoot).filter((path) => path !== workspaceRoot),
    ];
    const canonical = await Promise.all(
      roots.map(async (root) => {
        try {
          return await realpath(root);
        } catch {
          return null;
        }
      }),
    );
    return [
      ...new Set([
        ...roots,
        ...canonical.filter((root): root is string => typeof root === "string"),
      ]),
    ];
  };

  /**
   * The session's own scratch directory (ADR 0124), or null when the session
   * is not known. host-core owns that layout, so it is asked rather than
   * re-derived here.
   */
  const sessionScratchRoot = async (
    sessionId: string | undefined,
  ): Promise<string | null> => {
    const id = String(sessionId ?? "").trim();
    if (!id || id.startsWith("native-pi:") || !host) return null;
    try {
      const result = await host.call<{ path: string }>("session.getScratchPath", {
        sessionId: id,
      });
      const path = String(result?.path ?? "").trim();
      return path || null;
    } catch {
      return null;
    }
  };

  /**
   * The open project as a whole, for completion and containment: its group's
   * folders primary-first, or just the workspace when no group resolves. A
   * single-folder project is a one-element list, so callers never special-case.
   */
  const projectRootsFor = (
    workspaceRoot: string | null,
  ): FsChatRefProjectRoot[] => {
    const { roots } = workspaceRootsFor(workspaceRoot);
    if (roots && roots.length > 0) return roots;
    if (!workspaceRoot) return [];
    const name =
      workspaceRoot.split(/[\\/]/).filter(Boolean).at(-1) ?? workspaceRoot;
    return [{ path: workspaceRoot, name, primary: true }];
  };

  const optionalWorkspaceRoot = async (sessionId?: string): Promise<string | null> => {
    try {
      return await requireWorkspaceRoot(sessionId);
    } catch {
      return null;
    }
  };

  handle(
    IPC.invoke.fsRead,
    async (input: { path?: string; mimeType?: string; sessionId?: string } = {}) => {
      const requested = String(input.path ?? "").trim();
      if (await isLocalStoredFile(requested)) return readOpenableFile(requested, null, localFileStores, input.mimeType);
      const remote = await remoteFileWorkspace(input.sessionId);
      if (remote) {
        return readRemoteFiles(remote, "read", requested, input.mimeType);
      }
      let workspaceRoot: string | null = null;
      try {
        workspaceRoot = await requireWorkspaceRoot(input.sessionId);
      } catch (error) {
        if (!isAbsolute(requested) && !isAttachmentBlobRef(requested)) {
          throw error;
        }
      }
      return readUserOpenableFile(
        requested,
        workspaceRoot,
        await fsExtraRoots(workspaceRoot),
        input.mimeType,
      );
    },
  );

  handle(
    IPC.invoke.fsReadImageDataUrl,
    async (input: { ref?: string; mimeType?: string; sessionId?: string } = {}) => {
      const ref = String(input.ref ?? "").trim();
      if (await isLocalStoredFile(ref)) return readOpenableImage(ref, null, localFileStores, input.mimeType);
      const remote = await remoteFileWorkspace(input.sessionId);
      if (remote) {
        return readRemoteFiles(remote, "image", ref, input.mimeType);
      }
      const workspaceRoot = await optionalWorkspaceRoot(input.sessionId);
      const requested = String(input.ref ?? "").trim();
      return readOpenableImage(
        requested,
        workspaceRoot,
        await fsExtraRoots(workspaceRoot),
        input.mimeType,
      );
    },
  );

  handleWithEvent(IPC.invoke.fsReveal, async (event, input: { path?: string; sessionId?: string; directory?: boolean } = {}) => {
    if (input.directory === true) assertMainWindowSender(event);
    const remote = await remoteFileWorkspace(input.sessionId);
    if (input.directory === true) {
      if (remote || !input.sessionId || typeof input.path !== "string" || !isAbsolute(input.path)) {
        throw new Error("A local session and an absolute directory path are required");
      }
      const directory = await realpath(input.path);
      if (!(await stat(directory)).isDirectory()) throw new Error("Path is not a directory");
      shell.showItemInFolder(stripWinLongPrefix(directory));
      return { ok: true };
    }
    if (remote && !(await isLocalStoredFile(String(input.path ?? "")))) throw Object.assign(new Error("remote paths cannot be revealed on this computer"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    const requested = String(input.path ?? "").trim();
    let workspaceRoot: string | null = null;
    try {
      workspaceRoot = await requireWorkspaceRoot(input.sessionId);
    } catch (error) {
      if (!isAbsolute(requested) && !isAttachmentBlobRef(requested)) {
        throw error;
      }
    }
    const target = await resolveUserOpenablePath(
      requested,
      workspaceRoot,
      await fsExtraRoots(workspaceRoot),
    );
    if (!target) {
      throw Object.assign(new Error("path outside allowed roots"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    shell.showItemInFolder(stripWinLongPrefix(target));
    return { ok: true };
  });

  handle(IPC.invoke.fsOpen, async (input: { path?: string; mimeType?: string; sessionId?: string } = {}) => {
    const remote = await remoteFileWorkspace(input.sessionId);
    if (remote && !(await isLocalStoredFile(String(input.path ?? "")))) throw Object.assign(new Error("remote paths cannot be opened on this computer"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    const workspaceRoot = await optionalWorkspaceRoot(input.sessionId);
    const requested = String(input.path ?? "").trim();
    const target = await resolveUserOpenablePath(
      requested,
      workspaceRoot,
      await fsExtraRoots(workspaceRoot),
    );
    if (!target) {
      throw Object.assign(new Error("path is not openable"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (!(await stat(target)).isFile()) {
      throw Object.assign(new Error("not a file"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const openPath = await openableMp4Path(dataDir, target, input.mimeType);
    const openError = await shell.openPath(stripWinLongPrefix(openPath));
    if (openError) throw new Error(openError);
    return { ok: true };
  });

  handle(IPC.invoke.fsIndex, async (input: { sessionId?: string } = {}) => {
    const remote = await remoteFileWorkspace(input.sessionId);
    if (remote) return readRemoteFiles(remote, "index");
    const root = await optionalWorkspaceRoot(input.sessionId);
    if (!root) return { entries: [], truncated: false };
    return getWorkspaceFileIndex(root);
  });

  handle(IPC.invoke.fsSearch, async (input: { sessionId?: string; query?: string } = {}) => {
    // The remote file protocol has no search operation, so a remote session
    // keeps answering from its truncated snapshot.
    if (await remoteFileWorkspace(input.sessionId)) return { entries: [], truncated: true };
    const root = await optionalWorkspaceRoot(input.sessionId);
    if (!root) return { entries: [], truncated: false };
    return searchWorkspaceFiles(root, String(input.query ?? ""));
  });

  /**
   * Resolve a file reference from chat to a real file (D320 follow-up).
   * The renderer knows the workspace but not where a session keeps its scratch
   * files, and completion needs a filesystem walk, so every root is resolved
   * here. Root order is the product contract inside `resolveChatFileRef`: the
   * whole project first — its group's folders, primary first — session scratch
   * second, attachments last.
   */
  handle(
    IPC.invoke.fsResolveRef,
    async (
      input: { ref?: string; sessionId?: string; allowDirectory?: boolean } = {},
    ): Promise<FsChatRefResolveResult> => {
      const rawRef = String(input.ref ?? "").trim();
      if (!rawRef) return { match: null };
      const remote = await remoteFileWorkspace(input.sessionId);
      if (remote && !(await isLocalStoredFile(rawRef))) return await readRemoteFiles(remote, "resolve", rawRef) as FsChatRefResolveResult;
      // A reference captured from the parent checkout names the same relative
      // file the session's worktree holds; resolve the branch copy instead of
      // rejecting the path as outside the isolated roots (issue #1747).
      let rootInfo: WorkspaceRootInfo | undefined;
      try {
        rootInfo = await workspaceRootInfo(input.sessionId);
      } catch {
        rootInfo = undefined;
      }
      const ref = await rebaseWorktreeRef(
        rawRef,
        rootInfo?.worktree && rootInfo.parent
          ? ({
              worktree: rootInfo.worktree,
              parent: rootInfo.parent,
            } satisfies WorktreeRefContext)
          : null,
      );
      const workspaceRoot = rootInfo?.root ?? null;
      const roots = {
        project: projectRootsFor(workspaceRoot),
        scratch: await sessionScratchRoot(input.sessionId),
        // The read guards accept the whole scratch store, so an absolute image
        // path from an earlier conversation completes instead of reporting a
        // restriction; shorthands still search the session's own store alone.
        containment: [{ kind: "scratch" as const, path: join(dataDir, "scratch") }],
        attachments: join(dataDir, "attachments"),
      };
      if (await isChatRefOutsideRoots(ref, roots)) {
        // An exact absolute path outside the managed roots opens when it names
        // an existing regular file (ADR 0339). Directories outside the roots
        // stay unreachable: the remote transport has no allowDirectory flag
        // either, so local and remote keep the same file-only contract there.
        return resolveExternalChatRef(ref);
      }
      return {
        match: await resolveChatFileRef(ref, roots, {
          allowDirectory: input.allowDirectory === true,
        }),
      };
    },
  );

}
