/**
 * Plugin view scope (`contributes.views[].scope`).
 *
 * A view's scope decides how many live pages the host keeps for it and which
 * context each page serves: one for the app (`global`, the default and the
 * behavior every view had before scopes existed), one per project, or one
 * per conversation. Everything here is pure so the instance identity can be
 * tested without Electron.
 */
import { resolve } from "node:path";
import type { PluginViewScope } from "@pi-desktop/shared";

export type { PluginViewScope };

/** Query parameters naming the context of a scoped view's instance. */
export const PLUGIN_VIEW_SCOPE_PARAM = "piViewScope";
export const PLUGIN_VIEW_PROJECT_PARAM = "piProjectPath";
export const PLUGIN_VIEW_SESSION_PARAM = "piSessionId";

/** The context one live page serves; written into its entry URL. */
export type PluginViewContext =
  | { scope: "global" }
  | { scope: "project"; projectPath: string }
  | { scope: "session"; projectPath: string | null; sessionId: string };

export type PluginViewInstance = {
  /** Distinguishes pages of one view; absent for the single global page. */
  instance?: string;
  context: PluginViewContext;
};

/** The declared scope, defaulting to `global` like an unscoped manifest. */
export function pluginViewScope(view: { scope?: unknown } | null | undefined): PluginViewScope {
  return view?.scope === "project" || view?.scope === "session" ? view.scope : "global";
}

/**
 * The instance a request addresses, or an error when the context the scope
 * needs is missing: a project view outside any project, or a conversation
 * view without a local conversation (remote sessions are owned by another
 * host and have no local page).
 */
export function resolvePluginViewInstance(
  scope: PluginViewScope,
  current: { sessionId?: string | null; projectPath?: string | null },
): PluginViewInstance | { error: string } {
  const sessionId = String(current.sessionId ?? "").trim();
  const projectPath = String(current.projectPath ?? "").trim() || null;
  if (scope === "global") return { context: { scope } };
  if (scope === "project") {
    if (!projectPath) return { error: "INVALID_ARGUMENT: a project-scoped view needs an open project" };
    return { instance: `project:${projectPath}`, context: { scope, projectPath } };
  }
  if (!sessionId || sessionId.startsWith("remote:")) {
    return { error: "INVALID_ARGUMENT: a session-scoped view needs a local conversation" };
  }
  return { instance: `session:${sessionId}`, context: { scope, projectPath, sessionId } };
}

/** Write a page's context into its entry URL; a global page gets nothing. */
export function applyPluginViewContext(url: URL, context: PluginViewContext | undefined): void {
  if (!context || context.scope === "global") return;
  url.searchParams.set(PLUGIN_VIEW_SCOPE_PARAM, context.scope);
  if (context.projectPath) url.searchParams.set(PLUGIN_VIEW_PROJECT_PARAM, context.projectPath);
  if (context.scope === "session") url.searchParams.set(PLUGIN_VIEW_SESSION_PARAM, context.sessionId);
}

/** One spelling per project, so a removed project matches the pages it had. */
function projectIdentity(path: string): string {
  return path.startsWith("remote-project:") ? path : resolve(path);
}

/** Whether a page serves the conversation or project that just went away. */
export function pluginViewContextGone(
  context: PluginViewContext | undefined,
  gone: { sessionId: string } | { projectPath: string },
): boolean {
  if (!context || context.scope === "global") return false;
  if ("sessionId" in gone) return context.scope === "session" && context.sessionId === gone.sessionId;
  return !!context.projectPath && projectIdentity(context.projectPath) === projectIdentity(gone.projectPath);
}
