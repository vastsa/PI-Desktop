import type { AgentSidecar } from "../agent-sidecar";
import type { Logger } from "../logger";

/** Process-wide OS hints only. Retry eligibility and pacing belong to the sidecar. */
export function observeNetworkRestoration({ net, powerMonitor, getSidecar, logger }: {
  net: Pick<Electron.Net, "isOnline">;
  powerMonitor: Pick<Electron.PowerMonitor, "on" | "removeListener">;
  getSidecar: () => Pick<AgentSidecar, "call"> | null;
  logger: Pick<Logger, "app">;
}): () => void {
  let online: boolean | undefined;
  let samplingFailed = false;
  let suspended = false;

  async function notify(reason: "online" | "resume"): Promise<void> {
    try {
      await getSidecar()?.call("agent.networkRestored", { reason });
    } catch {
      logger.app("runtime", "warn", "network restoration hint delivery failed", { data: { reason } });
    }
  }

  function sample(resuming = false): void {
    if (suspended) return;
    const previous = online;
    try {
      online = net.isOnline();
      samplingFailed = false;
    } catch {
      if (!samplingFailed) logger.app("runtime", "warn", "network status sampling failed");
      samplingFailed = true;
      return;
    }
    if (online && (resuming || previous === false)) void notify(resuming ? "resume" : "online");
  }

  // A delayed interval can run before the resume event after sleep. Let resume
  // take the first sample so one restoration cannot produce both hints.
  const suspend = () => { suspended = true; };
  const resume = () => {
    suspended = false;
    sample(true);
  };
  sample();
  powerMonitor.on("suspend", suspend);
  powerMonitor.on("resume", resume);
  const timer = setInterval(() => sample(), 2_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    powerMonitor.removeListener("suspend", suspend);
    powerMonitor.removeListener("resume", resume);
  };
}
