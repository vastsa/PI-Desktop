import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { request } from "node:http";
import { text } from "node:stream/consumers";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browser, connectPage, desktop } from "./helpers/lan-webui-fixture.mjs";

const { createLanWebUiService } = await import("../electron/main/lan-webui/service.ts");
const { clientAddress, createPublicLogin, makeVerifier, PUBLIC_LOGIN_MAX_CLIENTS } = await import("../electron/main/lan-webui/public-auth.ts");
const address = "127.0.0.1";

async function reserve(port = 0) {
  const socket = createServer().listen(port, address);
  await once(socket, "listening");
  return { port: socket.address().port, close: () => new Promise((resolve) => socket.close(resolve)) };
}

async function setup(t, { now } = {}) {
  const reservation = await reserve();
  const { port } = reservation;
  await reservation.close();
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "lan-restart-"));
  const fixture = desktop({ dataDir });
  const launch = () => createLanWebUiService({ createRacpHost: fixture.createRacpHost, workspace: fixture.workspaceDeps, dataDir, assets: () => new Map(), sendToRenderer: () => {}, log: () => {}, now });
  let service = launch();
  t.after(async () => {
    await service.dispose();
    fixture.racpHost.dispose();
    fixture.workspace.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  const admin = (action) => service.admin(action);
  const start = () => admin({ kind: "start", address, port });
  const state = () => admin({ kind: "state" });
  const origin = `http://${address}:${port}`;
  return {
    origin, port, admin, start, state, file: join(dataDir, "lan-webui.json"), publicFile: join(dataDir, "public-webui.json"),
    async restart(beforeLaunch = () => {}) {
      await service.dispose();
      await beforeLaunch();
      service = launch();
      return state();
    },
    async pair(label) {
      const { code } = await admin({ kind: "issueCode" });
      const response = await fetch(`${origin}/pair`, {
        method: "POST", headers: { "Content-Type": "application/json", Connection: "close" }, body: JSON.stringify({ code: code.value, label }),
      });
      assert.equal(response.status, 200);
      const [cookie] = response.headers.getSetCookie()[0].split(";");
      const auth = { Cookie: cookie, Connection: "close" };
      // Keep the original cookie even after logout to test host-side revocation.
      const me = await fetch(`${origin}/session`, { headers: auth }).then((response) => response.json());
      const phone = browser(origin);
      return { id: me.access.deviceId, auth, csrf: me.csrf, connect: () => connectPage(t, origin, cookie), request: (method, path, body, extra) => phone.request(method, path, body, { ...auth, "X-CSRF-Token": me.csrf, ...extra }) };
    },
  };
}

function publicRequest(lan, host, path, { body, cookie, headers = {} } = {}) {
  const outgoing = request(lan.origin + path, {
    method: body ? "POST" : "GET",
    headers: {
      Host: host, "X-Forwarded-Proto": "https", Connection: "close", ...(cookie && { Cookie: cookie }),
      ...(body && { Origin: `https://${host}`, "Content-Type": "application/json" }), ...headers,
    },
  });
  const result = once(outgoing, "response").then(async ([response]) => ({
    status: response.statusCode, cookie: response.headers["set-cookie"]?.[0], body: JSON.parse(await text(response)),
  }));
  outgoing.end(body && JSON.stringify(body));
  return result;
}

test("public password verification bounds concurrent work and limits each client separately", async () => {
  let clock = 0;
  const password = "fixture only for login limits";
  const login = createPublicLogin(await makeVerifier(password), () => clock);
  const inFlight = login(password, "203.0.113.1");
  await assert.rejects(login(password, "203.0.113.1"), { code: "LOGIN_LIMIT", status: 429 });
  await inFlight;
  for (let attempt = 0; attempt < 5; attempt++) await assert.rejects(login("", "203.0.113.1"), { code: "LOGIN_FAILED" });
  await assert.rejects(login(password, "203.0.113.1"), { code: "LOGIN_LIMIT", status: 429 });
  await assert.rejects(login("", "203.0.113.2"), { code: "LOGIN_FAILED" }, "another address keeps its own budget");
  await login(password, "203.0.113.2");
  clock = 59_999;
  await assert.rejects(login(password, "203.0.113.1"), { code: "LOGIN_LIMIT" });
  clock = 60_000;
  await login(password, "203.0.113.1");
});

test("a successful public login clears only that client's failures", async () => {
  let clock = 0;
  const password = "fixture only for login limits";
  const login = createPublicLogin(await makeVerifier(password), () => clock);
  const client = "198.51.100.7";
  for (let attempt = 0; attempt < 4; attempt++) await assert.rejects(login("", client), { code: "LOGIN_FAILED" });
  await assert.rejects(login("", "198.51.100.8"), { code: "LOGIN_FAILED" });
  await login(password, client);
  for (let attempt = 0; attempt < 4; attempt++) await assert.rejects(login("", client), { code: "LOGIN_FAILED" });
  await login(password, client);
  for (let attempt = 0; attempt < 5; attempt++) await assert.rejects(login("", client), { code: "LOGIN_FAILED" });
  await assert.rejects(login(password, client), { code: "LOGIN_LIMIT" });
  await login(password, "198.51.100.8");
  await assert.rejects(login(password, client), { code: "LOGIN_LIMIT" });
});

test("public login failure tracking is bounded and evicts the oldest client", async () => {
  const login = createPublicLogin(await makeVerifier("fixture only for login limits"), () => 0);
  const client = (index) => `10.${(index >> 16) & 255}.${(index >> 8) & 255}.${index & 255}`;
  const fail = (index) => login("", client(index));
  for (let index = 0; index <= PUBLIC_LOGIN_MAX_CLIENTS; index++) {
    for (let attempt = 0; attempt < 5; attempt++) await assert.rejects(fail(index), { code: "LOGIN_FAILED" });
  }
  await assert.rejects(login("", client(0)), { code: "LOGIN_FAILED" }, "the oldest client was evicted");
  await assert.rejects(login("", client(1)), { code: "LOGIN_FAILED" }, "recording the evicted client evicts the next oldest");
  await assert.rejects(login("", client(PUBLIC_LOGIN_MAX_CLIENTS)), { code: "LOGIN_LIMIT" });
});

test("the password retry bucket reads the rightmost valid forwarded client address", () => {
  const forwarded = (values, remoteAddress = "127.0.0.1") => clientAddress({
    headers: {}, headersDistinct: { "x-forwarded-for": values }, socket: { remoteAddress },
  });
  assert.equal(forwarded(["203.0.113.9, 198.51.100.4"]), "198.51.100.4");
  assert.equal(forwarded(["203.0.113.9", "198.51.100.4"]), "198.51.100.4");
  assert.equal(forwarded([" 203.0.113.9 , unknown "]), "203.0.113.9");
  assert.equal(forwarded(['"203.0.113.9"']), "203.0.113.9");
  assert.equal(forwarded(["2001:0db8:0:0::1"]), "2001:db8::1");
  assert.equal(forwarded(["::ffff:192.0.2.5"]), "192.0.2.5");
  assert.equal(forwarded(["unknown"]), "127.0.0.1", "an unusable header falls back to the peer");
  assert.equal(forwarded([], "::ffff:127.0.0.1"), "127.0.0.1");
  assert.equal(clientAddress({ headers: {}, headersDistinct: {}, socket: {} }), "unknown");
});

test("public access accepts changing HTTPS hosts but isolates sessions, credentials and CSRF", { timeout: 30_000 }, async (context) => {
  const lan = await setup(context);
  const host = "work.example:8443";
  const password = "only for this test 3022";
  const enable = (value) => lan.admin({ kind: "public", action: "start", port: lan.port, password: value });
  assert.equal((await lan.state()).publicAccess.enabled, false);
  assert.equal((await enable("short")).publicAccess.error, "INVALID_PASSWORD");
  const started = await enable(password);
  assert.equal(started.running, false);
  assert.equal(started.publicAccess.running, true);
  assert.ok(!JSON.stringify(started).includes(password));
  const saved = await readFile(lan.publicFile, "utf8");
  assert.ok(!saved.includes(password));
  const login = (password, authority = host) => publicRequest(lan, authority, "/login", { body: { password, label: "Phone" } });
  for (const headers of [{ Origin: "" }, { Origin: "null" }, { Origin: "https://elsewhere.example", "X-Forwarded-Host": "elsewhere.example" },
    { Origin: "https://work.example" }, { "X-Forwarded-Proto": "", Forwarded: "proto=https" },
    { "X-Forwarded-Proto": "http" }, { "X-Forwarded-Proto": "https,http" }, { Host: "name@work.example:8443" }]) {
    assert.equal((await publicRequest(lan, host, "/login", { body: { password }, headers })).status, 403);
  }
  assert.equal((await publicRequest(lan, host, "/pair", { body: { code: "123456" } })).status, 404);
  assert.equal((await publicRequest(lan, host, "/session")).status, 401);
  assert.equal((await publicRequest(lan, host, "/v1/projects")).status, 410);
  assert.equal((await login("incorrect password")).status, 401);
  const signedIn = await login(password);
  assert.equal(signedIn.status, 200);
  assert.match(signedIn.cookie, /^__Host-pi_web=/);
  for (const flag of ["Secure", "HttpOnly", "SameSite=Strict", "Path=/"]) assert.ok(signedIn.cookie.includes(flag));
  const cookie = signedIn.cookie.split(";")[0];
  const call = (path, options = {}) => publicRequest(lan, host, path, { cookie, ...options });
  const me = (await call("/session")).body;
  assert.equal(me.label, "Phone");
  assert.equal((await lan.state()).publicAccess.devices[0].roles.join(), "owner");
  const lowered = await lan.admin({ kind: "public", action: "setRoles", id: me.access.deviceId, roles: ["controller"] });
  assert.deepEqual(lowered.publicAccess.devices[0].roles, ["controller"]);
  assert.equal((await publicRequest(lan, "work.example", "/session", { cookie })).status, 401);
  assert.equal((await publicRequest(lan, "other.example", "/session", { cookie })).status, 401);
  assert.equal((await call("/session", { headers: { Origin: "https://elsewhere.example" } })).status, 403);
  assert.equal((await call("/logout", { body: {} })).body.code, "CSRF");
  /** The page's socket as the HTTPS proxy forwards it. */
  const connect = (cookie, origin = `https://${host}`) => connectPage(context, lan.origin, cookie, { headers: { Host: host, Origin: origin, "X-Forwarded-Proto": "https" } });
  await assert.rejects(connect(cookie, "https://elsewhere.example"));
  const page = await connect(cookie);
  assert.deepEqual(page.initialized.principal.roles, ["controller"]);
  assert.ok((await page.call("session/create", { projectId: "g-a" })).session.id);
  assert.equal((await login(password, "203.0.113.22")).status, 200);
  assert.equal((await lan.state()).publicAccess.devices.length, 2);
  assert.equal((await lan.state()).devices.length, 0);
  await lan.admin({ kind: "public", action: "revoke", id: me.access.deviceId });
  assert.equal((await call("/session")).status, 401);
  await assert.rejects(page.call("project/catalog", {}));
  const next = (await login(password)).cookie.split(";")[0];
  const open = await connect(next);
  const replacement = "new password for this fixture";
  const rotated = await lan.admin({ kind: "public", action: "password", password: replacement });
  await assert.rejects(open.call("project/catalog", {}), "changing the password closes open pages");
  assert.equal(rotated.publicAccess.devices.length, 0);
  assert.equal((await call("/session", { cookie: next })).status, 401);
  assert.equal((await login(password)).status, 401);
  const beforeRestart = (await login(replacement)).cookie.split(";")[0];
  assert.equal((await lan.restart()).publicAccess.running, true);
  assert.equal((await call("/session", { cookie: beforeRestart })).status, 401);
  assert.equal((await login(replacement, "new.example")).status, 200);
  // Persisted publicUrl and Noise app devices survive a restart while browser sessions do not.
  const issued = await lan.admin({ kind: "public", action: "issueAppPairing", publicUrl: "pi.example.com" });
  assert.equal(issued.publicAccess.publicUrl, "https://pi.example.com");
  const afterUrlRestart = await lan.restart();
  assert.equal(afterUrlRestart.publicAccess.publicUrl, "https://pi.example.com");
  assert.equal(afterUrlRestart.publicAccess.appPairing, null);
  assert.deepEqual(afterUrlRestart.publicAccess.devices, []);
  await lan.admin({ kind: "public", action: "stop" });
  assert.equal((await lan.restart()).publicAccess.enabled, false);
  await assert.rejects(readFile(lan.publicFile), { code: "ENOENT" });
  await lan.start();
  assert.equal((await login(replacement)).status, 403);
  assert.equal((await (await lan.pair("LAN phone")).request("GET", "/session")).status, 200);
});

test("public login failures block only the forwarded client address", { timeout: 30_000 }, async (context) => {
  const lan = await setup(context);
  const host = "work.example";
  const password = "only for this test 3022";
  const started = await lan.admin({ kind: "public", action: "start", port: lan.port, password });
  assert.equal(started.publicAccess.running, true);
  const login = (value, forwarded) => publicRequest(lan, host, "/login", {
    body: { password: value, label: "Phone" },
    headers: forwarded ? { "X-Forwarded-For": forwarded } : {},
  });
  for (let attempt = 0; attempt < 5; attempt++) assert.equal((await login("incorrect password", "203.0.113.50")).status, 401);
  assert.equal((await login(password, "203.0.113.50")).status, 429);
  assert.equal((await login("incorrect password", "203.0.113.51")).status, 401);
  assert.equal((await login(password, "203.0.113.51")).status, 200);
  assert.equal((await login(password)).status, 200, "the loopback peer keeps its own budget");
  assert.equal((await lan.state()).publicAccess.devices.length, 2);
});

test("a public session expires after twelve hours and leaves the device list", { timeout: 30_000 }, async (t) => {
  let now = 1_800_000_000_000;
  const lan = await setup(t, { now: () => now });
  const host = "work.example";
  const password = "only for this test 3022";
  assert.equal((await lan.admin({ kind: "public", action: "start", port: lan.port, password })).publicAccess.running, true);
  const signedIn = await publicRequest(lan, host, "/login", { body: { password, label: "Phone" } });
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.cookie.split(";")[0];
  const me = () => publicRequest(lan, host, "/session", { cookie });
  assert.equal((await me()).status, 200);
  assert.equal((await lan.state()).publicAccess.devices.length, 1);
  now += 12 * 60 * 60 * 1000 - 1;
  assert.equal((await me()).status, 200);
  assert.equal((await lan.state()).publicAccess.devices.length, 1);
  now += 1;
  assert.equal((await me()).status, 401);
  assert.deepEqual((await lan.state()).publicAccess.devices, []);
});

test("public device actions report a stopped listener before validating arguments", async (t) => {
  const lan = await setup(t);
  assert.equal((await lan.admin({ kind: "public", action: "revoke" })).publicAccess.error, "NOT_RUNNING");
  assert.equal((await lan.admin({ kind: "public", action: "setRoles", id: "missing", roles: ["owner"] })).publicAccess.error, "NOT_RUNNING");
  const password = "fixture for public argument checks";
  assert.equal((await lan.admin({ kind: "public", action: "start", port: lan.port, password })).publicAccess.running, true);
  assert.equal((await lan.admin({ kind: "public", action: "revoke" })).publicAccess.error, "INVALID_ARGUMENT");
  assert.equal((await lan.admin({ kind: "public", action: "setRoles", id: 7, roles: ["owner"] })).publicAccess.error, "INVALID_ARGUMENT");
  assert.equal((await lan.admin({ kind: "public", action: "setRoles", id: "missing", roles: ["owner"] })).publicAccess.error, "NOT_FOUND");
});

test("the proxy listener recovers its own port without borrowing a LAN pairing or binding", async (context) => {
  const lan = await setup(context);
  await lan.start();
  const phone = await lan.pair("Private phone");
  const password = "fixture for two separate services";
  const start = (port) => lan.admin({ kind: "public", action: "start", port, password });
  assert.equal((await start(lan.port)).publicAccess.error, "PORT_IN_USE");
  await assert.rejects(readFile(lan.publicFile), { code: "ENOENT" });
  const reservation = await reserve();
  const { port } = reservation;
  await reservation.close();
  const upstream = { origin: `http://${address}:${port}` };
  assert.equal((await start(port)).publicAccess.running, true);
  const host = "[2001:db8::1]:8080";
  assert.equal((await publicRequest(upstream, host, "/session", { cookie: phone.auth.Cookie })).status, 401);
  const login = await publicRequest(upstream, host, "/login", { body: { password } });
  assert.equal(login.status, 200);
  assert.equal((await publicRequest(lan, `${address}:${lan.port}`, "/session", { cookie: login.cookie.split(";")[0] })).status, 401);
  let occupied;
  const restored = await lan.restart(async () => { occupied = await reserve(port); });
  await occupied.close();
  assert.equal(restored.running, true);
  assert.equal(restored.publicAccess.running, false);
  assert.equal(restored.publicAccess.error, "PORT_IN_USE");
  assert.equal((await lan.admin({ kind: "public", action: "retry" })).publicAccess.running, true);
  await lan.admin({ kind: "public", action: "stop" });
  assert.equal((await phone.request("GET", "/session")).status, 200);
  await writeFile(lan.publicFile, JSON.stringify({ version: 1, port }));
  const invalid = await lan.restart();
  assert.equal(invalid.publicAccess.running, false);
  assert.equal(invalid.publicAccess.error, "FAILED");
  assert.equal(invalid.running, true);
});

test("enabled LAN WebUI and paired browsers survive a Desktop restart", async (t) => {
  const lan = await setup(t);
  assert.equal((await lan.state()).running, false);
  assert.equal((await lan.start()).origin, lan.origin);
  const phone = await lan.pair("iPhone");
  const tablet = await lan.pair("Tablet");
  assert.deepEqual((await lan.state()).devices.map(({ roles }) => roles), [["owner"], ["owner"]]);
  await lan.admin({ kind: "setRoles", id: tablet.id, roles: ["viewer"] });
  const viewer = await tablet.connect();
  assert.equal((await viewer.call("project/catalog", {})).items.length, 2);
  await assert.rejects(viewer.call("session/create", { projectId: "g-a" }), { code: "FORBIDDEN" }, "a view-only device cannot change anything");
  await lan.admin({ kind: "setRoles", id: tablet.id, roles: ["controller"] });
  const { code } = await lan.admin({ kind: "issueCode" });

  const restored = await lan.restart();
  assert.equal(restored.origin, lan.origin, "Desktop automatically listens at the same origin");
  assert.equal(restored.code, null, "unused pairing codes do not survive a restart");
  assert.deepEqual(restored.devices.map(({ id, label }) => [id, label]), [[phone.id, "iPhone"], [tablet.id, "Tablet"]]);
  assert.deepEqual(restored.devices.map(({ roles }) => roles), [["owner"], ["controller"]]);
  assert.equal((await phone.request("GET", "/pair/status")).status, 200);
  const page = await phone.connect();
  assert.deepEqual((await page.call("project/catalog", {})).items.map(({ id }) => id), ["g-a", "g-b"]);
  assert.ok((await page.call("session/create", { projectId: "g-a" })).session.id);
  assert.equal((await phone.request("POST", "/logout", {}, { "X-CSRF-Token": "" })).body.code, "CSRF");
  assert.equal((await browser(lan.origin).request("POST", "/pair", { code: code.value }, { Connection: "close" })).body.code, "PAIRING_CLOSED");
  const saved = await readFile(lan.file, "utf8");
  assert.equal(saved.includes(phone.auth.Cookie.split("=")[1]), false, "the browser bearer credential is not stored on disk");
  assert.equal(saved.includes(phone.csrf), false, "CSRF tokens are not stored on disk");

  await lan.admin({ kind: "revoke", id: phone.id });
  assert.equal((await tablet.request("POST", "/logout", {})).status, 200);
  assert.equal((await lan.restart()).devices.length, 0);
  assert.equal((await phone.request("GET", "/session")).status, 401);
  assert.equal((await tablet.request("GET", "/session")).status, 401, "even the old cookie cannot sign back in");

  const replacement = await lan.pair("New phone");
  await lan.admin({ kind: "stop" });
  const stopped = await lan.restart();
  assert.equal(stopped.running, false);
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.port, lan.port);
  assert.equal((await lan.start()).origin, lan.origin);
  assert.equal((await replacement.request("GET", "/session")).status, 401, "explicit disable forgets all pairings");
});

