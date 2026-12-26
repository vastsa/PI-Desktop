import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PluginViewScope } from "@pi-desktop/shared";
import type { PluginViewOpenIntent } from "../../lib/plugin-view-open-request";
import { api } from "../../lib/api";
import { normalizeProjectPath } from "../../lib/sidebar-session-groups";
import { useAppStore } from "../../stores/app-store";

export type PluginViewSurfaceInput = {
  pluginId: string;
  viewId: string;
  /** Detach the native view while something renderer-drawn must show above it. */
  blocked?: boolean;
  sessionId?: string;
  location?: string;
  tabId?: string;
  openRequest?: PluginViewOpenIntent;
  scope?: PluginViewScope;
};

/**
 * Drive one plugin view's native surface from a placeholder element
 * (ADR 0104): open it, re-open it when the plugin's lifecycle changes, keep
 * its bounds on the placeholder, and attach it only while not blocked.
 *
 * The surface itself is a main-process `WebContentsView`, the same isolated
 * page a `ui.panel` window hosts; callers render only the placeholder. Work
 * panel tabs and sidebar plugin pages share this, so both places keep one
 * lifecycle.
 *
 * A scoped view (`contributes.views[].scope`) has one page per project or per
 * conversation. The effects re-run only when the addressed page changes, so
 * switching between two conversations of one project leaves a project page
 * attached and untouched; a global view keeps following the conversation as
 * before, since the built-in browser re-binds to it.
 */
export function usePluginViewSurface({
  pluginId,
  viewId,
  blocked = false,
  sessionId,
  location,
  tabId,
  openRequest,
  scope = "global",
}: PluginViewSurfaceInput) {
  const projectPath = useAppStore((state) =>
    normalizeProjectPath(
      state.sessions.find((session) => session.id === sessionId)?.projectPath ?? state.workspace?.path,
    ),
  );
  const page = scope === "project" ? `project:${projectPath ?? ""}` : `session:${sessionId ?? ""}`;
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const locationRef = useRef(location);
  locationRef.current = location;
  const requestRef = useRef(openRequest);
  requestRef.current = openRequest;
  const viewLocation = pluginId === "pi.browser" && viewId === "browser" ? undefined : location;
  const [failed, setFailed] = useState(false);
  /** Bumped by `retry` to open the view again after a failure. */
  const [attempt, setAttempt] = useState(0);
  const boundsFrameRef = useRef(0);
  const reportBounds = useCallback(() => {
    // Replacing a pending frame on every commit can starve bounds updates.
    if (boundsFrameRef.current) return;
    boundsFrameRef.current = requestAnimationFrame(() => {
      boundsFrameRef.current = 0;
      const surface = surfaceRef.current;
      if (!surface || failed) return;
      const rect = surface.getBoundingClientRect();
      void api.pluginViewSetBounds({
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      });
    });
  }, [failed]);

  // ResizeObserver does not cover position-only movement caused by an ancestor
  // layout or transform. Every React layout commit supplies the final rect.
  useLayoutEffect(() => {
    reportBounds();
  });

  // Create the view, and re-create it whenever the plugin's lifecycle changed
  // underneath us: a crash, a development reload, or a re-enable all destroy
  // the previous web contents while this surface stays mounted.
  useEffect(() => {
    let current = true;
    const open = () => {
      const owner = sessionRef.current;
      const request = requestRef.current;
      void api.pluginViewOpen(pluginId, viewId, {
        sessionId: owner, location: locationRef.current, tabId,
        ...(request ? { requestId: request.id, restoreOnly: request.handled === true } : {}),
      }).then(
        () => {
          if (owner && tabId && request) {
            useAppStore.getState().acknowledgePluginViewOpen(owner, tabId, request.id);
          }
          if (current) setFailed(false);
        },
        () => {
          if (current) setFailed(true);
        },
      );
    };
    open();
    const off = api.onPluginChanged((event) => {
      if (event?.pluginId && event.pluginId !== pluginId) return;
      open();
    });
    return () => {
      current = false;
      off();
    };
  }, [pluginId, viewId, page, viewLocation, tabId, openRequest?.id, attempt]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || failed) return;
    const shownFor = sessionRef.current;
    void api.pluginViewSetVisible(pluginId, viewId, !blocked, shownFor);
    return () => {
      void api.pluginViewSetVisible(pluginId, viewId, false, shownFor);
    };
  }, [pluginId, viewId, blocked, failed, page]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || failed) return;
    const observer = new ResizeObserver(reportBounds);
    observer.observe(surface);
    window.addEventListener("resize", reportBounds);
    reportBounds();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", reportBounds);
      cancelAnimationFrame(boundsFrameRef.current);
      boundsFrameRef.current = 0;
    };
  }, [pluginId, viewId, failed, reportBounds]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { surfaceRef, failed, retry };
}
