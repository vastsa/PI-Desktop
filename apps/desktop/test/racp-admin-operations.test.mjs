import assert from "node:assert/strict";
import test from "node:test";
import { IPC, JEV_API_KEY_SECRET_REF, RACP_OPERATIONS, REDACTED_PROXY_PASSWORD } from "@pi-desktop/shared";
import { webui } from "./helpers/lan-webui-fixture.mjs";

const { createRacpBridge } = await import("../src/webui/racp-bridge.ts");
const { beginOAuthLogin } = await import("../src/lib/oauth-login-session.ts");

const SENTINEL = "sk-sentinel-9f2c71";
const PROXY_PASSWORD = "proxy-sentinel-51ab";
const owned = Object.entries(RACP_OPERATIONS).filter(([, { role }]) => role === "owner").map(([name]) => name);

/** Desktop handlers that remember what they stored and, like a careless service, quote the key back. */
async function setup(t, { roles, failing = false } = {}) {
  const settings = { theme: "dark", enterToSend: true, networkProxy: { mode: "custom", url: `socks5://me:${PROXY_PASSWORD}@10.0.0.2:1080` } };
  const received = [];
  const provider = { id: "p1", name: "One", hasSecret: true };
  const status = { loaded: true, source: "bundled", catalogPath: "/Users/someone/models.json", providerCount: 1, modelCount: 1 };
  const fixture = await webui(t);
  const login = (event, vendorId = "openai") => fixture.racpHost.observeEvent(IPC.event.providersOauth, { loginId: "login-1", vendorId, ...event });
  const quoting = (value) => {
    if (failing) throw Object.assign(new Error(`rejected key ${value}`), { errorCode: "INVALID_PARAMS" });
    return { message: `used ${value}` };
  };
  const handlers = {
    [IPC.invoke.settingsGet]: () => settings,
    [IPC.invoke.settingsSet]: (patch) => { Object.assign(settings, patch); return { ok: true }; },
    [IPC.invoke.networkProxyTest]: () => ({ ok: true }),
    [IPC.invoke.providersList]: () => ({ providers: [provider] }),
    [IPC.invoke.providersReorder]: () => ({ ok: true }),
    [IPC.invoke.providersCreate]: ({ secretValue }) => ({ provider, ...quoting(secretValue) }),
    [IPC.invoke.providersUpdate]: ({ secretValue }) => ({ provider, ...quoting(secretValue) }),
    [IPC.invoke.providersSetSecret]: ({ secretValue }) => ({ provider, ...quoting(secretValue) }),
    [IPC.invoke.providersSetModelContextPercent]: () => ({ provider }),
    [IPC.invoke.providersDelete]: () => ({ ok: true }),
    [IPC.invoke.providersTest]: () => ({ ok: true, network: "ok" }),
    [IPC.invoke.providersListModels]: ({ apiKey }) => ({ models: [], error: { nested: [quoting(apiKey)] } }),
    [IPC.invoke.providersLookupModel]: () => ({ info: null }),
    [IPC.invoke.providersRefreshModelCatalog]: () => ({ refreshed: true, status }),
    [IPC.invoke.providersModelCatalogStatus]: () => ({ status }),
    [IPC.invoke.pluginProviderCatalog]: () => [],
    [IPC.invoke.providersOauthVendors]: () => ({ vendors: [] }),
    [IPC.invoke.providersOauthStart]: (vendorId) => {
      // A flow asks its first question before its id has been returned.
      login({ kind: "prompt", request: { promptId: "q1", type: "manual_code", message: "Paste the code" } }, vendorId);
      return { loginId: "login-1" };
    },
    [IPC.invoke.providersOauthRespond]: ({ value }) => { login({ kind: "progress", message: `checking ${value}` }); return { ok: true }; },
    [IPC.invoke.providersOauthCancel]: () => { login({ kind: "cancelled" }); return { ok: true }; },
    [IPC.invoke.providersOauthDelete]: () => ({ ok: true }),
    [IPC.invoke.modelConfigImportScan]: () => ({ providers: [] }),
    [IPC.invoke.modelConfigImportRun]: () => ({ imported: 0, skipped: 0, failed: 0 }),
    [IPC.invoke.commandShellList]: () => ({ shells: [] }),
    [IPC.invoke.secretsSet]: ({ value }) => { quoting(value); return { ok: true }; },
    [IPC.invoke.secretsDelete]: () => ({ ok: true }),
    [IPC.invoke.secretsHas]: () => ({ has: true, value: SENTINEL }),
    [IPC.invoke.jevTest]: (key) => ({ ok: true, ...quoting(key) }),
  };
  fixture.handlers.set(handlers, received);
  const events = [];
  const client = await (await fixture.pair("Phone", roles)).connect({ onEvent: (event) => events.push(event) });
  await client.call("events/subscribe", { scope: "host" });
  return { ...fixture, client, events, received, settings, login };
}

