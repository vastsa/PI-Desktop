import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { writePackageManifest } from "../apps/aiuo-host/scripts/package-integrity.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const installerScript = join(root, "scripts/install-aiuo-host.sh");
const bundleInstallSh = join(root, "apps/aiuo-host/scripts/install.sh");

test("install-aiuo-host.sh passes bash syntax check and prints usage on --help", () => {
  const syntax = spawnSync("bash", ["-n", installerScript], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);

  const help = spawnSync("bash", [installerScript, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: install-aiuo-host\.sh/);
  assert.match(help.stdout, /--archive <file>/);
  assert.match(help.stdout, /--systemd/);
  assert.match(help.stdout, /--no-service/);
  assert.match(help.stdout, /--public-url <url>/);
  assert.match(help.stdout, /--force/);

  const badPort = spawnSync("bash", [installerScript, "--port", "70000"], { encoding: "utf8" });
  assert.notEqual(badPort.status, 0);
  assert.match(badPort.stderr, /Invalid --port/);

  const badPublicUrl = spawnSync("bash", [installerScript, "--public-url", "http://host.example.com"], { encoding: "utf8" });
  assert.notEqual(badPublicUrl.status, 0);
  assert.match(badPublicUrl.stderr, /Invalid --public-url/);
});

test("install-aiuo-host.sh loads saved install.env without aborting on explicit overrides under set -e", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "aiuo-host-install-env-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const dataDir = join(scratch, "data");
  const envDir = join(dataDir, "aiuo-host");
  mkdirSync(envDir, { recursive: true });
  const envFile = join(envDir, "install.env");

  // Keep SERVICE_MODE last (matching save_install_env) to exercise the exact
  // set -e trap when the final loop iteration's conditional assignment skips.
  writeFileSync(
    envFile,
    [
      "BIND_HOST=127.0.0.1",
      "BIND_PORT=70000",
      "PUBLIC_URL=http://saved.invalid",
      `BROWSE_ROOT=${scratch}`,
      "SERVICE_MODE=auto",
    ].join("\n") + "\n",
  );

  // Explicit --no-service must not exit silently inside load_saved_install_env
  // and must still inherit untouched values (BIND_PORT=70000 -> validation error).
  const inheritPort = spawnSync(
    "bash",
    [installerScript, "--data-dir", dataDir, "--no-service"],
    { encoding: "utf8", env: { ...process.env, HOME: scratch, AIUO_HOST_PUBLIC_URL: "" } },
  );
  assert.notEqual(inheritPort.status, 0);
  assert.match(inheritPort.stderr, /Invalid --port: 70000/);

  // Overriding --port together with --systemd must still inherit PUBLIC_URL.
  const inheritPublicUrl = spawnSync(
    "bash",
    [installerScript, "--data-dir", dataDir, "--port", "9443", "--systemd"],
    { encoding: "utf8", env: { ...process.env, HOME: scratch, AIUO_HOST_PUBLIC_URL: "" } },
  );
  assert.notEqual(inheritPublicUrl.status, 0);
  assert.match(inheritPublicUrl.stderr, /Invalid --public-url: http:\/\/saved\.invalid/);

  // Valid saved config + explicit --no-service / --systemd (even without a
  // trailing newline or with empty SERVICE_MODE) must proceed past option loading.
  const expectedPostLoadError =
    process.platform === "linux" ? /Archive not found/ : /Only Linux servers are supported/;
  const missingArchive = join(scratch, "missing.tar.gz");
  for (const content of [
    `BIND_HOST=0.0.0.0\nBIND_PORT=9443\nPUBLIC_URL=https://host.example.com\nBROWSE_ROOT=${scratch}\nSERVICE_MODE=auto\n`,
    `BIND_HOST=0.0.0.0\nBIND_PORT=9443\nPUBLIC_URL=https://host.example.com\nBROWSE_ROOT=${scratch}\nSERVICE_MODE=`,
  ]) {
    writeFileSync(envFile, content);
    for (const flag of ["--no-service", "--no-systemd", "--systemd"]) {
      const result = spawnSync(
        "bash",
        [installerScript, "--data-dir", dataDir, "--archive", missingArchive, flag],
        { encoding: "utf8", env: { ...process.env, HOME: scratch, AIUO_HOST_PUBLIC_URL: "" } },
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, expectedPostLoadError, `flag=${flag} stderr=${result.stderr}`);
    }
  }
});

