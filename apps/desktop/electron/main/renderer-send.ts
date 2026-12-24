export type SendableMainFrame = Readonly<{
  isDestroyed?: () => boolean;
}>;

export type SendableWebContents = Readonly<{
  isDestroyed: () => boolean;
  isCrashed?: () => boolean;
  mainFrame?: SendableMainFrame | null;
  send: (channel: string, ...args: unknown[]) => void;
}>;

export type SendableWindow = Readonly<{
  isDestroyed: () => boolean;
  webContents: SendableWebContents;
}>;

/**
 * Send an IPC event to the renderer only while its window, webContents, and
 * main frame are still live.
 *
 * Electron's `WebFrameMain.send` logs "Render frame was disposed before
 * WebFrameMain could be accessed" directly to stderr even when wrapped in a
 * `try/catch`, so crashed or frame-disposed states must be filtered beforehand.
 */
export function sendToLiveRenderer(
  window: SendableWindow | null | undefined,
  channel: string,
  payload: unknown,
): boolean {
  if (!window || window.isDestroyed()) {
    return false;
  }
  const contents = window.webContents;
  if (!contents || contents.isDestroyed() || contents.isCrashed?.()) {
    return false;
  }
  let mainFrame: SendableMainFrame | null | undefined;
  try {
    mainFrame = contents.mainFrame;
  } catch {
    return false;
  }
  if (!mainFrame || mainFrame.isDestroyed?.()) {
    return false;
  }
  try {
    contents.send(channel, payload);
    return true;
  } catch {
    return false;
  }
}
