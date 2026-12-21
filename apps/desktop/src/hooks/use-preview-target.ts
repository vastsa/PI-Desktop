import { useChatSessionCapability } from "./use-chat-session-capability";
import { sessionAllows } from "../lib/remote-session-safety";
import { useSlotSessionId } from "../plugins/renderer-slots/use-slots";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { isActiveInProject } from "@pi-desktop/shared";
import { useAppStore } from "../stores/app-store";
import { api } from "../lib/api";
import { isHtmlFilePath, toWorkspaceRel, type ChatPreviewTarget } from "../lib/chat-links";
import { openHttpUrl } from "../lib/open-http-url";
import {
  BROWSER_PLUGIN_TAB,
  FILE_MANAGER_PLUGIN_TAB,
  fileManagerPluginTab,
  hasPluginView,
} from "../lib/work-panel-tabs";

/**
 * Open one target the transcript named.
 *
 * A file never opens its own path directly. It goes through the same
 * completion the message body uses (`useOpenChatFileRef`, ADR 0262), so the
 * surface that named the file stops deciding where it shows: a tool row's
 * summary and a tool result's file/match list land in the bundled file view on
 * a project file exactly like a chat chip, and fall back the same way when the
 * view, the file, or the reference is not there. One opener for the whole
 * transcript is also what keeps a shorthand honest — a click opens the file
 * that matched, or reports that nothing did. HTTP(S) URLs follow the Link
 * open destination setting.
 */
export function useOpenPreviewTarget() {
  const localToolsAllowed = useChatSessionCapability("canUseLocalTools");
  const openFileRef = useOpenChatFileRef();
  return useCallback(
    (target: ChatPreviewTarget) => {
      if (!localToolsAllowed) return;
      if (target.kind === "file") {
        return openFileRef(target.path, undefined, undefined, {
          line: target.line,
          column: target.column,
          // A tool names its paths deliberately, the way a Markdown link does,
          // so a directory argument opens in the file manager instead of
          // reporting a missing file (issue #2113).
          allowDirectory: true,
        });
      }
      if (target.kind === "session") {
        void useAppStore.getState().selectSession(target.sessionId).catch(() => undefined);
        return;
      }
      openHttpUrl(target.url);
    },
    [localToolsAllowed, openFileRef],
  );
}

/** Dot-relative references resolve against the markdown file being viewed. */
function isDotRelative(path: string): boolean {
  return path.startsWith("./") || path.startsWith("../");
}

/**
 * Where a chat file reference actually landed.
 *
 * The reference is completed in the main process first, because the token is
 * routinely a shorthand: an agent that works on `/root/dir/openimage.js` names
 * only `openimage.js` in its reply, and the open project answers before the
 * session's own scratch store does.
 *
 * Completion also picks how the file is addressed. A file in the project's
 * **primary** folder travels as a project-relative path, exactly as before; a
 * file in any other folder of the same project group (ADR 0249) can only be
 * named by its absolute path, and the file view switches its own folder to the
 * one that contains it. Scratch and attachment files are absolute too.
 *
 * A reference that matches nothing is reported here, once, so every action
 * built on a reference stays honest about a shorthand that resolved to
 * nothing instead of acting on a differently named file.
 */
export type ResolvedChatFileRef = {
  /** The address the host accepts for this reference. */
  path: string;
  /** The absolute path; the one spelling that resolves from anywhere. */
  absolutePath: string;
  /** Project-relative spelling; null when the file sits outside the project. */
  relativePath: string | null;
  /** True for a match inside a folder the open project registers (ADR 0249). */
  inProject: boolean;
  /** True when that folder is the project's primary one. */
  primary: boolean;
  /** Session-owned generated artifacts, rather than imported attachments. */
  scratch: boolean;
  /** Present when the reference names a directory, not a regular file. */
  target?: "file" | "directory";
};

export type ChatFileOpenDestination =
  | "file-manager"
  | "built-in-browser"
  | "default-browser";

export type ChatFileOpenOptions = {
  line?: number;
  column?: number;
  destination?: ChatFileOpenDestination;
  /** Let an exact path resolve to a directory; the open flow browses it. */
  allowDirectory?: boolean;
};

/**
 * Load the bundled file view on demand when a user explicitly opens a project
 * file. Its enabled state can be off or its runtime can have failed even though
 * the app still ships the plugin; project scope and the recorded ui.view grant
 * remain authoritative.
 */
