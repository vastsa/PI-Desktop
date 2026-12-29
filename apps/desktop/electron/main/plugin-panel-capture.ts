import type { BrowserWindow, IpcMainInvokeEvent, Rectangle, WebContents, WebContentsView } from "electron";

const MAX_EDGE = 4096;
const MAX_AREA = 8_388_608;
const MIN_INTERVAL_MS = 250;
const captures = new WeakMap<WebContents, { busy: boolean; started: number }>();
let active = 0;

function parseRegion(input: unknown): Rectangle {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 4) {
    throw new Error("invalid capture region");
  }
  const { x, y, width, height } = input as Partial<Rectangle>;
  if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number" ||
      ![x, y, width, height].every(Number.isSafeInteger) || x < 0 || y < 0 || width < 1 || height < 1 ||
      width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_AREA) {
    throw new Error("invalid capture region");
  }
  return { x, y, width, height };
}

// Window geometry is only a visibility/bounds check. Never capture the containing
// window: a docked view shares that window with chat and other host surfaces.
function viewport(sender: WebContents, windows: BrowserWindow[]) {
  for (const win of windows) {
    if (win.isDestroyed() || !win.isVisible() || win.isMinimized()) continue;
    if (win.webContents === sender) return win.getContentBounds();
    for (const child of win.contentView.children) {
      if ((child as Partial<WebContentsView>).webContents === sender && child.getVisible()) {
        return child.getBounds();
      }
    }
  }
  throw new Error("capture surface not visible");
}

export async function capturePanelRegion(
  event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
  input: unknown,
  windows: () => BrowserWindow[],
  authorized: () => boolean,
  now = performance.now(),
) {
  const { sender, senderFrame: frame } = event;
  const region = parseRegion(input);
  const prior = captures.get(sender);
  if (active >= 2 || prior?.busy || (prior && now - prior.started < MIN_INTERVAL_MS)) {
    throw new Error("capture rate limited");
  }

  function checkSurface() {
    if (sender.isDestroyed() || !authorized() || !frame || frame.detached || frame !== sender.mainFrame ||
        sender.isLoadingMainFrame() || !frame.url.startsWith("file://") ||
        sender.navigationHistory.getEntryAtIndex(0)?.url.split(/[?#]/)[0] !== frame.url.split(/[?#]/)[0] ||
        frame.framesInSubtree.some((child) => child !== frame && child.url !== "about:srcdoc" && child.url !== "about:blank")) {
      throw new Error("invalid capture sender");
    }
    const { width, height } = viewport(sender, windows());
    const zoom = sender.getZoomFactor();
    if (!Number.isFinite(zoom) || zoom <= 0 || (region.x + region.width) * zoom > width ||
        (region.y + region.height) * zoom > height) {
      throw new Error("capture outside viewport");
    }
    return zoom;
  }

  const zoom = checkSurface();
  // Electron takes DIPs. Round the edges together so neighboring CSS crops align.
  const x = Math.round(region.x * zoom);
  const y = Math.round(region.y * zoom);
  const width = Math.round((region.x + region.width) * zoom) - x;
  const height = Math.round((region.y + region.height) * zoom) - y;
  // An empty Electron rectangle can mean the entire page.
  const rect = parseRegion({ x, y, width, height });
  const state = { busy: true, started: now };
  captures.set(sender, state);
  active++;
  try {
    let image = await sender.capturePage(rect, { stayHidden: true });
    if (checkSurface() !== zoom || image.isEmpty()) throw new Error("capture unavailable");
    const size = image.getSize();
    if (size.width !== region.width || size.height !== region.height) {
      image = image.resize({ width: region.width, height: region.height });
    }
    const png = image.toPNG({ scaleFactor: 1 });
    if (!png.length) throw new Error("capture unavailable");
    return {
      dataUrl: `data:image/png;base64,${png.toString("base64")}`,
      width: region.width,
      height: region.height,
      source: "live" as const,
    };
  } finally {
    state.busy = false;
    active--;
  }
}
