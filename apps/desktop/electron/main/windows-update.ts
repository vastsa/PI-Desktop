import { randomUUID } from "node:crypto";
import { createWriteStream, readFileSync } from "node:fs";
import { copyFile, mkdir, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fetchSignedRelease, releaseAssetUrl, verifyInstaller, type SignedInstaller, type UpdateTrust } from "./signed-update";

const JOB_PREFIX = "pi-desktop-update-";
const READY_ARGUMENT = "--pi-update-ready=";

export type WindowsUpdateOptions = {
  trust: UpdateTrust;
  currentVersion: string;
  tempDir: string;
  executable: string;
  dataDir: string;
  installerScript: string;
  canInstall: () => boolean;
};

function installerHashHex(source: SignedInstaller): string {
  // The PowerShell helper uses the same SHA-512 digest, in hexadecimal.
  return Buffer.from(source.sha512, "base64").toString("hex");
}

export async function beginWindowsUpdate(
  options: WindowsUpdateOptions,
  candidate: { version: string; path: string; file: SignedInstaller },
): Promise<void> {
  if (!options.canInstall()) throw new Error("Wait for active work to finish before installing the update");
  if (!(await stat(options.dataDir)).isDirectory()) throw new Error("The current application profile is unavailable");
  const oldRelease = await fetchSignedRelease(options.trust, options.currentVersion);
  const oldInstaller = oldRelease.files.find((file) => file.arch === process.arch);
  if (!oldInstaller) throw new Error("A signed recovery installer for the current version is unavailable");
  await verifyInstaller(candidate.path, candidate.file);
  const jobDir = join(options.tempDir, JOB_PREFIX + randomUUID());
  await mkdir(jobDir);
  const rollbackDir = join(jobDir, "previous");
  const incomingDir = join(jobDir, "incoming");
  await Promise.all([mkdir(rollbackDir), mkdir(incomingDir)]);
  const installerPath = join(incomingDir, candidate.file.name);
  const previous = join(rollbackDir, oldInstaller.name);
  try {
    await copyFile(candidate.path, installerPath);
    await verifyInstaller(installerPath, candidate.file);
    const response = await fetch(releaseAssetUrl(options.trust, oldRelease.version, oldInstaller.name),
      { signal: AbortSignal.timeout(180_000) });
    if (!response.ok || !response.body) throw new Error("Recovery installer download failed");
    let length = 0;
    const limits = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        length += chunk.length;
        if (length > oldInstaller.size) return done(new Error("Recovery installer is larger than advertised"));
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as never), limits, createWriteStream(previous));
    await verifyInstaller(previous, oldInstaller);
    if (!options.canInstall()) throw new Error("Wait for active work to finish before installing the update");
    const plan = {
      pid: process.pid,
      executable: options.executable,
      dataDir: options.dataDir,
      version: candidate.version,
      previousVersion: options.currentVersion,
      installer: installerPath,
      installerHash: installerHashHex(candidate.file),
      previous,
      previousHash: installerHashHex(oldInstaller),
    };
    const planPath = join(jobDir, "plan.json");
    await writeFile(planPath, JSON.stringify(plan), { flag: "wx" });
    const launcher = join(jobDir, "install.ps1");
    await copyFile(options.installerScript, launcher);
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive",
      "-File", launcher, "-PlanPath", planPath],
    { cwd: jobDir, stdio: "ignore", detached: true, windowsHide: true });
    await new Promise<void>((ready, fail) => {
      child.once("spawn", ready);
      child.once("error", fail);
    });
    child.unref();
  } catch (error) {
    // All staged files are scoped to this transaction. No installer has been launched.
    const { rm } = await import("node:fs/promises");
    await rm(jobDir, { recursive: true, force: true });
    throw error;
  }
}

/** Called only after the new packaged app opened its window and local backend. */
export async function markWindowsUpdateReady(tempDir: string, version: string): Promise<void> {
  const argument = process.argv.find((arg) => arg.startsWith(READY_ARGUMENT));
  if (!argument) return;
  const jobDir = resolve(argument.substring(READY_ARGUMENT.length));
  const parent = resolve(tempDir);
  if (!jobDir.startsWith(parent + sep + JOB_PREFIX) ||
      !/^pi-desktop-update-[0-9a-f-]{36}$/i.test(jobDir.slice(parent.length + 1))) return;
  const { readFile } = await import("node:fs/promises");
  const plan = JSON.parse(await readFile(join(jobDir, "plan.json"), "utf8"));
  if (plan.version !== version) throw new Error("Update started the wrong application version");
  const marker = join(jobDir, "ready.tmp");
  await writeFile(marker, String(process.pid), { flag: "wx" });
  await rename(marker, join(jobDir, "ready"));
}

export function readWindowsUpdateTrust(resourcesPath: string, releasesUrl: string): UpdateTrust | undefined {
  let contents: string;
  try { contents = readFileSync(join(resourcesPath, "pi-update-trust.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const trust = JSON.parse(contents) as UpdateTrust;
  if ("https://github.com/" + trust.owner + "/" + trust.repo + "/releases" !== releasesUrl ||
      typeof trust.key !== "string" || !/^[A-Za-z0-9+/]{59}=$/.test(trust.key)) {
    throw new Error("The Windows update trust configuration does not match the release source");
  }
  return trust;
}