const fileManagerViewLoads = new Map<string, Promise<boolean>>();

async function ensureFileManagerView(workspacePath: string | null): Promise<boolean> {
  const key = workspacePath ?? "";
  const pending = fileManagerViewLoads.get(key);
  if (pending) return pending;

  const load = (async () => {
    try {
      const views = await api.listPluginViews();
      useAppStore.setState({ pluginViews: views });
      if (hasPluginView(views, FILE_MANAGER_PLUGIN_TAB)) return true;

      const { plugins } = await api.listPlugins();
      const fileManager = plugins.find(
        (plugin) => plugin.id === FILE_MANAGER_PLUGIN_TAB.pluginId,
      );
      if (
        !fileManager?.bundled ||
        !fileManager.permissions.includes("ui.view") ||
        useAppStore.getState().workspace?.path !== workspacePath ||
        !isActiveInProject(
          { ...fileManager, enabled: true },
          workspacePath,
        )
      ) {
        return false;
      }

      if (!fileManager.enabled) {
        await api.enablePlugin(fileManager.id);
      } else {
        // The host can finish booting before the bundled plugin runtime has
        // restored its view. Reloading here joins that gap and retries a failed
        // startup without changing the user's scope or permission grants.
        const result = await api.reloadPlugin(fileManager.id);
        if (result.review) return false;
      }

      const refreshedViews = await api.listPluginViews();
      useAppStore.setState({ pluginViews: refreshedViews });
      return hasPluginView(refreshedViews, FILE_MANAGER_PLUGIN_TAB);
    } catch {
      return false;
    }
  })();
  fileManagerViewLoads.set(key, load);
  try {
    return await load;
  } finally {
    if (fileManagerViewLoads.get(key) === load) fileManagerViewLoads.delete(key);
  }
}

function useResolveChatFileRef() {
  const paneSessionId = useSlotSessionId();
  const { t } = useTranslation();
  const workspacePath = useAppStore((s) => s.workspace?.path ?? null);
  const sessionId = useAppStore((s) => s.activeSessionId);
  const showToast = useAppStore((s) => s.showToast);

  return useCallback(
    async (
      path: string,
      baseDir?: string,
      options?: { allowDirectory?: boolean },
    ): Promise<ResolvedChatFileRef | null> => {
      const state = useAppStore.getState();
      const ownerId = paneSessionId || state.activeSessionId;
      const session = state.sessions.find((item) => item.id === ownerId);
      if (!sessionAllows(session ?? (ownerId?.startsWith("remote:") ? { id: ownerId } : undefined), "canUseLocalTools")) return null;
      const raw = String(path ?? "").trim();
      if (!raw) return null;
      // `./x` and `../x` are the one shape the caller resolves better than the
      // main process can: the base is the markdown file on screen, which only
      // the caller knows. Everything else is completed against the roots.
      const anchored = isDotRelative(raw)
        ? toWorkspaceRel(raw, workspacePath, baseDir)
        : null;
      let result;
      try {
        result = await api.fsResolveRef(anchored ?? raw, ownerId, options);
      } catch {
        showToast(t("chat.fileRefLookupFailed"), { variant: "error" });
        return null;
      }
      // An isolated session's files live in its worktree, which is outside the
      // plugin's project roots. A relative path would be resolved by the file
      // view against the parent checkout, so the branch copy stays absolute.
      const isolated = Boolean(session?.worktree);
      const match = result.match;
      if (!match) {
        const key = result.reason === "outside-allowed-roots"
          ? "chat.fileRefRestricted"
          : "chat.fileRefMissing";
        showToast(t(key, { name: raw }), { variant: "error" });
        return null;
      }
      if (match.root !== "workspace") {
        return {
          path: match.absolutePath,
          absolutePath: match.absolutePath,
          relativePath: null,
          inProject: false,
          primary: false,
          scratch: match.sessionScratch === true,
          ...(match.target ? { target: match.target } : {}),
        };
      }
      // A project group can hold several folders, and a relative path always
      // means the primary one, so a file from a sibling folder travels by its
      // absolute path and the file view switches to that folder (ADR 0263).
      const primary = match.projectRoot ? match.projectRoot.primary : true;
      return {
        path: primary && !isolated ? match.relativePath : match.absolutePath,
        absolutePath: match.absolutePath,
        relativePath: match.relativePath,
        inProject: true,
        primary,
        scratch: false,
        ...(match.target ? { target: match.target } : {}),
      };
    },
    [paneSessionId, sessionId, showToast, t, workspacePath],
  );
}

