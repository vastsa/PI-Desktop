import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";
import { setupUlaInterface } from "./helpers/ula-interface-fixture.mjs";

const run = promisify(execFile);
const runNetworkCommand = process.platform === "linux"
  ? (command, args) => run("sudo", ["-n", command, ...args], { timeout: 5_000 })
  : run;

async function reservePort(address) {
  const socket = createServer().listen(0, address);
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function runChromiumProbe(electronBinary, profileDir, origin, expression) {
  await mkdir(profileDir, { recursive: true });
  const scriptPath = join(profileDir, "main.cjs");
  const source = `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "user-data"));
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 640, height: 480,
    webPreferences: { partition: "persist:ula-browser-e2e", sandbox: true,
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await window.loadURL(${JSON.stringify(`${origin}/index.html`)});
    const result = await window.webContents.executeJavaScript(${JSON.stringify(expression)});
    process.stdout.write("ULA_RESULT " + JSON.stringify(result) + "\\n");
    app.exit(0);
  } catch (error) {
    process.stderr.write(String(error && error.stack || error) + "\\n");
    app.exit(1);
  }
});
`;
  await writeFile(scriptPath, source);
  const env = { ...process.env, ELECTRON_ENABLE_LOGGING: "0" };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronBinary, [scriptPath], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const timeout = setTimeout(() => child.kill(), 30_000);
  let exitCode;
  try {
    [exitCode] = await once(child, "close");
  } finally {
    clearTimeout(timeout);
  }
  assert.equal(exitCode, 0, stderr);
  const line = stdout.split("\n").find((entry) => entry.startsWith("ULA_RESULT "));
  assert.ok(line, stdout + stderr);
  return JSON.parse(line.slice("ULA_RESULT ".length));
}

test("Chromium pairs over an IPv6 ULA and retains its authenticated session after service restart", { timeout: 90_000 }, async (t) => {
  const interfaceResult = await setupUlaInterface(runNetworkCommand);
  if (!interfaceResult.ok) {
    t.skip(`real ULA interface unavailable (${interfaceResult.reason})`);
    return;
  }
  t.after(interfaceResult.reclaim);

  const { desktop } = await import("./helpers/lan-webui-fixture.mjs");
  const { createLanWebUiService } = await import("../electron/main/lan-webui/service.ts");
  const { electronBinary } = resolveElectronBinary();
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "lan-ula-chromium-"));
  const profileDir = join(root, "profile");
  const dataDir = join(root, "data");
  let fixture = desktop({ dataDir });
  let service = createLanWebUiService({
    workspace: fixture.workspaceDeps,
    dataDir,
    assets: () => new Map([["/index.html", { type: "text/html; charset=utf-8", body: "<!doctype html><title>ULA Chromium</title>" }]]),
    sendToRenderer: () => {},
    log: () => {},
  });
  let disposed = false;
  t.after(async () => {
    if (!disposed) await service.dispose();
    fixture.workspace.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const { address } = interfaceResult;
  const port = await reservePort(address);
  const origin = `http://[${address}]:${port}`;
  const started = await service.admin({ kind: "start", address, port });
  assert.equal(started.origin, origin);
  const issued = await service.admin({ kind: "issueCode" });
  assert(issued.code?.value, "Desktop service must issue a pairing code");

  const pairExpression = `(async () => {
    const paired = await fetch("/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: ${JSON.stringify(issued.code.value)}, label: "ULA Chromium" }) });
    const me = await fetch("/v1/me");
    const projects = await fetch("/v1/projects");
    return { paired: paired.status, authenticated: me.status, projects: projects.status };
  })()`;
  const paired = await runChromiumProbe(electronBinary, profileDir, origin, pairExpression);
  assert.deepEqual(paired, { paired: 200, authenticated: 200, projects: 200 });

  await service.dispose();
  disposed = true;
  fixture = desktop({ dataDir });
  service = createLanWebUiService({
    workspace: fixture.workspaceDeps,
    dataDir,
    assets: () => new Map([["/index.html", { type: "text/html; charset=utf-8", body: "<!doctype html><title>ULA Chromium</title>" }]]),
    sendToRenderer: () => {},
    log: () => {},
  });
  const restored = await service.admin({ kind: "state" });
  assert.equal(restored.running, true);
  assert.equal(restored.address, address);
  assert.equal(restored.origin, origin);
  disposed = false;

  const afterRestart = await runChromiumProbe(
    electronBinary,
    profileDir,
    origin,
    "(async () => ({ authenticated: (await fetch('/v1/me')).status, projects: (await fetch('/v1/projects')).status }))()",
  );
  assert.deepEqual(afterRestart, { authenticated: 200, projects: 200 });
});
