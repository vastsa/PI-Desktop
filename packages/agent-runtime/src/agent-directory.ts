import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Match Pi's agent directory without loading the SDK in Electron main. */
export function codingAgentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR;
  if (!configured) return join(homedir(), ".pi", "agent");
  if (configured === "~") return homedir();
  return /^~[/\\]/.test(configured) ? resolve(homedir(), configured.slice(2)) : resolve(configured);
}
