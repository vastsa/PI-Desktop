/**
 * Plugin interfaces for paired devices (ADR racp-plugin-ui). A device gets pages
 * of its own, laid out for its screen and kept in the plugin's sandbox on this
 * computer, so it never disturbs the page the user has open here.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolvePluginLocalizedString } from "@pi-desktop/plugin-sdk";
import type { ContextCardActionRequest, ContextCardGroup, PluginViewMeta } from "@pi-desktop/shared";
import type { PluginPanelTheme } from "../shared/plugin-panel-chrome";
import { BrowserCdp } from "./browser-cdp";
import { withCdpDeadline } from "./browser-cdp-deadline";
import { BROWSER_PLUGIN_ID } from "./browser-host";
import { createPluginContextCards } from "./plugin-context-cards";
import { resolveInsidePlugin, type PluginRuntime } from "./plugin-runtime";
import { listPluginViews } from "./plugin-view-catalog";
import type { PluginViewHost, PluginViewOpenRequest } from "./plugin-view-host";
import { pluginViewScope, resolvePluginViewInstance } from "./plugin-view-scope";

const MAX_PAGES = 4;
/** A device that stopped looking gives its page back. */
const UNSEEN_MS = 2 * 60_000;
const MAX_CARD_READERS = 8;

type Session = { id: string; projectPath: string | null; isolatedWorktree: boolean };
type Size = { width: number; height: number };
type Page = { id: string; device: string; title: string; cdp: BrowserCdp; seenAt: number };

const refuse = (errorCode: string, message: string) => Object.assign(new Error(message), { errorCode });

