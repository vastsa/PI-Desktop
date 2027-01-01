/** A real `aiuo-host` on this machine's network address, reached by Desktop's own pairing and connection code. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { WebSocket } from "ws";
import { resolveHostBinary } from "../../../scripts/e2e/host.mjs";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { createBackendRouter } = await import("../electron/main/remote/backend-router.ts");
const { createRemoteHostsBoot } = await import("../electron/main/bootstrap/remote-hosts.ts");
const { pairDirectHost } = await import("../electron/main/remote/direct-pairing.ts");
const { RacpClient, base64urlnopad, generateNoiseKeyPair, noiseTransport, parsePairingUri } = await import("@pi-desktop/racp-client");

const root = join(here, "../../..");
const cli = join(root, "apps/aiuo-host/dist/cli.js");
const clientInfo = { name: "desktop-e2e", version: "1" };
const address = Object.values(networkInterfaces()).flat().find((entry) => entry && !entry.internal && entry.family === "IPv4")?.address;

async function startHost(dataDir, port = 0) {
  const child = spawn(process.execPath, [cli, "--data-dir", dataDir, "--host", address, "--port", String(port), "--host-core", resolveHostBinary(),
    "--sidecar", join(root, "packages/agent-runtime/dist-bundle/sidecar.js"), "--browse-root", dataDir, "--log-level", "error"],
  { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, HOME: dataDir, USERPROFILE: dataDir } });
  let output = "";
  const info = await new Promise((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`aiuo-host exited with ${code}: ${output}`)));
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const line = output.split("\n").find((entry) => entry.startsWith("AIUO_HOST_READY ") && entry.endsWith("}"));
      if (line) resolve(JSON.parse(line.slice("AIUO_HOST_READY ".length)));
    });
  });
  return { port: info.port, hostId: info.hostId, async stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(force);
    assert.equal(child.signalCode, null, "aiuo-host did not stop by itself");
  } };
}

test("Desktop reaches an aiuo-host over the network without SSH", { timeout: 120_000, skip: !address || process.platform === "win32" }, async (t) => {
  // Short on purpose: the Host's admin socket path has a system limit.
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "pi-direct-")));
  const desktopDir = join(dataDir, "desktop");
  const project = join(dataDir, "project");
  await mkdir(desktopDir);
  await mkdir(project);
  await writeFile(join(project, "README.md"), "# remote project\n");
  let host = await startHost(dataDir);
  const boots = [];
  t.after(async () => {
    for (const boot of boots) await boot.closeAll();
    await host.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  const openDesktop = () => {
    const boot = createRemoteHostsBoot({
      dataDir: desktopDir, clientInfo, router: createBackendRouter(), emit: () => {}, getLocalHost: () => null, log: () => {},
      encryption: { isAvailable: () => true, encryptString: (text) => Buffer.from(text), decryptString: (bytes) => bytes.toString() },
    });
    boots.push(boot);
    return boot;
  };

  // The command an owner runs on the remote machine.
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "pair", "--data-dir", dataDir], { env: { ...process.env, HOME: dataDir } });
  const code = parsePairingUri(stdout.trim());
  assert.deepEqual([code.endpoints, code.hostId], [[`ws://${address}:${host.port}/v1/racp/ws`], host.hostId]);
  assert.equal((await stat(join(dataDir, "aiuo-host/host-key.json"))).mode & 0o077, 0);

  const record = await pairDirectHost(code, { label: "Build box", clientInfo });
  await assert.rejects(pairDirectHost(code, { label: "Again", clientInfo }), { code: "REMOTE_AUTH_FAILED" }, "a code works once");
  const desktop = openDesktop();
  const summary = await desktop.addHost({ ...record, hostKey: "box" });
  assert.deepEqual([summary.connected, summary.transport], [true, "direct"]);

  // Real work through the channel: register a project, open a session, read a file, upload past one record.
  const connect = async (overrides = {}) => {
    const { hostId, hostPublicKey } = record.metadata.noise;
    const client = new RacpClient({ transport: noiseTransport({ url: record.url, hostId, hostPublicKey, token: record.deviceToken, WebSocket, ...overrides }), client: clientInfo });
    t.after(() => client.close());
    await client.connect();
    return client;
  };
  const client = await connect();
  const { project: registered } = await client.call("project/register", { path: project });
  const { session } = await client.call("session/create", { title: "Direct", projectId: registered.id });
  assert.match((await client.call("workspace/read", { sessionId: session.id, path: "README.md" })).content, /remote project/);
  await assert.rejects(client.call("turn/start", { sessionId: session.id, input: { text: "x".repeat(150_000) }, context: { requestId: "r" } }), { code: "MODEL_NOT_CONFIGURED" });

  // The views and settings a phone needs, without what a headless Host cannot do.
  const { operations } = client.initialized;
  for (const name of ["session/catalog", "session/selectModel", "provider/create", "skill/create", "device/setRoles"]) assert.ok(operations.includes(name), name);
  for (const name of ["browser/getFrame", "plugin/list", "mcp/list", "goal/start", "voice/liveStatus", "setting/set"]) assert.ok(!operations.includes(name), name);
  const [projectView] = (await client.call("project/catalog", {})).items;
  const inProject = async (more = {}) => (await client.call("session/catalog", { projectId: projectView.id, ...more })).items;
  assert.deepEqual((await inProject()).map(({ id, title }) => [id, title]), [[session.id, "Direct"]]);
  await client.call("session/organize", { sessionId: session.id, revision: (await inProject())[0].revision, name: "Renamed" });
  await client.call("session/organize", { sessionId: session.id, revision: (await inProject())[0].revision, pinned: true });
  assert.deepEqual((await inProject()).map(({ title, pinned }) => [title, pinned]), [["Renamed", true]]);

  const secret = "sk-direct-e2e-9f27";
  const { provider } = await client.call("provider/create", { name: "Local", authKind: "api_key", baseUrl: "http://127.0.0.1:9/v1", secretValue: secret, models: [{ id: "steady" }, { id: "swift" }] });
  const models = await client.call("session/models", { sessionId: session.id });
  assert.deepEqual(models.items.map(({ modelId }) => modelId).sort(), ["steady", "swift"]);
  await client.call("session/selectModel", { sessionId: session.id, providerId: provider.id, modelId: "swift", revision: models.revision });
  const conversation = await client.call("session/conversation", { sessionId: session.id });
  assert.equal(conversation.modelLabel, "swift");
  await client.call("skill/create", { skill: { name: "Greeting", description: "Says hello", body: "Say hello." } });
  const skills = await client.call("skill/list", {});
  assert.ok(skills.skills.some(({ name }) => name === "Greeting"));
  assert.doesNotMatch(JSON.stringify([provider, models, conversation, await client.call("provider/list", {})]), new RegExp(secret));

  // Nothing but the encrypted channel answers on this address.
  const plain = new WebSocket(record.url, ["pi-racp.v1.jsonrpc"], { headers: { Authorization: `Bearer ${record.deviceToken}` } });
  plain.on("error", () => {});
  assert.equal((await once(plain, "unexpected-response"))[1].statusCode, 403);
  await assert.rejects(connect({ hostPublicKey: base64urlnopad.encode(generateNoiseKeyPair().publicKey) }), { retriable: false });

  // Both sides restart: the Host keeps its key and Desktop its pairing.
  const key = await readFile(join(dataDir, "aiuo-host/host-key.json"), "utf8");
  await client.close();
  await desktop.closeAll();
  await host.stop();
  host = await startHost(dataDir, host.port);
  assert.equal(await readFile(join(dataDir, "aiuo-host/host-key.json"), "utf8"), key);
  const reopened = openDesktop();
  await reopened.open();
  const deadline = Date.now() + 20_000;
  while (!(await reopened.list())[0]?.connected) {
    assert.ok(Date.now() < deadline, "Desktop did not reconnect");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const again = await connect();
  assert.ok((await again.call("session/list", {})).sessions.some(({ id }) => id === session.id));

  assert.deepEqual((await again.call("session/catalog", {})).items.map(({ title, pinned }) => [title, pinned]), [["Renamed", true]], "names and pins survive a restart");

  // A lowered device returns with less; a removed one is refused for good.
  const { principal } = again.initialized;
  const issued = await promisify(execFile)(process.execPath, [cli, "pair", "--data-dir", dataDir], { env: { ...process.env, HOME: dataDir } });
  const second = await pairDirectHost(parsePairingUri(issued.stdout.trim()), { label: "Phone", clientInfo });
  const devices = (await again.call("device/list", {})).devices;
  assert.deepEqual(devices.map(({ label, current }) => [label, current]).sort(), [["Build box", true], ["Phone", false]]);
  await again.call("device/setRoles", { deviceId: devices.find(({ label }) => label === "Phone").id, roles: ["viewer"] });
  const phone = await connect({ token: second.deviceToken });
  await phone.call("session/catalog", {});
  await assert.rejects(phone.call("provider/list", {}), { code: "FORBIDDEN" });
  await again.call("session/revoke", { deviceId: principal.subject });
  await assert.rejects(connect(), { code: "REMOTE_AUTH_FAILED" });
});
