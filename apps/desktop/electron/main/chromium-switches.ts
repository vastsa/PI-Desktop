export const MACOS_CHROMIUM_FEATURES = [
  "CADisplayLinkInBrowser",
  "CADisplayLinkInGpu",
] as const;

export type ChromiumCommandLine = {
  appendSwitch: (theSwitch: string, value?: string) => void;
  getSwitchValue?: (theSwitch: string) => string;
};

export function mergeChromiumFeatures(
  existing: string | undefined,
  required: readonly string[],
): string {
  const merged = new Set(
    (existing ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  );
  for (const feature of required) merged.add(feature);
  return [...merged].join(",");
}

/**
 * Apply pre-ready Chromium switches. On macOS, opt Electron into Chromium's
 * CADisplayLink VSync provider instead of legacy CVDisplayLink so ProMotion
 * WindowServer compositing paces frames with CoreAnimation.
 */
export function applyPlatformChromiumSwitches(
  commandLine: ChromiumCommandLine,
  platform: NodeJS.Platform = process.platform,
): void {
  commandLine.appendSwitch("disable-renderer-accessibility");
  if (platform !== "darwin") return;
  const existing = commandLine.getSwitchValue?.("enable-features");
  commandLine.appendSwitch(
    "enable-features",
    mergeChromiumFeatures(existing, MACOS_CHROMIUM_FEATURES),
  );
}