export function createRemotePluginUi({ plugins, pluginViews, pluginActiveInProject, currentWorkspacePath, locale, theme, readSession, now = Date.now }: {
  plugins: Pick<PluginRuntime, "listLoaded" | "getLoaded" | "callContextCard" | "runComposerTransform">;
  pluginViews: Pick<PluginViewHost, "openRemote" | "remotePage" | "closeRemote">;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  currentWorkspacePath: () => string | null;
  locale: () => string;
  theme: () => PluginPanelTheme;
  readSession: (sessionId: string) => Promise<Session>;
  now?: () => number;
}) {
  const pages = new Map<string, Page>();
  const readers = new Map<string, { selection: Session | null; cards: ReturnType<typeof createPluginContextCards> }>();
  let sweep: ReturnType<typeof setInterval> | null = null;

  function closePage(id: string): void {
    pages.delete(id);
    pluginViews.closeRemote(id);
    if (!pages.size && sweep) { clearInterval(sweep); sweep = null; }
  }

  async function open(device: string, title: string, size: Size, request: Omit<PluginViewOpenRequest, "locale" | "theme" | "remote">): Promise<{ pageId: string; title: string }> {
    while (pages.size >= MAX_PAGES) closePage([...pages.values()].sort((a, b) => a.seenAt - b.seenAt)[0]!.id);
    const id = randomUUID();
    pages.set(id, { id, device, title, cdp: new BrowserCdp(), seenAt: now() });
    sweep ??= setInterval(() => { for (const page of [...pages.values()]) if (now() - page.seenAt > UNSEEN_MS) closePage(page.id); }, UNSEEN_MS / 4);
    sweep.unref?.();
    try {
      await pluginViews.openRemote({ ...request, locale: locale(), theme: theme(), remote: { id, ...size } });
    } catch (error) {
      closePage(id);
      throw error;
    }
    return { pageId: id, title };
  }

  /** The plugin, allowed to show this kind of surface in this project. */
  function admitted(pluginId: string, permission: "ui.view" | "ui.panel", projectPath: string | null) {
    const loaded = plugins.getLoaded(pluginId);
    if (!loaded) throw refuse("NOT_FOUND", "the plugin is not running");
    if (!loaded.permissions.has(permission)) throw refuse("PERMISSION_DENIED", `the plugin may not use ${permission}`);
    if (!pluginActiveInProject(pluginId, projectPath)) throw refuse("NOT_FOUND", "the plugin is not active in this project");
    return loaded;
  }
  const egress = (loaded: NonNullable<ReturnType<typeof plugins.getLoaded>>) => ({
    netDomains: loaded.manifest.net?.domains?.map((domain) => String(domain)), netAnyHost: loaded.permissions.has("net.anyHost"),
  });

  function reader(device: string) {
    const known = readers.get(device);
    if (known) return known;
    if (readers.size >= MAX_CARD_READERS) readers.delete(readers.keys().next().value!);
    const next = { selection: null as Session | null } as { selection: Session | null; cards: ReturnType<typeof createPluginContextCards> };
    next.cards = createPluginContextCards({ plugins, selection: () => next.selection, currentWorkspacePath, pluginActiveInProject: (id, path) => pluginActiveInProject(id, path), locale });
    readers.set(device, next);
    return next;
  }

  return {
    async list(sessionId: string): Promise<{ views: PluginViewMeta[]; panels: Array<{ pluginId: string; title: string }> }> {
      const { projectPath } = await readSession(sessionId);
      const activeIn = (pluginId: string) => pluginActiveInProject(pluginId, projectPath);
      return {
        // The embedded browser has operations of its own.
        views: listPluginViews({ plugins, activeIn, locale: locale() }).filter(({ pluginId }) => pluginId !== BROWSER_PLUGIN_ID),
        panels: plugins.listLoaded().filter(({ manifest, permissions }) => manifest.ui?.panel && permissions.has("ui.panel") && activeIn(manifest.id))
          .map(({ manifest }) => ({ pluginId: manifest.id, title: resolvePluginLocalizedString(manifest.ui!.title, locale(), manifest.name) })),
      };
    },
    async openView(device: string, { sessionId, pluginId, viewId, ...size }: Size & { sessionId: string; pluginId: string; viewId: string }) {
      const { projectPath } = await readSession(sessionId);
      const loaded = admitted(pluginId, "ui.view", projectPath);
      const view = pluginId === BROWSER_PLUGIN_ID ? undefined : loaded.manifest.contributes?.views?.find((candidate) => candidate?.id === viewId);
      const htmlPath = view && join(loaded.path, view.entry);
      if (!view || !htmlPath || !existsSync(htmlPath)) throw refuse("NOT_FOUND", "the plugin has no such view");
      const resolved = resolvePluginViewInstance(pluginViewScope(view), { sessionId, projectPath });
      if ("error" in resolved) throw refuse("INVALID_PARAMS", resolved.error);
      return open(device, resolvePluginLocalizedString(view.title, locale(), view.id), size, { pluginId, viewId, htmlPath, context: resolved.context, ...egress(loaded) });
    },
    async openPanel(device: string, { sessionId, pluginId, ...size }: Size & { sessionId: string; pluginId: string }) {
      const { projectPath } = await readSession(sessionId);
      const loaded = admitted(pluginId, "ui.panel", projectPath);
      const { ui } = loaded.manifest;
      const htmlPath = ui?.panel ? resolveInsidePlugin(loaded.path, ui.panel) : null;
      if (!htmlPath || !existsSync(htmlPath)) throw refuse("NOT_FOUND", "the plugin has no panel");
      return open(device, resolvePluginLocalizedString(ui!.title, locale(), loaded.manifest.name), size, { pluginId, viewId: "panel", htmlPath, ...egress(loaded) });
    },
    /** Commands for a page this device opened. */
    page(device: string, pageId: string): { title: string; cdp(method: string, params: object): Promise<unknown> } {
      const page = pages.get(pageId);
      const contents = page?.device === device ? pluginViews.remotePage(pageId) : null;
      if (!page || !contents) throw refuse("NOT_FOUND", "the plugin page is closed");
      page.seenAt = now();
      return { title: page.title, cdp: (method, params) => withCdpDeadline(page, contents, () => page.cdp.send(contents, method, params), `plugin page ${method}`) };
    },
    close(device: string, pageId: string): void {
      if (pages.get(pageId)?.device === device) closePage(pageId);
    },
    async readCards(device: string, sessionId: string): Promise<ContextCardGroup[]> {
      const session = await readSession(sessionId);
      const mine = reader(device);
      mine.selection = session;
      mine.cards.selectionChanged();
      return mine.cards.read(sessionId, () => mine.selection === session);
    },
    /** Only an action this device's last read offered. */
    actOnCard: (device: string, request: ContextCardActionRequest): Promise<void> => reader(device).cards.act(request),
    transform: (input: { pluginId: string; id: string; text: string; modelKey?: string }) => plugins.runComposerTransform(input),
    /** The device was removed or lost its role. */
    drop(device: string): void {
      for (const page of [...pages.values()]) if (page.device === device) closePage(page.id);
      readers.delete(device);
    },
  };
}
export type RemotePluginUi = ReturnType<typeof createRemotePluginUi>;
