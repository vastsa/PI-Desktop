import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { browser, desktop } from "./helpers/lan-webui-fixture.mjs";

const run = promisify(execFile);
const { createLanWebUiService } = await import("../electron/main/lan-webui/service.ts");

const ULA_NAME_PREFIX = "pi-ula";

/**
 * Creates a dummy interface carrying a real ULA address so the browser-user
 * path can be exercised end to end on an actual `fc00::/7` literal
 * (#2780 review). Requires NET_ADMIN (root in a container); the test skips
 * when the environment cannot provide the address instead of failing.
 *
 * The interface name and the ULA address are exclusive to this run (PID
 * derived), so a leftover interface from another run can never collide with
 * — or be reclaimed by — this one. Cleanup runs exactly once: it is
 * registered only after the interface exists, and a partial initialization
 * failure reclaims the interface inline instead of relying on `t.after`,
 * so the same name is never deleted twice (and a creation failure never
 * deletes anything).
 */
async function setupUlaInterface(runCommand) {
  const suffix = process.pid.toString(36);
  const name = `${ULA_NAME_PREFIX}-${suffix}`;
  // A 16-bit unique NLA keeps the address a valid ULA even for large PIDs.
  const nla = (process.pid & 0xffff).toString(16).padStart(4, "0");
  const address = `fd12:5a2d:${nla}::1`;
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

async function reserveUlaInterface(t) {
  const result = await setupUlaInterface(run);
  if (!result.ok) {
    const label = result.phase === "create"
      ? "needs a ULA-capable interface (NET_ADMIN) for the real pairing path"
      : `ULA setup incomplete (${result.reason}): skipped, interface reclaimed`;
    t.skip(label);
    return null;
  }
  t.after(result.reclaim);
  return { name: result.name, address: result.address };
}

async function reservePort(address) {
  const socket = createServer().listen(0, address);
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

test("a browser pairs over a bound ULA address and keeps using it across restarts", async (t) => {
  const reserved = await reserveUlaInterface(t);
  if (!reserved) return; // skipped — no fixture, nothing to run
  const { name: interfaceName, address } = reserved;
  const port = await reservePort(address);
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "lan-ula-"));
  const fixture = desktop();
  const launch = () => createLanWebUiService({ workspace: fixture.workspaceDeps, dataDir, assets: () => new Map(), sendToRenderer: () => {}, log: () => {} });
  let service = launch();
  t.after(async () => {
    await service.dispose();
    fixture.workspace.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  const admin = (action) => service.admin(action);
  const state = () => admin({ kind: "state" });
  const origin = `http://[${address}]:${port}`;

  // The ULA literal is offered as a bindable candidate and accepted for start.
  assert.deepEqual(
    (await state()).interfaces.filter(({ address: a }) => a === address),
    [{ address, name: interfaceName }],
  );
  assert.equal((await admin({ kind: "start", address, port })).origin, origin);

  // A browser pairs through the ULA origin and uses the API on it.
  const { code } = await admin({ kind: "issueCode" });
  const response = await fetch(`${origin}/pair`, {
    method: "POST", headers: { "Content-Type": "application/json", Connection: "close" },
    body: JSON.stringify({ code: code.value, label: "Laptop" }),
  });
  assert.equal(response.status, 200);
  const [cookie] = response.headers.getSetCookie()[0].split(";");
  const auth = { Cookie: cookie, Connection: "close" };
  const me = await fetch(`${origin}/v1/me`, { headers: auth }).then((r) => r.json());
  assert.equal((await fetch(`${origin}/v1/projects`, { headers: auth })).status, 200);
  const phone = browser(origin);
  const request = (method, path, body) => phone.request(method, path, body, {
    Cookie: cookie, "X-CSRF-Token": me.csrf,
  });

  // Restart: the exact ULA binding is restored, never a wildcard fallback,
  // and the already-paired browser keeps using the same origin.
  await service.dispose();
  service = launch();
  const restored = await state();
  assert.equal(restored.running, true);
  assert.equal(restored.address, address);
  assert.equal(restored.origin, origin);
  assert.deepEqual(restored.devices.map(({ label }) => label), ["Laptop"]);
  assert.equal((await request("GET", "/pair/status")).status, 200);
  assert.deepEqual((await request("GET", "/v1/projects")).body.items.map(({ id }) => id), ["g-a", "g-b"]);
  assert.equal((await request("POST", "/v1/sessions", { projectId: "g-a" })).status, 200);
});

// Cleanup contract for the ULA fixture, asserted through a command stub that
// only records arguments and never touches the network (#2780 review): a
// failed creation must delete nothing, and a partial initialization failure
// must reclaim exactly once — never the double delete a registered
// `t.after` cleanup would add on top of an inline reclaim.
const isLinkDel = (call) => call[0] === "ip" && call[1] === "link" && call[2] === "del";

function recordingStub(calls, failOn) {
  return async (cmd, args) => {
    const call = [cmd, ...args];
    calls.push(call);
    if (failOn(call)) throw Object.assign(new Error("stub failure"), { code: "EACCES" });
  };
}

test("ULA fixture cleanup: creation failure deletes no interface", async () => {
  const calls = [];
  const result = await setupUlaInterface(recordingStub(calls, () => true));
  assert.equal(result.ok, false);
  assert.equal(result.phase, "create");
  assert.equal(calls.filter(isLinkDel).length, 0);
  assert.deepEqual(calls, [["ip", "link", "add", calls[0][3], "type", "dummy"]]);
});

test("ULA fixture cleanup: partial initialization failure deletes exactly once", async () => {
  const calls = [];
  const result = await setupUlaInterface(recordingStub(calls, (call) => call[1] === "addr" && call[2] === "add"));
  assert.equal(result.ok, false);
  assert.equal(result.phase, "configure");
  const deletes = calls.filter(isLinkDel);
  assert.equal(deletes.length, 1);
  // Nothing runs after the reclaim: no second delete, no further setup.
  assert.equal(calls.at(-1), deletes[0]);
});