test("pairings from before roles move to the nearest role and never to full control", async (t) => {
  const lan = await setup(t);
  await lan.start();
  const phone = await lan.pair("Phone");
  const restored = await lan.restart(async () => {
    const saved = JSON.parse(await readFile(lan.file, "utf8"));
    assert.equal(saved.devices[0].toolApprovals, true, "an older build can still read the file");
    const { roles: _roles, kind: _kind, toolApprovals: _approvals, ...old } = saved.devices[0];
    saved.devices = [old, { ...old, id: crypto.randomUUID(), tokenHash: "a".repeat(64), toolApprovals: false }];
    await writeFile(lan.file, JSON.stringify(saved));
  });
  assert.deepEqual(restored.devices.map(({ roles }) => roles), [["controller", "approver"], ["controller"]]);
  assert.equal((await phone.request("GET", "/session")).status, 200);
});

test("a blocked restore retains the exact binding for retry and can be turned off", async (t) => {
  const lan = await setup(t);
  assert.equal((await lan.start()).origin, lan.origin);
  const remembered = await lan.pair("Tablet");
  let blocker;
  const blockPort = async () => { blocker = await reserve(lan.port); };
  try {
    const unavailable = await lan.restart(blockPort);
    assert.equal(unavailable.enabled, true);
    assert.equal(unavailable.running, false);
    assert.equal(unavailable.port, lan.port);
    assert.equal(unavailable.error, "PORT_IN_USE");
    assert.equal(unavailable.origin, null);
  } finally {
    await blocker?.close();
    blocker = null;
  }
  assert.equal((await lan.start()).origin, lan.origin);
  assert.equal((await remembered.request("GET", "/session")).status, 200);
  try {
    assert.equal((await lan.restart(blockPort)).error, "PORT_IN_USE");
    assert.equal((await lan.admin({ kind: "stop" })).enabled, false, "an enabled but unavailable listener can be turned off");
  } finally {
    await blocker?.close();
  }
  assert.equal((await lan.restart()).running, false);
});

