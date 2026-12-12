import { randomBytes } from "node:crypto";

const ULA_NAME_PREFIX = "pi-ula";

/**
 * Create an isolated ULA interface fixture. The random name is exclusive to
 * this run; cleanup is registered only after creation succeeds and guarded
 * against duplicate deletion after partial initialization failures.
 */
export async function setupUlaInterface(runCommand, runId = randomBytes(11)) {
  const suffix = runId.subarray(0, 6).toString("base64url");
  const name = `${ULA_NAME_PREFIX}-${suffix}`;
  const globalId = runId.subarray(6).toString("hex");
  const address = [
    `fd${globalId.slice(0, 2)}`,
    globalId.slice(2, 6),
    `${globalId.slice(6, 10)}::1`,
  ].join(":");
  let reclaimed = false;
  const reclaim = async () => {
    if (reclaimed) return;
    reclaimed = true;
    await runCommand("ip", ["link", "del", name]).catch(() => {});
  };
  try {
    await runCommand("ip", ["link", "add", name, "type", "dummy"]);
  } catch (error) {
    return { ok: false, phase: "create", reason: error?.code ?? "unknown" };
  }
  try {
    await runCommand("ip", ["addr", "add", `${address}/64`, "dev", name]);
    await runCommand("ip", ["link", "set", name, "up"]);
  } catch (error) {
    await reclaim();
    return { ok: false, phase: "configure", reason: error?.code ?? "unknown" };
  }
  return { ok: true, name, address, reclaim };
}