const calls = [
  ["provider/list", {}],
  ["provider/reorder", { id: "p1", targetId: "p2", placement: "after" }],
  ["provider/create", { name: "New", secretValue: SENTINEL }],
  ["provider/update", { id: "p1", enabled: false, secretValue: SENTINEL }],
  ["provider/setSecret", { id: "p1", secretValue: SENTINEL }],
  ["provider/setModelContextPercent", { providerId: "p1", modelId: "m", percent: 50 }],
  ["provider/delete", { id: "p1" }],
  ["provider/testConnection", { id: "p1" }],
  ["provider/listModels", { baseUrl: "https://api.example", apiKey: SENTINEL }],
  ["provider/lookupModel", { modelId: "m" }],
  ["provider/refreshModelCatalog", {}],
  ["provider/modelCatalogStatus", {}],
  ["plugin/providerCatalog", {}],
  ["provider/oauthVendors", {}],
  ["provider/oauthStart", { vendorId: "openai" }],
  ["provider/oauthRespond", { loginId: "login-1", promptId: "q1", value: SENTINEL }],
  ["provider/oauthEvents", { loginId: "login-1", after: 0 }],
  ["provider/oauthCancel", { loginId: "login-1" }],
  ["provider/oauthDelete", { providerId: "p1" }],
  ["modelConfig/importScan", {}],
  ["modelConfig/importRun", { items: [] }],
  ["setting/get", {}],
  ["setting/set", { patch: { enterToSend: false } }],
  ["network/testProxy", { settings: { mode: "direct" } }],
  ["commandShell/list", {}],
  ["secret/set", { secretRef: JEV_API_KEY_SECRET_REF, value: SENTINEL }],
  ["secret/has", { secretRef: JEV_API_KEY_SECRET_REF }],
  ["secret/delete", { secretRef: JEV_API_KEY_SECRET_REF }],
  ["jev/test", { apiKey: SENTINEL }],
];