test("restore refuses an unsafe saved bind address instead of falling back", async (t) => {
  const lan = await setup(t);
  const unavailable = await lan.restart(() => writeFile(lan.file, JSON.stringify({
    version: 1, enabled: true, binding: { address: "0.0.0.0", port: lan.port }, devices: [],
  })));
  assert.equal(unavailable.error, "INVALID_ADDRESS");
  assert.equal(unavailable.origin, null);
  assert.equal(unavailable.running, false);
  const reservation = await reserve(lan.port);
  await reservation.close();
});

test("expired pairings cannot reopen a session after restart", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const lan = await setup(t);
  await lan.start();
  const phone = await lan.pair("iPhone");
  now += 29 * 86_400_000;
  assert.equal((await lan.restart()).devices.length, 1);
  assert.equal((await phone.request("GET", "/session")).status, 200);
  now += 86_400_000;
  assert.equal((await phone.request("GET", "/session")).status, 401);
  assert.equal((await lan.restart()).devices.length, 0);
  assert.equal((await phone.request("GET", "/session")).status, 401);
});

test("a pairing is not issued if it cannot be saved", async (t) => {
  const lan = await setup(t);
  assert.equal((await lan.start()).origin, lan.origin);
  await rm(lan.file, { force: true });
  await mkdir(lan.file); // Atomic replacement cannot write over a directory.
  const { code } = await lan.admin({ kind: "issueCode" });
  const response = await fetch(`${lan.origin}/pair`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code.value }),
  });
  assert.equal(response.status, 500);
  assert.deepEqual(response.headers.getSetCookie(), []);
  assert.deepEqual((await lan.state()).devices, []);
});
