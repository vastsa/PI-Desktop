import { existsSync } from "node:fs";
import { join } from "node:path";
import { getModuleDirectory } from "./module-path";

export function resolveHostBinary(): string {
  if (process.env.PI_DESKTOP_HOST_BIN && existsSync(process.env.PI_DESKTOP_HOST_BIN)) {
    return process.env.PI_DESKTOP_HOST_BIN;
  }
  const binary = `pi-desktop-host-core${process.platform === "win32" ? ".exe" : ""}`;
  const target = join(getModuleDirectory(import.meta.url), "../../../../target");
  const candidates = [
    join(process.resourcesPath || "", "bin", binary),
    join(target, "debug", binary),
    join(target, "release", binary),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("host-core binary not found. Run `cargo build -p host-core` first.");
}
