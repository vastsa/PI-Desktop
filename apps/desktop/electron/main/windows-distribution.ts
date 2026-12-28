import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { WindowsDistribution } from "./update-policy";

export function readWindowsDistribution(appPath: string): WindowsDistribution | undefined {
  const metadata: unknown = JSON.parse(readFileSync(join(appPath, "package.json"), "utf8"));
  if (!metadata || typeof metadata !== "object" || !("piDistribution" in metadata)) return undefined;
  const value = metadata.piDistribution;
  return value === "installed" || value === "zip" || value === "portable" ? value : undefined;
}

/** The single-file launcher runs a temporary copy of Electron, unlike the ZIP. */
export function portableLauncherDirectory(
  appPath: string,
  executable: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const distribution = readWindowsDistribution(appPath);
  if (distribution === "zip") return dirname(executable);
  if (distribution !== "portable") return undefined;
  const launcher = env.PORTABLE_EXECUTABLE_FILE;
  if (launcher && isAbsolute(launcher)) return dirname(launcher);
  const directory = env.PORTABLE_EXECUTABLE_DIR;
  return directory && isAbsolute(directory) ? directory : undefined;
}