test("every settings operation is covered here and only an owner may call it", async (t) => {
  const { client, received } = await setup(t, { roles: ["controller", "approver"] });
  const device = ["device/list", "device/setRoles", "device/revoke", "session/revoke"];
  const covered = new Set(calls.map(([name]) => name));
  const admin = owned.filter((name) => client.supports(name) && !device.includes(name) && !/^(project|session|terminal|workspace)\//.test(name));
  assert.deepEqual(admin.filter((name) => !covered.has(name)), [], "a new owner operation needs a sentinel case");
  for (const [name, params] of calls) await assert.rejects(client.call(name, params), { code: "FORBIDDEN" }, name);
  assert.deepEqual(received, []);
});

for (const failing of [false, true]) {
  test(`no result, event, error or log returns a secret (${failing ? "failing" : "working"} handlers)`, async (t) => {
    const { client, events, logs, received } = await setup(t, { failing });
    const seen = [];
    for (const [name, params] of calls) {
      seen.push(await client.call(name, params).catch((error) => ({ name, code: error.code, message: error.message, details: error.details })));
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(events.some(({ payload }) => payload?.topic === "setting"), "other clients refetch");
    assert.ok(JSON.stringify(received).includes(SENTINEL), "the handlers did get the key");
    const output = JSON.stringify([seen, events, logs]);
    for (const secret of [SENTINEL, PROXY_PASSWORD, "/Users/someone"]) assert.equal(output.includes(secret), false, secret);
    if (failing) assert.ok(seen.some(({ code, message }) => code === "INVALID_ARGUMENT" && message.includes("***")));
  });
}

test("a phone changes one field and keeps a proxy password it never saw", async (t) => {
  const { client, settings, rendered, received } = await setup(t);
  const read = (await client.call("setting/get", {})).settings;
  assert.equal(read.networkProxy.url, `socks5://me:${REDACTED_PROXY_PASSWORD}@10.0.0.2:1080`);

  settings.theme = "light"; // Changed on Desktop after the phone read it.
  await client.call("setting/set", { patch: { enterToSend: false } });
  assert.deepEqual([settings.theme, settings.enterToSend], ["light", false]);
  assert.ok(rendered.some(([channel, payload]) => channel === IPC.event.settingsChanged && payload.refresh === true), "Desktop re-reads its snapshot");

  const save = (networkProxy) => client.call("setting/set", { patch: { networkProxy } });
  await save({ ...read.networkProxy, bypass: "localhost" });
  assert.deepEqual(settings.networkProxy, { mode: "custom", url: `socks5://me:${PROXY_PASSWORD}@10.0.0.2:1080`, bypass: "localhost" });
  const elsewhere = { mode: "custom", url: read.networkProxy.url.replace("10.0.0.2", "evil.example") };
  const before = received.length;
  await assert.rejects(save(elsewhere), { code: "INVALID_ARGUMENT" });
  await assert.rejects(client.call("network/testProxy", { settings: elsewhere }), { code: "INVALID_ARGUMENT" });
  assert.ok(!JSON.stringify(received.slice(before)).includes("evil.example"), "the saved password is not sent to another proxy");
  await save({ mode: "custom", url: "http://me:fresh@evil.example:80" });
  assert.equal(settings.networkProxy.url, "http://me:fresh@evil.example:80");
});

test("a device can write only the app keys the page manages", async (t) => {
  const { client, received } = await setup(t);
  await assert.rejects(client.call("secret/set", { secretRef: "secret:provider:p1", value: "x" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(client.call("secret/has", { secretRef: "racp-host" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(client.call("provider/update", { id: "p1", hasSecret: false }), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(received, []);
});

test("a phone signs in to a vendor account while another device sees nothing of it", { timeout: 10_000 }, async (t) => {
  const { client, pair, received, login } = await setup(t);
  // The page's own bridge and Desktop's own sign-in dialog logic, over the real connection.
  let host;
  const page = await (await pair("Page")).connect({
    onEvent: ({ kind, payload }) => { if (kind === "host.changed") host.hostChanged(payload.topic); },
  });
  await page.call("events/subscribe", { scope: "host" });
  host = createRacpBridge({ call: (operation, params) => page.call(operation, params), savedSettings: () => null, signInHint: () => "HINT" });
  const invoke = async (channel, ...args) => { const result = await host.bridge.invoke(channel, ...args); if (!result.ok) throw Object.assign(new Error(result.error.message), result.error); return result.data; };
  const session = beginOAuthLogin({ vendorId: "openai", api: {
    onOauthLogin: (listener) => host.bridge.on(IPC.event.providersOauth, listener),
    startOauthLogin: (id) => invoke(IPC.invoke.providersOauthStart, id),
    respondOauthLogin: (input) => invoke(IPC.invoke.providersOauthRespond, input),
    cancelOauthLogin: (id) => invoke(IPC.invoke.providersOauthCancel, id),
  } });
  const seen = [];
  session.subscribe((event) => seen.push(event));
  const until = async (kind) => { while (!seen.some((event) => event.kind === kind)) await new Promise((resolve) => setTimeout(resolve, 5)); };
  await until("prompt");
  assert.deepEqual(received.find(([channel]) => channel === IPC.invoke.providersOauthStart)[1], ["openai", { openBrowser: false }], "the computer opens no browser");

  login({ kind: "authUrl", url: "https://vendor.example/authorize", opened: false });
  await until("authUrl");
  assert.equal(seen.find(({ kind }) => kind === "authUrl").instructions, "HINT");
  await assert.rejects(client.call("provider/oauthEvents", { loginId: "login-1", after: 0 }), { code: "NOT_FOUND" });
  await assert.rejects(client.call("provider/oauthRespond", { loginId: "login-1", promptId: "q1", value: "x" }), { code: "NOT_FOUND" });
  await assert.rejects(client.call("provider/oauthCancel", { loginId: "login-1" }), { code: "NOT_FOUND" });

  await session.respond("q1", "http://localhost:1455/callback?code=abc");
  await until("progress");
  login({ kind: "done", providerId: "row-1", accountLabel: "me@example.com" });
  await until("done");
  assert.deepEqual(seen.map(({ kind }) => kind), ["prompt", "authUrl", "progress", "done"], "each event once, in order");
  assert.equal(seen[2].message, "checking ***");
});
