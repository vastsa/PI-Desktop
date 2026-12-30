import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { glob, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { IPC, JEV_API_KEY_SECRET_REF, RACP_OPERATIONS, REDACTED_PROXY_PASSWORD, REDACTED_VALUE } from "@pi-desktop/shared";
import { webui } from "./helpers/lan-webui-fixture.mjs";

const { createRacpBridge } = await import("../src/webui/racp-bridge.ts");
const { mcpLoginApi } = await import("../src/lib/mcp-login-api.ts");
const { beginOAuthLogin } = await import("../src/lib/oauth-login-session.ts");

const SENTINEL = "sk-sentinel-9f2c71";
const PROXY_PASSWORD = "proxy-sentinel-51ab";
const MCP_KEY = "mcp-sentinel-77de";
const IMPORT_KEY = "import-sentinel-08bb";
const PLUGIN_KEY = "plugin-sentinel-c41e";
const owned = Object.entries(RACP_OPERATIONS).filter(([, { role }]) => role === "owner").map(([name]) => name);

/** Desktop handlers that remember what they stored and, like a careless service, quote the key back. */
async function setup(t, { roles, failing = false } = {}) {
  const settings = { theme: "dark", enterToSend: true, networkProxy: { mode: "custom", url: `socks5://me:${PROXY_PASSWORD}@10.0.0.2:1080` } };
  const received = [];
  const server = { id: "docs", label: "Docs", transport: "http", url: "https://mcp.example/v1", headers: { Authorization: `Bearer ${MCP_KEY}` }, enabled: true };
  const candidate = { source: "cursor-global", sourcePath: "/x/mcp.json", rawKey: "git", id: "git", transport: "stdio", command: "npx", env: { TOKEN: IMPORT_KEY }, warnings: [] };
  const plugin = { id: "acme.search", name: "Search", version: "1.0.0", enabled: true, permissions: [], settings: [
    { key: "apiKey", type: "string", title: "API key", value: PLUGIN_KEY }, { key: "limit", type: "number", title: "Limit", value: 5 }] };
  const installed = () => ({ plugin: structuredClone(plugin), upgraded: false, permissionDiff: [] });
  const provider = { id: "p1", name: "One", hasSecret: true };
  const status = { loaded: true, source: "bundled", catalogPath: "/Users/someone/models.json", providerCount: 1, modelCount: 1 };
  const fixture = await webui(t);
  const login = (event, vendorId = "openai") => fixture.racpHost.observeEvent(IPC.event.providersOauth, { loginId: "login-1", vendorId, ...event });
  const mcpLogin = (event, serverId = "docs") => fixture.racpHost.observeEvent(IPC.event.mcpOauth, { loginId: "mcp-login", serverId, ...event });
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
    [IPC.invoke.mcpList]: () => ({ servers: [structuredClone(server)], statuses: [{ serverId: "docs", state: "failed", toolCount: 0, message: `401 for Bearer ${MCP_KEY}`, updatedAt: 0 }] }),
    [IPC.invoke.mcpUpsert]: (next) => {
      if (failing) throw new Error(`cannot connect with ${JSON.stringify(next.headers)}`);
      Object.assign(server, next);
      return { server: { ...server } };
    },
    [IPC.invoke.mcpTest]: () => ({ status: { serverId: "docs", state: "failed", toolCount: 0, message: `sent Bearer ${MCP_KEY}`, updatedAt: 0 } }),
    [IPC.invoke.mcpTransfer]: () => ({ server: { ...server } }),
    [IPC.invoke.mcpImportScan]: () => ({ candidates: [structuredClone(candidate)], sources: [] }),
    [IPC.invoke.mcpImportRun]: ({ items }) => ({ imported: items.map((item) => ({ item, server: item })), skipped: [], failed: items.map((item) => ({ item, error: `bad ${item.env.TOKEN}` })) }),
    ...Object.fromEntries(["mcpRemove", "mcpSetEnabled", "mcpSetScope", "mcpMarketSearch", "projectGroupList", "agentInstructionsGet", "agentInstructionsSave",
      ...Object.keys(IPC.invoke).filter((name) => /^(skill|subagent)[A-Z]/.test(name))].map((name) => [IPC.invoke[name], () => ({ ok: true })])),
    [IPC.invoke.providersOauthVendors]: () => ({ vendors: [] }),
    [IPC.invoke.providersOauthStart]: (vendorId) => {
      // A flow asks its first question before its id has been returned.
      login({ kind: "prompt", request: { promptId: "q1", type: "manual_code", message: "Paste the code" } }, vendorId);
      return { loginId: "login-1" };
    },
    [IPC.invoke.providersOauthRespond]: ({ value }) => { login({ kind: "progress", message: `checking ${value}` }); return { ok: true }; },
    [IPC.invoke.providersOauthCancel]: () => { login({ kind: "cancelled" }); return { ok: true }; },
    [IPC.invoke.providersOauthDelete]: () => ({ ok: true }),
    [IPC.invoke.mcpOauthStart]: ({ id }) => { mcpLogin({ kind: "authUrl", url: "https://auth.example/authorize", opened: false }, id); return { ok: true, loginId: "mcp-login" }; },
    [IPC.invoke.mcpOauthRespond]: ({ url }) => { mcpLogin({ kind: "progress", message: `got ${url}` }); return { ok: url.includes("state=right") }; },
    [IPC.invoke.mcpOauthCancel]: () => { mcpLogin({ kind: "cancelled" }); return { ok: true }; },
    ...Object.fromEntries(["pluginEnable", "pluginDisable", "pluginUninstall", "pluginSetAutoUpdate", "pluginSetScope", "pluginReload", "pluginReloadConfirm",
      ...Object.keys(IPC.invoke).filter((name) => /^market[A-Z]/.test(name))].map((name) => [IPC.invoke[name], () => ({ ok: true })])),
    [IPC.invoke.pluginList]: () => ({ plugins: [structuredClone(plugin)] }),
    [IPC.invoke.pluginServices]: () => [],
    ...Object.fromEntries(Object.keys(IPC.invoke).filter((name) => /^scheduled[A-Z]/.test(name)).map((name) => [IPC.invoke[name], () => ({ ok: true })])),
    ...Object.fromEntries(Object.keys(IPC.invoke).filter((name) => /^(updates|storage|browserCookies|computer|notification)[A-Z]/.test(name)).map((name) => [IPC.invoke[name], () => ({ ok: true })])),
    // Each quotes what it was given, as a storage server or an SSH client may.
    ...Object.fromEntries(Object.keys(IPC.invoke).filter((name) => /^(configSync|remoteHost)[A-Z]/.test(name)).map((name) => [IPC.invoke[name], (input) => quoting(JSON.stringify(input ?? {}))])),
    ...Object.fromEntries(Object.keys(IPC.invoke).filter((name) => /^(project(Group|Memory|Remove)|sessionImport|worktreeSetupCommand|voice(Get|Download|Delete|Update))/.test(name)).map((name) => [IPC.invoke[name], () => ({ ok: true })])),
    // Git repeats the address it was given.
    [IPC.invoke.projectCloneCheckout]: ({ url }) => { if (failing) throw new Error(`fatal: unable to access '${url}'`); return { path: "/work/a", name: "a" }; },
    [IPC.invoke.scheduledExecute]: () => ({ sessionId: "s-run", runId: "run-1" }),
    [IPC.invoke.projectList]: () => ({ projects: [{ id: 1, path: "/work/a", name: "a", pinned: false, createdAt: 0, lastOpenedAt: 0 }] }),
    [IPC.invoke.sessionList]: () => ({ sessions: [
      { id: "s-a1", title: "Fix login", projectPath: "/work/a", mode: "agent", updatedAt: "2026-11-01", permissionMode: "auto" },
      { id: "s-run", title: "Nightly", mode: "agent", updatedAt: "2026-11-02", scheduledRun: true },
    ] }),
    [IPC.invoke.pluginSettingsGet]: () => ({ settings: structuredClone(plugin.settings) }),
    [IPC.invoke.pluginSettingsSet]: ({ settings: next }) => {
      if (failing) throw new Error(`invalid value ${next.apiKey}`);
      for (const setting of plugin.settings) if (setting.key in next) setting.value = next[setting.key];
      return { settings: structuredClone(plugin.settings) };
    },
    [IPC.invoke.marketInstall]: ({ id }) => {
      const report = (more) => fixture.racpHost.observeEvent(IPC.event.pluginInstallProgress, { pluginId: id, version: "1.0.0", phase: "download", ...more });
      report({ receivedBytes: 10, totalBytes: 100 });
      if (id !== "acme.broken") return { result: installed() };
      report({ error: "no mirror answered", tried: [{ source: "mirror-a", url: "https://a.example/x", error: "timeout" }] });
      throw new Error("no mirror answered");
    },
    [IPC.invoke.marketCheckUpdates]: () => ({ updates: [], plugins: [structuredClone(plugin)] }),
    [IPC.invoke.marketApplyUpdates]: () => ({ results: [installed()], plugins: [structuredClone(plugin)] }),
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
  return { ...fixture, client, events, received, settings, login, mcpLogin, server, plugin };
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
  ["projectGroup/list", {}],
  ["mcp/list", {}],
  ["mcp/upsert", { server: { id: "docs", transport: "http", url: "https://mcp.example/v1", headers: { Authorization: REDACTED_VALUE } } }],
  ["mcp/remove", { id: "docs" }],
  ["mcp/setEnabled", { id: "docs", enabled: false }],
  ["mcp/setScope", { id: "docs", scope: { mode: "global", projects: [] } }],
  ["mcp/transfer", { id: "docs", from: { level: "global" }, to: { level: "project", projectPath: "/work/a" } }],
  ["mcp/test", { id: "docs" }],
  ["mcp/oauthStart", { id: "docs", level: "global" }],
  ["mcp/oauthRespond", { loginId: "mcp-login", url: SENTINEL }],
  ["mcp/oauthEvents", { loginId: "mcp-login", after: 0 }],
  ["mcp/oauthCancel", { loginId: "mcp-login" }],
  ["mcp/marketSearch", { query: "git", sources: [] }],
  ["mcp/importScan", {}],
  ["mcp/importRun", { level: "global", items: [{ source: "cursor-global", sourcePath: "/x/mcp.json", rawKey: "git", id: "git", transport: "stdio", command: "npx", env: { TOKEN: REDACTED_VALUE } }] }],
  ["skill/list", { level: "global" }],
  ["skill/builtinList", {}],
  ["skill/builtinSetEnabled", { id: "x", enabled: true }],
  ["skill/read", { id: "x" }],
  ["skill/create", { skill: { name: "x" } }],
  ["skill/update", { id: "x", skill: { name: "y" } }],
  ["skill/remove", { id: "x" }],
  ["skill/setEnabled", { id: "x", enabled: true }],
  ["skill/setScope", { id: "x", scope: { mode: "global", projects: [] } }],
  ["skill/transfer", { id: "x", from: { level: "global" }, to: { level: "project", projectPath: "/work/a" } }],
  ["skill/marketSearch", { query: "x", sources: [] }],
  ["skill/marketFetch", { entry: { id: "x", name: "x", url: "https://example.com/SKILL.md" } }],
  ["skill/importScan", {}],
  ["skill/importRun", { level: "global", items: [] }],
  ["subagent/list", {}],
  ["subagent/catalog", { mode: "agent" }],
  ["subagent/read", { id: "x" }],
  ["subagent/create", { subagent: { name: "x" } }],
  ["subagent/update", { id: "x", subagent: { description: "y" } }],
  ["subagent/remove", { id: "x" }],
  ["subagent/setEnabled", { id: "x", enabled: true }],
  ["subagent/setBuiltinEnabled", { id: "x", enabled: true }],
  ["subagent/setScope", { id: "x", scope: { mode: "global", projects: [] } }],
  ["agent/instructionsGet", {}],
  ["agent/instructionsSave", { scope: "global", content: "Be brief." }],
  ["provider/oauthVendors", {}],
  ["provider/oauthStart", { vendorId: "openai" }],
  ["provider/oauthRespond", { loginId: "login-1", promptId: "q1", value: SENTINEL }],
  ["provider/oauthEvents", { loginId: "login-1", after: 0 }],
  ["provider/oauthCancel", { loginId: "login-1" }],
  ["provider/oauthDelete", { providerId: "p1" }],
  ["plugin/list", {}],
  ["plugin/services", {}],
  ["plugin/themes", {}],
  ["plugin/scenicThemesDestinations", {}],
  ["plugin/scenicThemesSetBlur", { pluginId: "acme.search", themeId: "plugin:acme.search:sea", blur: 4 }],
  ["plugin/enable", { id: "acme.search" }],
  ["plugin/disable", { id: "acme.search" }],
  ["plugin/uninstall", { id: "acme.search" }],
  ["plugin/setAutoUpdate", { id: "acme.search", enabled: true }],
  ["plugin/setScope", { id: "acme.search", scope: { mode: "global", projects: [] } }],
  ["plugin/settingsGet", { id: "acme.search" }],
  ["plugin/settingsSet", { id: "acme.search", settings: { apiKey: REDACTED_VALUE, limit: 6 } }],
  ["plugin/settingsSet", { id: "acme.search", settings: { apiKey: SENTINEL } }],
  ["plugin/installFromPackage", { attachmentId: "att_missing" }],
  ["skill/import", { attachmentId: "att_missing", level: "global" }],
  ["plugin/reload", { id: "acme.search" }],
  ["plugin/reloadConfirm", { id: "acme.search", grantedPermissions: ["fs.read"] }],
  ["market/refresh", { force: true }],
  ["market/search", { query: "x" }],
  ["market/browse", { query: { sort: "popular", page: 1 } }],
  ["market/getDetail", { id: "acme.search" }],
  ["market/install", { id: "acme.search", grantedPermissions: [] }],
  ["market/installProgress", { id: "acme.search" }],
  ["market/cancelInstall", { id: "acme.search" }],
  ["market/checkUpdates", {}],
  ["market/applyUpdates", { onlyAuto: true }],
  ["market/reviewSummaries", { pluginIds: ["acme.search"] }],
  ["market/reviewTickers", { pluginIds: ["acme.search"] }],
  ["market/reviews", { query: { pluginId: "acme.search" } }],
  ["scheduled/list", {}],
  ["scheduled/create", { title: "Nightly", prompt: "Check it", cadence: "daily", schedule: { hour: 9, minute: 0, weekday: 0 }, permissionMode: "ask", providerId: null }],
  ["scheduled/update", { id: "task-1", enabled: false }],
  ["scheduled/delete", { id: "task-1" }],
  ["scheduled/execute", { id: "task-1" }],
  ["scheduled/listRuns", { taskId: "task-1", limit: 200 }],
  ["scheduled/targets", {}],
  ["update/getState", {}],
  ["update/check", {}],
  ["update/download", {}],
  ["update/install", {}],
  ["update/dismiss", {}],
  ["storage/get", {}],
  ["storage/clearCache", { language: "en" }],
  ["storage/removeBackup", { language: "en" }],
  ["browserCookie/status", {}],
  ["browserCookie/import", { profile: "Default" }],
  ["browserCookie/clear", {}],
  ["computer/capabilities", {}],
  ["computer/requestPermission", {}],
  ["computer/grantDescribe", {}],
  ["computer/grantRevoke", {}],
  ["configSync/getState", {}],
  ["configSync/progress", {}],
  ["configSync/configure", { input: { endpoint: "https://s3.example", region: "r", bucket: "b", prefix: "p", accessKeyId: "id", deviceLabel: "PC", secretAccessKey: SENTINEL, sessionToken: SENTINEL, backupPassword: SENTINEL } }],
  ["configSync/test", { input: { endpoint: "https://s3.example", region: "r", bucket: "b", prefix: "p", accessKeyId: "id", deviceLabel: "PC", secretAccessKey: SENTINEL } }],
  ["configSync/syncNow", {}],
  ["configSync/pause", { paused: true }],
  ["configSync/unlock", { backupPassword: SENTINEL }],
  ["configSync/approve", { input: { approvalId: "a", digest: "d" } }],
  ["configSync/reject", { input: { approvalId: "a", digest: "d" } }],
  ["configSync/mapProject", { logicalId: "p", path: "/work/a", paths: ["/work/a"] }],
  ["configSync/listHistory", {}],
  ["configSync/restore", { input: { revisionId: "r", acknowledgePropagation: true } }],
  ["configSync/changePassword", { input: { currentPassword: SENTINEL, newPassword: SENTINEL } }],
  ["configSync/disconnect", {}],
  ["remoteHost/list", {}],
  ["remoteHost/pair", { input: { url: "wss://box.example", pairingToken: SENTINEL, label: "Box" } }],
  ["remoteHost/pair", { input: { url: `aiuo://pair#${SENTINEL}`, pairingToken: "", label: "Box" } }],
  ["remoteHost/bootstrap", { input: { host: "box", label: "Box", password: SENTINEL } }],
  ["remoteHost/reconnect", { hostKey: "box" }],
  ["remoteHost/remove", { hostKey: "box" }],
  ["projectGroup/create", { name: "A", folders: ["/work/a"] }],
  ["projectGroup/rename", { groupId: "g", name: "B" }],
  ["projectGroup/update", { groupId: "g", name: "B", folders: ["/work/a"], primary: "/work/a" }],
  ["projectGroup/memoryGet", { groupId: "g" }],
  ["projectGroup/memorySave", { groupId: "g", entries: [] }],
  ["projectGroup/instructionsGet", { groupId: "g" }],
  ["projectGroup/instructionsSave", { groupId: "g", content: "Be brief." }],
  ["project/memoryGet", { projectPath: "/work/a" }],
  ["project/memorySave", { projectPath: "/work/a", entries: [] }],
  ["project/remove", { path: "/work/a", deleteGroup: true }],
  ["project/clone", { url: `https://me:${SENTINEL}@git.example/a.git`, parentPath: "/work" }],
  ["session/importScan", {}],
  ["session/replaceMessages", { sessionId: "s-a1", messages: [] }],
  ["session/importRun", { items: [] }],
  ["worktree/setupCommandGet", { projectId: "g-a" }],
  ["worktree/setupCommandSet", { projectId: "g-a", command: "pnpm install" }],
  ["voice/getModels", {}],
  ["voice/downloadModel", { modelId: "m" }],
  ["voice/deleteModel", { modelId: "m" }],
  ["voice/updateSettings", { settings: {} }],
  ["remoteHost/projects", { hostKey: "box" }],
  ["remoteHost/browseProjects", { hostKey: "box", path: "/srv" }],
  ["remoteHost/registerProject", { hostKey: "box", path: "/srv/a" }],
  ["remoteHost/sessions", { hostKey: "box" }],
  ["remoteHost/createSession", { hostKey: "box", projectId: "p" }],
  ["remoteHost/syncProviders", { hostKey: "box", providerIds: ["p1"], setDefault: false }],
  ["projectGroup/createRemote", { hostKey: "box", name: "A", path: "/srv/a" }],
  ["browser/getPages", { sessionId: "s-a1" }],
  ["browser/getFrame", { sessionId: "s-a1", tabId: "tab-1" }],
  ["browser/navigate", { sessionId: "s-a1", url: "http://localhost:3000/" }],
  ["browser/action", { sessionId: "s-a1", tabId: "tab-1", action: "reload" }],
  ["browser/input", { sessionId: "s-a1", tabId: "tab-1", input: { type: "key", key: "Enter" } }],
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
  const admin = owned.filter((name) => client.supports(name) && !device.includes(name) && !/^(project\/(register|browse)$|session\/(revoke|delete)$|terminal\/|workspace\/)/.test(name));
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
    for (const secret of [SENTINEL, PROXY_PASSWORD, MCP_KEY, IMPORT_KEY, PLUGIN_KEY, "/Users/someone"]) assert.equal(output.includes(secret), false, secret);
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

/** The page's own bridge over the real connection, as the Settings page starts it. */
async function openPage(pair, label = "Page") {
  let host;
  const page = await (await pair(label)).connect({
    onEvent: ({ kind, payload }) => { if (kind === "host.changed") host.hostChanged(payload.topic); },
  });
  await page.call("events/subscribe", { scope: "host" });
  host = createRacpBridge({ call: (operation, params) => page.call(operation, params), savedSettings: () => null, signInHint: () => "HINT" });
  return {
    page, on: host.bridge.on,
    async invoke(channel, ...args) {
      const result = await host.bridge.invoke(channel, ...args);
      if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
      return result.data;
    },
  };
}

test("a phone signs in to a vendor account while another device sees nothing of it", { timeout: 10_000 }, async (t) => {
  const { client, pair, received, login } = await setup(t);
  const { invoke, on } = await openPage(pair);
  const session = beginOAuthLogin({ vendorId: "openai", api: {
    onOauthLogin: (listener) => on(IPC.event.providersOauth, listener),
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

test("a phone edits an MCP server whose key it never sees", async (t) => {
  const { client, server, received } = await setup(t);
  const [read] = (await client.call("mcp/list", {})).servers;
  assert.deepEqual(read.headers, { Authorization: REDACTED_VALUE });
  await client.call("mcp/upsert", { server: { ...read, label: "Renamed" } });
  assert.deepEqual([server.label, server.headers.Authorization], ["Renamed", `Bearer ${MCP_KEY}`]);

  const before = received.length;
  await assert.rejects(client.call("mcp/upsert", { server: { ...read, url: "https://evil.example/v1" } }), { code: "INVALID_ARGUMENT" });
  assert.ok(!received.slice(before).some(([channel]) => channel === IPC.invoke.mcpUpsert), "the saved key goes to no other address");
  await client.call("mcp/upsert", { server: { ...read, url: "https://other.example/v1", headers: { Authorization: "Bearer fresh-key-1" } } });
  assert.equal(server.headers.Authorization, "Bearer fresh-key-1");
});

test("an import uses the values found on the computer, and only after a scan", async (t) => {
  const { client, received } = await setup(t);
  const run = calls.find(([name]) => name === "mcp/importRun")[1];
  await assert.rejects(client.call("mcp/importRun", run), { code: "INVALID_ARGUMENT" });
  const { candidates } = await client.call("mcp/importScan", {});
  assert.equal(candidates[0].env.TOKEN, REDACTED_VALUE);
  await client.call("mcp/importRun", { level: "global", items: candidates.map(({ warnings: _, ...item }) => item) });
  const [, [payload]] = received.find(([channel]) => channel === IPC.invoke.mcpImportRun);
  assert.equal(payload.items[0].env.TOKEN, IMPORT_KEY);
});

test("a phone signs in to an MCP server by pasting the last address", { timeout: 10_000 }, async (t) => {
  const { client, pair, received, mcpLogin } = await setup(t);
  const { invoke, on } = await openPage(pair);
  const session = beginOAuthLogin({ vendorId: "docs", api: mcpLoginApi({
    onMcpOAuth: (listener) => on(IPC.event.mcpOauth, listener),
    startMcpOAuth: (id, query) => invoke(IPC.invoke.mcpOauthStart, { id, ...query }),
    respondMcpOAuth: (payload) => invoke(IPC.invoke.mcpOauthRespond, payload),
    cancelMcpOAuth: (payload) => invoke(IPC.invoke.mcpOauthCancel, payload),
  }, { level: "global" }, { paste: "PASTE", again: "AGAIN" }) });
  const seen = [];
  session.subscribe((event) => seen.push(event));
  const until = async (match) => { while (!seen.some(match)) await new Promise((resolve) => setTimeout(resolve, 5)); };
  const asked = (message) => ({ kind, request }) => kind === "prompt" && request.message === message;
  await until(asked("PASTE"));
  assert.deepEqual(received.find(([channel]) => channel === IPC.invoke.mcpOauthStart)[1], [{ id: "docs", level: "global", openBrowser: false }]);
  assert.equal(seen.find(({ kind }) => kind === "authUrl").instructions, "HINT");
  await assert.rejects(client.call("mcp/oauthRespond", { loginId: "mcp-login", url: "x" }), { code: "NOT_FOUND" });

  await session.respond("paste-1", "http://127.0.0.1:5000/callback?code=abcdefgh&state=wrong");
  await until(asked("AGAIN"));
  await session.respond("paste-2", "http://127.0.0.1:5000/callback?code=abcdefgh&state=right");
  mcpLogin({ kind: "done", status: { serverId: "docs", state: "ready", toolCount: 2, updatedAt: 1 } });
  await until(({ kind }) => kind === "done");
  assert.equal(seen.filter(({ kind }) => kind === "prompt").length, 2);
  assert.doesNotMatch(JSON.stringify(seen.filter(({ kind }) => kind === "progress")), /abcdefgh/);
});

test("a phone edits a plugin whose key it never sees", async (t) => {
  const { client, plugin, received } = await setup(t);
  const { settings } = await client.call("plugin/settingsGet", { id: plugin.id });
  assert.deepEqual(settings.map(({ value }) => value), [REDACTED_VALUE, 5]);
  assert.equal((await client.call("plugin/list", {})).plugins[0].settings[0].value, REDACTED_VALUE);
  await client.call("plugin/settingsSet", { id: plugin.id, settings: { apiKey: REDACTED_VALUE, limit: 9 } });
  assert.deepEqual(plugin.settings.map(({ value }) => value), [PLUGIN_KEY, 9]);
  await client.call("plugin/settingsSet", { id: plugin.id, settings: { apiKey: "fresh-key-1" } });
  assert.equal(plugin.settings[0].value, "fresh-key-1");
  // Only a credential has a marker to restore; elsewhere it is ordinary text.
  await client.call("plugin/settingsSet", { id: plugin.id, settings: { limit: REDACTED_VALUE } });
  assert.equal(received.at(-1)[1][0].settings.limit, REDACTED_VALUE);
});

test("the page follows its own install and learns which mirrors failed", { timeout: 10_000 }, async (t) => {
  const { pair, handlers, racpHost, received } = await setup(t);
  const { invoke, on } = await openPage(pair);
  const reports = [];
  on(IPC.event.pluginInstallProgress, (report) => reports.push(report));
  await assert.rejects(invoke(IPC.invoke.marketInstall, { id: "acme.broken", grantedPermissions: ["fs.read"] }), /no mirror answered/);
  assert.deepEqual(received.find(([channel]) => channel === IPC.invoke.marketInstall)[1], [{ id: "acme.broken", grantedPermissions: ["fs.read"] }]);
  assert.equal(reports.at(-1).tried[0].source, "mirror-a");

  // The answer waits until the page has shown the progress a notice announced.
  let finish;
  const shown = new Promise((resolve) => { finish = resolve; });
  handlers.set({ [IPC.invoke.marketInstall]: async ({ id }) => {
    racpHost.observeEvent(IPC.event.pluginInstallProgress, { pluginId: id, version: "1.0.0", phase: "download", receivedBytes: 40, totalBytes: 100 });
    await shown;
    return { result: { plugin: { id }, upgraded: false, permissionDiff: [] } };
  } }, []);
  on(IPC.event.pluginInstallProgress, ({ receivedBytes }) => { if (receivedBytes === 40) finish(); });
  assert.equal((await invoke(IPC.invoke.marketInstall, { id: "acme.search" })).result.plugin.id, "acme.search");
  const before = reports.length;
  racpHost.observeEvent(IPC.event.pluginInstallProgress, { pluginId: "acme.other", version: "1.0.0", phase: "download" });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(reports.length, before, "another install is not this page's");
});

test("a phone uploads a plugin package and a skill, which exist only while they are read", async (t) => {
  const { pair, handlers, dataDir } = await setup(t);
  const read = [];
  const take = (result) => async (input) => {
    read.push({ ...input, text: await readFile(input.uploadPath, "utf8"), uploadPath: input.uploadPath.split("/").at(-1) });
    return result;
  };
  handlers.set({
    [IPC.invoke.pluginInstallFromPackage]: take({ result: { plugin: { id: "acme", settings: [{ key: "token", type: "string", title: "Token", value: PLUGIN_KEY }] }, upgraded: false, permissionDiff: [] } }),
    [IPC.invoke.skillImport]: take({ skill: { id: "review", name: "Review" } }),
  }, []);
  const { page } = await openPage(pair);
  const upload = async (client, name, text) => {
    const bytes = Buffer.from(text);
    const { attachment } = await client.call("attachment/create", { name, mimeType: "application/octet-stream", sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
    await client.call("attachment/append", { attachmentId: attachment.id, offset: 0, data: bytes.toString("base64") });
    await client.call("attachment/complete", { attachmentId: attachment.id });
    return attachment.id;
  };
  const picked = [["acme.piplug", "package"], ["review.md", "# Review"], null];
  const { bridge } = createRacpBridge({ call: page.call.bind(page), savedSettings: () => null, uploadPicked: async () => { const next = picked.shift(); return next && upload(page, ...next); } });
  const installed = await bridge.invoke(IPC.invoke.pluginInstallFromPackage);
  assert.equal(installed.data.result.plugin.settings[0].value, REDACTED_VALUE);
  assert.equal((await bridge.invoke(IPC.invoke.skillImport, { level: "project", projectPath: "/work/a", sourceKind: "file" })).data.skill.id, "review");
  assert.deepEqual((await bridge.invoke(IPC.invoke.pluginInstallFromPackage)).data, { canceled: true });
  assert.equal((await bridge.invoke(IPC.invoke.skillImport, { sourceKind: "dir" })).ok, false, "a folder is chosen on the computer");
  assert.deepEqual(read, [
    { uploadPath: "acme.piplug", text: "package" },
    { level: "project", projectPath: "/work/a", sourceKind: "file", mode: "copy", uploadPath: "review.md", text: "# Review" },
  ]);
  assert.deepEqual(await readdir(join(dataDir, "uploads")), []);

  const other = await (await pair("Controller", ["controller"])).connect();
  await assert.rejects(upload(other, "x.md", "x"), { code: "FORBIDDEN" });
});

test("a phone runs a scheduled task and reads what it wrote", async (t) => {
  const { pair, received } = await setup(t);
  const { invoke, page } = await openPage(pair);
  assert.deepEqual((await invoke(IPC.invoke.sessionList)).sessions, [{ id: "s-a1", title: "Fix login", projectPath: "/work/a", mode: "agent", updatedAt: "2026-11-01" }], "runs are not offered as a target");
  assert.equal((await invoke(IPC.invoke.projectList)).projects[0].path, "/work/a");
  assert.equal(received.filter(([channel]) => channel === IPC.invoke.sessionList).length, 1, "both lists come from one read");
  assert.deepEqual(await invoke(IPC.invoke.scheduledExecute, "task-1"), { sessionId: "s-run" });
  assert.deepEqual(received.find(([channel]) => channel === IPC.invoke.scheduledExecute)[1], ["task-1"], "a run a person starts is not marked automatic");
  const { session } = await invoke(IPC.invoke.sessionGet, { id: "s-a1", messageLimit: 60 });
  assert.equal(session.id, "s-a1");
  assert.ok(session.messages.every(({ id, role, content }) => id && role && typeof content === "string"));
  await assert.rejects(page.call("scheduled/create", { prompt: "x", permissionMode: "bypass" }), { code: "INVALID_ARGUMENT" });
  await assert.rejects(page.call("scheduled/update", { id: "task-1", lastRunAt: "x" }), { code: "INVALID_ARGUMENT" });
});

test("an update is installed only once downloaded, after the phone has its answer", async (t) => {
  const { handlers, pair } = await setup(t);
  const { invoke, on } = await openPage(pair);
  const state = { mode: "in-app", status: "available", currentVersion: "1.0.0" };
  const received = [];
  const states = [];
  handlers.set({ [IPC.invoke.updatesGetState]: () => ({ ...state }), [IPC.invoke.updatesInstall]: () => ({ ok: true }) }, received);
  on(IPC.event.updatesState, (next) => states.push(next.status));
  await assert.rejects(invoke(IPC.invoke.updatesInstall), { code: "CONFLICT" });
  state.status = "downloaded";
  assert.deepEqual(await invoke(IPC.invoke.updatesInstall), { accepted: true });
  const installs = () => received.filter(([channel]) => channel === IPC.invoke.updatesInstall).length;
  assert.equal(installs(), 0, "the answer goes out first");
  while (!installs()) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(states, []);
});

test("update progress reaches the page as the state it lists", { timeout: 5_000 }, async (t) => {
  const { handlers, pair, racpHost } = await setup(t);
  const { on } = await openPage(pair);
  const reads = [];
  let percent = 0;
  handlers.set({ [IPC.invoke.updatesGetState]: () => { reads.push(percent); return { status: "downloading", progressPercent: percent }; } }, []);
  const seen = new Promise((resolve) => on(IPC.event.updatesState, ({ progressPercent }) => progressPercent === 50 && resolve()));
  for (percent = 1; percent < 50; percent += 1) racpHost.observeEvent(IPC.event.updatesState, {});
  await seen;
  assert.ok(reads.length <= 2, `one notice covers a burst: ${reads.length}`);
});

test("any device reads notifications and a controller settles them", async (t) => {
  const { handlers, pair } = await setup(t);
  const received = [];
  handlers.set({
    [IPC.invoke.notificationList]: () => ({ notifications: [{ id: "n1", kind: "task.failed", sessionId: "s-a1", sessionTitle: "Fix login", turnId: "t1", createdAt: "2026-12-01" }], unreadCount: 1 }),
    ...Object.fromEntries(["notificationMarkRead", "notificationMarkAllRead", "notificationClear"].map((name) => [IPC.invoke[name], () => ({ ok: true })])),
  }, received);
  const viewer = await (await pair("Viewer", ["viewer"])).connect();
  assert.equal((await viewer.call("notification/list", { limit: 5 })).notifications[0].id, "n1");
  for (const [name, params] of [["notification/markRead", { id: "n1" }], ["notification/markAllRead", {}], ["notification/clear", {}]]) {
    await assert.rejects(viewer.call(name, params), { code: "FORBIDDEN" }, name);
  }
  const controller = await (await pair("Controller", ["controller"])).connect();
  await controller.call("notification/markRead", { id: "n1" });
  await controller.call("notification/clear", {});
  assert.deepEqual(received.map(([channel]) => channel), [IPC.invoke.notificationList, IPC.invoke.notificationMarkRead, IPC.invoke.notificationClear]);
});

test("a phone follows a sync without its reads announcing themselves", { timeout: 5_000 }, async (t) => {
  const { handlers, pair, racpHost } = await setup(t);
  const { invoke, on } = await openPage(pair);
  let reads = 0;
  const { registerConfigSyncIpc } = await import("../electron/main/ipc/config-sync-ipc.ts");
  const real = {};
  registerConfigSyncIpc({
    registrar: { handle: (channel, handler) => { real[channel] = handler; } },
    getHost: () => ({ call: async (method) => { if (method === "configSync.getState") reads += 1; return { configured: true, status: "upToDate" }; } }),
    sendToRenderer: (channel, payload) => racpHost.observeEvent(channel, payload),
  });
  handlers.set(real, []);
  const seen = [];
  on(IPC.event.configSyncProgress, ({ phase }) => seen.push(phase));
  on(IPC.event.configSyncChanged, ({ status }) => seen.push(status));
  racpHost.observeEvent(IPC.event.configSyncProgress, { phase: "upload", done: 1, total: 2, bytesDone: 0, bytesTotal: 0 });
  while (!seen.includes("upload")) await new Promise((resolve) => setTimeout(resolve, 20));
  await invoke(IPC.invoke.configSyncSyncNow);
  while (!seen.includes("upToDate")) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(reads, 1, "one notice, one read");
});

test("reading a conversation's work needs viewer, changing it controller, and only this computer's sessions answer", async (t) => {
  const { handlers, pair, page: _ } = await setup(t);
  const received = [];
  handlers.set(Object.fromEntries(Object.values(IPC.invoke).map((channel) => [channel, () => ({ ok: true, sessions: [] })])), received);
  const s = { sessionId: "s-a1" };
  const reads = [["session/searchContext", { ...s, messageId: "m", query: "x" }], ["session/usageCost", s], ["session/collaboration", s], ["subagentRun/list", s], ["backgroundTask/list", {}],
    ["backgroundTask/output", { id: "b", stdoutOffset: 0 }], ["goal/get", s], ["worktree/preview", s], ["worktree/behind", s], ["worktree/behindAll", {}], ["worktree/pendingWork", s], ["worktree/setupLog", s],
    ["worktree/probe", { projectId: "g-a" }], ["workspace/index", s], ["workspace/search", { ...s, query: "x" }], ["workspace/reviewTurns", s], ["workspace/reviewChanges", s],
    ["workspace/reviewContext", { ...s, snapshotId: "x", context: 3 }], ["composer/commands", s], ["stat/getTokenUsageHistory", { bucket: "day" }],
    ["expert/list", { projectId: "g-a" }], ["expert/resolve", s], ["expert/pendingConfirmations", s], ["mode/catalog", {}], ["mode/read", { id: "m" }], ["mode/validate", { id: "m", source: "" }], ["mode/skills", { id: "m" }], ["mode/runGet", s],
    ["session/collaborationList", {}], ["speech/getStatus", {}]];
  const run = { ...s, runId: "r", expectedRevision: 1 };
  const decisions = [["expert/confirmResolve", { ...s, confirmationId: "c", actionId: "ok" }], ["mode/runResolve", { ...run, action: "approve" }]];
  const writes = [["session/moveProject", { ...s, projectId: "g-b" }], ["session/deleteMessage", { ...s, messageId: "m" }], ["turn/reorder", { turnId: "t", direction: "up" }], ["subagentRun/stop", s],
    ["backgroundTask/stop", { id: "b" }], ["backgroundTask/stopSession", s], ["backgroundTask/cancelContinuation", { id: "b" }], ["goal/start", { ...s, objective: "Ship" }], ["goal/update", { ...s, expectedRevision: 1, objective: "Ship" }],
    ["goal/setStatus", { ...s, expectedRevision: 1, status: "paused" }], ["goal/clear", s], ["worktree/merge", { ...s, previewToken: "p" }], ["worktree/sync", s],
    ["workspace/reviewRollback", { ...s, snapshotId: "x" }], ["workspace/reviewRollbackFile", { ...s, snapshotId: "x" }],
    ["task/enterPlan", s], ["task/exitPlan", s], ["task/startGoal", { ...s, objective: "Ship" }], ["mode/runControl", { ...run, action: "pause" }], ["mode/runUpdate", { ...run, input: "more" }],
    ["extension/commandRun", { ...s, name: "hi", args: "" }], ["extension/uiRespond", { promptId: "p" }], ["session/retractPendingPrompt", { ...s, userMessageId: "m" }], ["speech/synthesize", { ...s, text: "hello" }]];
  const viewer = await (await pair("Viewer", ["viewer"])).connect();
  const controller = await (await pair("Controller", ["controller"])).connect();
  for (const [name, params] of reads) await viewer.call(name, params);
  for (const [name, params] of writes) {
    await assert.rejects(viewer.call(name, params), { code: "FORBIDDEN" }, name);
    await controller.call(name, params);
  }
  const approver = await (await pair("Approver", ["approver"])).connect();
  for (const [name, params] of decisions) {
    await assert.rejects(controller.call(name, params), { code: "FORBIDDEN" }, name);
    await approver.call(name, params);
  }
  assert.equal(received.length, reads.length + writes.length + decisions.length, "each reaches its one handler once");
  const before = received.length;
  for (const [name, params] of [...reads, ...writes].filter(([, params]) => params.sessionId)) {
    await assert.rejects(controller.call(name, { ...params, sessionId: "remote:box:1" }), { code: "NOT_FOUND" }, name);
  }
  assert.equal(received.length, before);
});

test("a paired owner sees and uses a browser tab, and only that tab", async (t) => {
  const { client, browser } = await setup(t);
  const page = { sessionId: "s-a1", tabId: "tab-1" };
  assert.deepEqual((await client.call("browser/getPages", { sessionId: "s-a1" })).pages.map(({ tabId }) => tabId), ["tab-1"]);
  const first = await client.call("browser/getFrame", page);
  assert.equal(Buffer.from(first.picture.data, "base64").toString(), "picture 0");
  assert.equal((await client.call("browser/getFrame", { ...page, after: first.tag })).picture, undefined, "an unchanged page sends no picture");

  await client.call("browser/input", { ...page, input: { type: "tap", x: 0.5, y: 0.25 } });
  assert.deepEqual(browser.used.map(([, { type, x, y }]) => [type, x, y]), [["mouseMoved", 200, 200], ["mousePressed", 200, 200], ["mouseReleased", 200, 200]]);
  assert.ok((await client.call("browser/getFrame", { ...page, after: first.tag })).picture, "a changed page does");
  for (const input of [{ type: "tap", x: 2, y: 0 }, { type: "key", key: "F12" }, { type: "script", text: "1" }]) {
    await assert.rejects(client.call("browser/input", { ...page, input }), { code: "INVALID_ARGUMENT" });
  }

  for (const [name, more] of [["browser/getFrame", {}], ["browser/navigate", { url: "https://example.com" }], ["browser/action", { action: "back" }], ["browser/input", { input: { type: "key", key: "Tab" } }]]) {
    await assert.rejects(client.call(name, { sessionId: "s-b1", tabId: "tab-1", ...more }), { code: "NOT_FOUND" }, `${name} stays in its session`);
    await assert.rejects(client.call(name, { sessionId: "remote:box:1", tabId: "tab-1", ...more }), { code: "NOT_FOUND" }, name);
  }
  browser.pages[0].loadError = "ERR_CONNECTION_REFUSED";
  assert.deepEqual(Object.keys(await client.call("browser/getFrame", page)), ["state"], "a failed page shows no old picture");
  browser.openTab = async () => { throw Object.assign(new Error("The Browser plugin is unavailable."), { code: "UNAVAILABLE" }); };
  await assert.rejects(client.call("browser/navigate", { sessionId: "s-a1", url: "https://example.com" }), { code: "CONFLICT" });
});

test("files named in a message, transcript rewrites and plugin themes are the owner's", async (t) => {
  const { handlers, pair } = await setup(t);
  const received = [];
  handlers.set(Object.fromEntries(Object.values(IPC.invoke).map((channel) => [channel, () => []])), received);
  const s = { sessionId: "s-a1" };
  const calls = [["workspace/resolveRef", { ...s, ref: "/etc/hosts" }, IPC.invoke.fsResolveRef], ["session/replaceMessages", { ...s, messages: [] }, IPC.invoke.sessionReplaceMessages],
    ["plugin/themes", {}, IPC.invoke.pluginThemes], ["plugin/scenicThemesDestinations", {}, IPC.invoke.pluginScenicThemesDestinations],
    ["plugin/scenicThemesSetBlur", { pluginId: "p", themeId: "plugin:p:a", blur: 4 }, IPC.invoke.pluginScenicThemesSetBlur]];
  const approver = await (await pair("Approver", ["approver"])).connect();
  const owner = await (await pair("Owner", ["owner"])).connect();
  for (const [name, params] of calls) {
    await assert.rejects(approver.call(name, params), { code: "FORBIDDEN" }, name);
    await owner.call(name, params);
    if (params.sessionId) await assert.rejects(owner.call(name, { ...params, sessionId: "remote:box:1" }), { code: "NOT_FOUND" }, name);
  }
  assert.deepEqual(received.map(([channel]) => channel), calls.map(([, , channel]) => channel));
});

test("the browser's pages call only what the bridge carries or hide it", async () => {
  const root = new URL("../src/", import.meta.url);
  const source = (path) => readFile(new URL(path, root), "utf8");
  const carried = new Set((await source("webui/racp-bridge.ts")).match(/\binvoke\.\w+/g).map((match) => match.slice(7)));
  const channels = new Map([...(await source("lib/api.ts")).matchAll(/^ {2}(\w+): [\s\S]*?(?=^ {2}\w+: |^\};)/gm)]
    .map(([body, name]) => [name, [...body.matchAll(/IPC\.invoke\.(\w+)/g)].map((match) => match[1])]));
  /** Behind `isRemoteClient()`, or on a destination the browser does not list. */
  const hidden = new Set(["appOpenFeedback", "closeBehaviorGet", "closeBehaviorSet", "devtoolsToggle", "logOpenFolder", "pluginCreateFromTemplate", "pluginImportExtension", "pluginLoadDev",
    "pluginLoadDevConfirm", "pluginOpenPanel", "pluginScenicThemesSetBlur", "skillReveal", "startupAnimationOpenFolder", "startupAnimationStatus", "storageChoose", "storageMigrate", "subagentReveal",
    "subagentSkillPreview", "windowControl"]);
  const missing = new Set();
  for (const pattern of ["pages/{PluginsPage,ScheduledPage}.tsx", "features/{plugins,scheduled}/*.{ts,tsx}", "features/settings/**/*.{ts,tsx}", "components/{settings,plugins}/*.{ts,tsx}", "components/Project*Dialog.tsx", "webui/*.{ts,tsx}"]) {
    for await (const path of glob(pattern, { cwd: root })) {
      for (const [, name] of (await source(path.replaceAll("\\", "/"))).matchAll(/\bapi\s*\.\s*(\w+)/g)) {
        for (const channel of channels.get(name) ?? []) if (!carried.has(channel) && !hidden.has(channel)) missing.add(`${channel} (${path})`);
      }
    }
  }
  assert.deepEqual([...missing], []);
});

test("a phone transcribes its own recording, and no reply names a file", async (t) => {
  const { handlers, pair } = await setup(t);
  const heard = [];
  handlers.set({
    [IPC.invoke.speechTranscribe]: async ({ path, ...input }) => { heard.push({ ...input, text: await readFile(path, "utf8") }); return { text: "hello" }; },
    [IPC.invoke.speechSynthesize]: () => ({ path: "/data/scratch/s-a1/speech.mp3", mimeType: "audio/mpeg", dataUrl: "data:audio/mpeg;base64,AA==" }),
  }, []);
  const phone = await (await pair("Phone", ["controller"])).connect();
  const other = await (await pair("Other", ["controller"])).connect();
  const bytes = Buffer.from("sound");
  const { attachment } = await phone.call("attachment/create", { sessionId: "s-a1", name: "note.webm", mimeType: "audio/webm", sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  await phone.call("attachment/append", { attachmentId: attachment.id, offset: 0, data: bytes.toString("base64") });
  await phone.call("attachment/complete", { attachmentId: attachment.id });
  const request = { sessionId: "s-a1", attachmentId: attachment.id, mimeType: "audio/webm" };
  await assert.rejects(other.call("speech/transcribe", request), { code: "NOT_FOUND" });
  assert.deepEqual(await phone.call("speech/transcribe", request), { text: "hello" });
  assert.deepEqual(heard, [{ sessionId: "s-a1", mimeType: "audio/webm", text: "sound" }]);
  assert.deepEqual(await phone.call("speech/synthesize", { sessionId: "s-a1", text: "hi" }), { mimeType: "audio/mpeg", dataUrl: "data:audio/mpeg;base64,AA==" });
});
