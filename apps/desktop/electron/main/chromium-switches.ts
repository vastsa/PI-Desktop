export type ChromiumCommandLine = {
  appendSwitch: (theSwitch: string, value?: string) => void;
};

/**
 * Apply pre-ready Chromium switches.
 *
 * Do not enable `CADisplayLinkInBrowser` / `CADisplayLinkInGpu` on macOS: with
 * the CADisplayLink VSync provider the main window stops presenting frames
 * after the lid is closed and reopened, while the agent keeps running, and
 * neither reloading the renderer nor minimizing restores it. Chromium's
 * default CVDisplayLink provider survives the same wake.
 */
export function applyPlatformChromiumSwitches(commandLine: ChromiumCommandLine): void {
  commandLine.appendSwitch("disable-renderer-accessibility");
}