test("install-aiuo-host.sh refuses non-Linux hosts before downloading", { skip: process.platform === "linux" }, () => {
  const result = spawnSync("bash", [installerScript], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Only Linux servers are supported/);
});

test("install-aiuo-host.sh installs a verified local archive and exposes aiuo-host wrapper", { skip: process.platform !== "linux" }, (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "aiuo-host-install-script-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const bundleDir = join(scratch, "aiuo-host-0.0.0-test-linux-x64");
  mkdirSync(join(bundleDir, "bin"), { recursive: true });
  cpSync(process.execPath, join(bundleDir, "bin/node"));
  chmodSync(join(bundleDir, "bin/node"), 0o755);
  writeFileSync(join(bundleDir, "bin/pi-desktop-host-core"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bundleDir, "bin/pi-desktop-host-core"), 0o755);
  writeFileSync(
    join(bundleDir, "aiuo-host.js"),
    'console.log(JSON.stringify({ dataDir: process.env.AIUO_HOST_DATA_DIR, args: process.argv.slice(2) }));\n',
  );
  writeFileSync(
    join(bundleDir, "bin/aiuo-host"),
    '#!/bin/sh\nset -eu\nhere=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)\nexec "$here/node" "$here/../aiuo-host.js" "$@"\n',
  );
  chmodSync(join(bundleDir, "bin/aiuo-host"), 0o755);
  cpSync(bundleInstallSh, join(bundleDir, "install.sh"));
  chmodSync(join(bundleDir, "install.sh"), 0o755);
  writePackageManifest(bundleDir);

  const archive = join(scratch, "aiuo-host-0.0.0-test-linux-x64.tar.gz");
  const tarResult = spawnSync("tar", ["-czf", archive, "-C", scratch, "aiuo-host-0.0.0-test-linux-x64"], { encoding: "utf8" });
  assert.equal(tarResult.status, 0, tarResult.stderr);
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
  writeFileSync(`${archive}.sha256`, `${digest}  aiuo-host-0.0.0-test-linux-x64.tar.gz\n`);

  const installDir = join(scratch, "runtime");
  const dataDir = join(scratch, "data");
  const binDir = join(scratch, "bin");
  const run = spawnSync(
    "bash",
    [installerScript, "--archive", archive, "--install-dir", installDir, "--data-dir", dataDir, "--bin-dir", binDir, "--no-service"],
    { encoding: "utf8", env: { ...process.env, HOME: scratch } },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(readlinkSync(join(installDir, "current")), /sha256-[a-f0-9]{64}$/);
  assert.equal(statSync(dataDir).mode & 0o077, 0);

  const wrapper = join(binDir, "aiuo-host");
  const exec = spawnSync(wrapper, ["--version-probe"], {
    encoding: "utf8",
    env: { ...process.env, AIUO_HOST_DATA_DIR: "", PI_DESKTOP_DATA_DIR: "" },
  });
  assert.equal(exec.status, 0, exec.stderr);
  assert.deepEqual(JSON.parse(exec.stdout), { dataDir, args: ["--version-probe"] });
});

test("install-aiuo-host.sh starts a detached background daemon by default when systemd is unavailable", { skip: process.platform !== "linux" }, (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "aiuo-host-install-daemon-"));
  let daemonPid = null;
  t.after(() => {
    if (daemonPid) {
      try {
        process.kill(daemonPid, "SIGTERM");
      } catch {
        // already exited
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  });

  const bundleDir = join(scratch, "aiuo-host-0.0.0-daemon-linux-x64");
  mkdirSync(join(bundleDir, "bin"), { recursive: true });
  cpSync(process.execPath, join(bundleDir, "bin/node"));
  chmodSync(join(bundleDir, "bin/node"), 0o755);
  writeFileSync(join(bundleDir, "bin/pi-desktop-host-core"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bundleDir, "bin/pi-desktop-host-core"), 0o755);
  writeFileSync(
    join(bundleDir, "aiuo-host.js"),
    'console.log("STARTED " + JSON.stringify({ publicUrl: process.env.AIUO_HOST_PUBLIC_URL ?? null, args: process.argv.slice(2) })); setInterval(() => {}, 60000);\n',
  );
  writeFileSync(
    join(bundleDir, "bin/aiuo-host"),
    '#!/bin/sh\nset -eu\nhere=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)\nexec "$here/node" "$here/../aiuo-host.js" "$@"\n',
  );
  chmodSync(join(bundleDir, "bin/aiuo-host"), 0o755);
  cpSync(bundleInstallSh, join(bundleDir, "install.sh"));
  chmodSync(join(bundleDir, "install.sh"), 0o755);
  writePackageManifest(bundleDir);

  const archive = join(scratch, "aiuo-host-0.0.0-daemon-linux-x64.tar.gz");
  const tarResult = spawnSync("tar", ["-czf", archive, "-C", scratch, "aiuo-host-0.0.0-daemon-linux-x64"], { encoding: "utf8" });
  assert.equal(tarResult.status, 0, tarResult.stderr);
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
  writeFileSync(`${archive}.sha256`, `${digest}  aiuo-host-0.0.0-daemon-linux-x64.tar.gz\n`);

  const installDir = join(scratch, "runtime");
  const dataDir = join(scratch, "data");
  const binDir = join(scratch, "bin");
  // Hide systemctl so the test exercises the detached background daemon path even on systemd Linux runners.
  const noSystemdBin = join(scratch, "empty-bin");
  mkdirSync(noSystemdBin, { recursive: true });
  writeFileSync(join(noSystemdBin, "systemctl"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(noSystemdBin, "systemctl"), 0o755);

  const run = spawnSync(
    "bash",
    [installerScript, "--archive", archive, "--install-dir", installDir, "--data-dir", dataDir, "--bin-dir", binDir, "--public-url", "https://host.example.com"],
    { encoding: "utf8", env: { ...process.env, HOME: scratch, PATH: `${noSystemdBin}:${process.env.PATH ?? ""}` } },
  );
  assert.equal(run.status, 0, run.stderr);
  daemonPid = Number(readFileSync(join(dataDir, "aiuo-host.pid"), "utf8").trim());
  assert.ok(Number.isInteger(daemonPid) && daemonPid > 0);
  // Process must remain alive after the installer exits.
  assert.doesNotThrow(() => process.kill(daemonPid, 0));
  const logText = readFileSync(join(dataDir, "aiuo-host.log"), "utf8");
  assert.match(logText, /"publicUrl":"https:\/\/host\.example\.com"/);

  // Re-running without --public-url must preserve the saved public URL from install.env.
  const upgrade = spawnSync(
    "bash",
    [installerScript, "--archive", archive, "--install-dir", installDir, "--data-dir", dataDir, "--bin-dir", binDir, "--force"],
    { encoding: "utf8", env: { ...process.env, HOME: scratch, PATH: `${noSystemdBin}:${process.env.PATH ?? ""}` } },
  );
  assert.equal(upgrade.status, 0, upgrade.stderr);
  daemonPid = Number(readFileSync(join(dataDir, "aiuo-host.pid"), "utf8").trim());
  assert.ok(Number.isInteger(daemonPid) && daemonPid > 0);
  const envText = readFileSync(join(dataDir, "aiuo-host/install.env"), "utf8");
  assert.match(envText, /^PUBLIC_URL=https:\/\/host\.example\.com$/m);

  // Re-running with explicit --no-service must succeed, update SERVICE_MODE,
  // and still preserve the saved PUBLIC_URL.
  const overrideService = spawnSync(
    "bash",
    [installerScript, "--archive", archive, "--install-dir", installDir, "--data-dir", dataDir, "--bin-dir", binDir, "--no-service", "--force"],
    { encoding: "utf8", env: { ...process.env, HOME: scratch, PATH: `${noSystemdBin}:${process.env.PATH ?? ""}` } },
  );
  assert.equal(overrideService.status, 0, overrideService.stderr);
  const updatedEnvText = readFileSync(join(dataDir, "aiuo-host/install.env"), "utf8");
  assert.match(updatedEnvText, /^SERVICE_MODE=none$/m);
  assert.match(updatedEnvText, /^PUBLIC_URL=https:\/\/host\.example\.com$/m);
});
