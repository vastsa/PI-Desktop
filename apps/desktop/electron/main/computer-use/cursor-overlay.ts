import { BrowserWindow, screen } from "electron";
import { join } from "node:path";
import { IPC, type ComputerCursorEvent } from "@pi-desktop/shared";
import { getModuleDirectory } from "../module-path";
import { suppressLinuxFramelessSystemMenu } from "../frameless-system-menu";

export type ComputerCursorOverlay = {
  apply: (event: ComputerCursorEvent) => void;
  close: () => void;
};

type DrawEvent = Extract<ComputerCursorEvent, { x: number }>;
const CURSOR_SIZE = 80;

export function createComputerCursorOverlay(input: {
  log?: (message: string, data?: Record<string, unknown>) => void;
}): ComputerCursorOverlay {
  let window: BrowserWindow | null = null;
  let grantId: string | null = null;
  let ready = false;
  let pending: DrawEvent | undefined;
  let anchor: Electron.Point | undefined;

  function close(): void {
    const current = window;
    window = null;
    grantId = null;
    ready = false;
    pending = undefined;
    anchor = undefined;
    if (current && !current.isDestroyed()) current.destroy();
  }

  function draw(current: BrowserWindow, event: DrawEvent): void {
    const point = { x: Math.round(event.x), y: Math.round(event.y) };
    const dip = process.platform === "win32" ? screen.screenToDipPoint(point) : point;
    const area = screen.getDisplayNearestPoint(dip).bounds;
    const left = Math.max(area.x, Math.min(dip.x - CURSOR_SIZE / 2, area.x + area.width - CURSOR_SIZE));
    const top = Math.max(area.y, Math.min(dip.y - CURSOR_SIZE / 2, area.y + area.height - CURSOR_SIZE));
    if (!current.isVisible()) current.showInactive();
    const overlayOrigin = { x: left, y: top };
    anchor = overlayOrigin;
    current.setPosition(left, top);
    current.webContents.send(IPC.event.computerCursor, { ...event, ...dip, overlayOrigin });
  }

  function open(): void {
    const directory = getModuleDirectory(import.meta.url);
    const created = new BrowserWindow({
      width: CURSOR_SIZE,
      height: CURSOR_SIZE,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      autoHideMenuBar: true,
      ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
      webPreferences: {
        preload: join(directory, "../preload/index.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    window = created;
    suppressLinuxFramelessSystemMenu(created);
    created.setIgnoreMouseEvents(true);
    created.setAlwaysOnTop(true, "screen-saver");
    if (process.platform === "darwin") {
      created.on("moved", () => {
        if (created !== window || !anchor || !created.isVisible()) return;
        const bounds = created.getBounds();
        if (bounds.x === anchor.x && bounds.y === anchor.y) return;
        const { x, y } = anchor;
        anchor = undefined;
        created.setPosition(x, y);
      });
      created.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }
    created.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    created.webContents.on("will-navigate", (event) => event.preventDefault());
    created.webContents.on("will-redirect", (event) => event.preventDefault());
    created.on("closed", () => {
      if (window === created) close();
    });
    const dev = process.env.ELECTRON_RENDERER_URL;
    const loading = dev
      ? created.loadURL(new URL("computer-cursor.html", dev).toString())
      : created.loadFile(join(directory, "../renderer/computer-cursor.html"));
    void loading.then(() => {
      if (window !== created || created.isDestroyed()) return;
      ready = true;
      if (pending) draw(created, pending);
      pending = undefined;
    }).catch((error) => {
      if (window !== created) return;
      input.log?.("computer cursor overlay failed to open", { data: String(error) });
      close();
    });
  }

  return {
    apply(event) {
      try {
        if (event.kind === "show") {
          if (grantId !== event.grantId) close();
          grantId = event.grantId;
          pending = undefined;
          if (!window) open();
          else {
            window.hide();
            if (ready) window.webContents.send(IPC.event.computerCursor, event);
          }
          return;
        }
        if (event.grantId !== grantId || !window) return;
        if (event.kind === "hide") close();
        else if (ready) draw(window, event);
        else pending = event;
      } catch (error) {
        input.log?.("computer cursor overlay command failed", { data: String(error) });
        close();
      }
    },
    close,
  };
}