/**
 * Open a file reference the conversation mentioned.
 *
 * A project or session-scratch `.html` page stays with the side browser
 * (ADR 0163): it is a page to run, not a file to read. A direct click on a
 * project file starts or retries the bundled view. Older views still receive
 * literal paths only. The host viewer handles positions they cannot display.
 */
export function useOpenChatFileRef() {
  const { t } = useTranslation();
  const paneSessionId = useSlotSessionId();
  const resolveRef = useResolveChatFileRef();
  const workspacePath = useAppStore((s) => s.workspace?.path ?? null);
  const sessionId = useAppStore((s) => paneSessionId || s.activeSessionId);
  const openFile = useAppStore((s) => s.openFileInWorkPanel);
  const openUrl = useAppStore((s) => s.openUrlInWorkPanel);
  const openTab = useAppStore((s) => s.openWorkPanelTab);
  const showToast = useAppStore((s) => s.showToast);

  return useCallback(
    (
      path: string,
      baseDir?: string,
      mimeType?: string,
      options?: ChatFileOpenOptions,
    ) => {
      const line = options?.line;
      const column = options?.column;
      const destination = options?.destination;
      const hasPosition = line !== undefined || column !== undefined;
      void (async () => {
        const resolved = await resolveRef(path, baseDir, options);
        if (!resolved) return;
        const current = useAppStore.getState();
        if (
          (current.workspace?.path ?? null) !== workspacePath ||
          current.activeSessionId !== sessionId
        ) {
          return;
        }
        if (resolved.target === "directory" && !destination) {
          // A directory cannot open in the file view: browse it in the file
          // manager instead (issue #2113). An explicit destination keeps its
          // own contract below ("file-manager" already browses); the resolver
          // only reports directories when the reference itself was explicit.
          if (current.workspace?.remote) {
            showToast(t("chat.fileManagerOpenFailed"), { variant: "error" });
            return;
          }
          if (await ensureFileManagerView(workspacePath)) {
            const latest = useAppStore.getState();
            if (
              (latest.workspace?.path ?? null) !== workspacePath ||
              latest.activeSessionId !== sessionId
            ) {
              return;
            }
            openTab(
              fileManagerPluginTab(
                resolved.inProject ? resolved.path : resolved.absolutePath,
              ),
            );
            return;
          }
          showToast(t("chat.fileManagerUnavailable"), { variant: "error" });
          return;
        }
        const openInManager = (path: string) => {
          const positioned = useAppStore.getState().pluginViews.some((view) =>
            view.pluginId === FILE_MANAGER_PLUGIN_TAB.pluginId &&
            view.viewId === FILE_MANAGER_PLUGIN_TAB.viewId && view.positionedFileManager,
          );
          if (!hasPosition && !(positioned && path.startsWith("pi-file-open:"))) {
            openTab(fileManagerPluginTab(path));
            return;
          }
          const validPosition = line !== undefined && Number.isSafeInteger(line) && line > 0 &&
            (column === undefined || (Number.isSafeInteger(column) && column > 0));
          if (positioned && (!hasPosition || validPosition)) {
            const payload = { version: 1, requestId: crypto.randomUUID(), path, line, column };
            const location = "pi-file-open:v1:" + encodeURIComponent(JSON.stringify(payload));
            if (location.length <= 8192) {
              openTab(fileManagerPluginTab(location));
              return;
            }
          }
          openFile(resolved.path, mimeType, { line, column });
        };
        if (destination === "file-manager") {
          if (current.workspace?.remote) {
            showToast(t("chat.fileManagerOpenFailed"), { variant: "error" });
            return;
          }
          const ready = await ensureFileManagerView(workspacePath);
          const latest = useAppStore.getState();
          if (
            (latest.workspace?.path ?? null) !== workspacePath ||
            latest.activeSessionId !== sessionId
          ) {
            return;
          }
          if (!ready) {
            showToast(t("chat.fileManagerOpenFailed"), { variant: "error" });
            return;
          }
          openInManager(resolved.inProject ? resolved.path : resolved.absolutePath);
          return;
        }
        if (destination === "built-in-browser") {
          if (
            current.workspace?.remote ||
            !hasPluginView(current.pluginViews, BROWSER_PLUGIN_TAB)
          ) {
            showToast(t("chat.builtInBrowserUnavailable"), {
              variant: "error",
            });
            return;
          }
          openUrl(resolved.absolutePath);
          return;
        }
        if (destination === "default-browser") {
          if (current.workspace?.remote) {
            showToast(t("chat.defaultBrowserOpenFailed"), {
              variant: "error",
            });
            return;
          }
          try {
            await api.fsOpen(resolved.absolutePath, mimeType, sessionId);
          } catch {
            showToast(t("chat.defaultBrowserOpenFailed"), {
              variant: "error",
            });
          }
          return;
        }
        if (
          !current.workspace?.remote &&
          !hasPosition &&
          (resolved.inProject || resolved.scratch) &&
          isHtmlFilePath(resolved.absolutePath)
        ) {
          if (!hasPluginView(current.pluginViews, BROWSER_PLUGIN_TAB)) {
            showToast(t("panel.pluginView.failed"), { variant: "error" });
            return;
          }
          openUrl(resolved.absolutePath);
          return;
        }
        if (!current.workspace?.remote && resolved.inProject) {
          if (await ensureFileManagerView(workspacePath)) {
            const latest = useAppStore.getState();
            if (
              (latest.workspace?.path ?? null) !== workspacePath ||
              latest.activeSessionId !== sessionId
            ) {
              return;
            }
            openInManager(resolved.path);
            return;
          }
          const latest = useAppStore.getState();
          if (
            (latest.workspace?.path ?? null) !== workspacePath ||
            latest.activeSessionId !== sessionId
          ) {
            return;
          }
          showToast(t("chat.fileManagerUnavailable"), { variant: "error" });
        }
        openFile(resolved.path, mimeType, { line, column });
      })();
    },
    [
      openFile,
      openTab,
      openUrl,
      resolveRef,
      sessionId,
      showToast,
      t,
      workspacePath,
    ],
  );
}

/**
 * Show a file reference in the system file manager.
 *
 * It travels through the same completion a click uses (`useOpenChatFileRef`),
 * so a right-click never reveals a differently named file that happens to sit
 * in the same folder: a reference that matched nothing says so instead.
 */
export function useRevealChatFileRef() {
  const { t } = useTranslation();
  const resolveRef = useResolveChatFileRef();
  const paneSessionId = useSlotSessionId();
  const sessionId = useAppStore((s) => paneSessionId || s.activeSessionId);
  const showToast = useAppStore((s) => s.showToast);

  return useCallback(
    (path: string, baseDir?: string) => {
      void (async () => {
        const resolved = await resolveRef(path, baseDir);
        if (!resolved) return;
        try {
          await api.fsReveal(resolved.absolutePath, sessionId ?? undefined);
        } catch {
          showToast(t("chat.fileRevealFailed"), { variant: "error" });
        }
      })();
    },
    [resolveRef, sessionId, showToast, t],
  );
}

/**
 * Copy a reference as an address a user can paste somewhere else.
 *
 * "Full" is the absolute path, the one spelling that resolves from any working
 * directory. "Relative" is the project-relative spelling, and only a file
 * inside the open project has one: a scratch or attachment file says so
 * instead of handing back an absolute path under a name that promises
 * something else.
 */
export function useCopyChatFileRef() {
  const { t } = useTranslation();
  const resolveRef = useResolveChatFileRef();
  const showToast = useAppStore((s) => s.showToast);

  return useCallback(
    (
      path: string,
      baseDir: string | undefined,
      kind: "absolute" | "relative",
    ) => {
      void (async () => {
        const resolved = await resolveRef(path, baseDir);
        if (!resolved) return;
        const value =
          kind === "absolute" ? resolved.absolutePath : resolved.relativePath;
        if (!value) {
          showToast(t("chat.relativePathUnavailable"), { variant: "error" });
          return;
        }
        try {
          await navigator.clipboard.writeText(value);
          showToast(t("chat.copied"), { variant: "success" });
        } catch {
          showToast(t("chat.copyFailed"), { variant: "error" });
        }
      })();
    },
    [resolveRef, showToast, t],
  );
}
