import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "ts-import-hooks.mjs")));
const { createAgentHostBridge } = await import("../../electron/main/agent-host-bridge.ts");
const { createDesktopRacpHost } = await import("../../electron/main/racp-host/index.ts");
const { registerSessionConfigureIpc } = await import("../../electron/main/ipc/session-configure-ipc.ts");
const { createSessionCoordination } = await import("../../electron/main/runtime/session-coordination.ts");
const { IPC, RACP_WS_PATH } = await import("@pi-desktop/shared");
const { RacpClient, webSocketTransport } = await import("@pi-desktop/racp-client");
const { createLanWorkspace } = await import("@pi-desktop/host-runtime");
export const { createLanServer } = await import("../../electron/main/lan-webui/server.ts");

/** Markdown, consecutive tool steps and unsafe content the page must defuse. */
const richTranscript = [
  { id: "r1", role: "user", content: "How do I run the tests?" },
  { id: "r2", role: "assistant", content: "Checking the scripts." },
  { id: "r3", role: "tool", content: "/secret/path package.json", toolName: "Read" },
  { id: "r4", role: "tool", content: "/secret/path ok", toolName: "Bash" },
  {
    id: "r5",
    role: "assistant",
    content: [
      "Run **all** tests:",
      "",
      "```sh",
      "pnpm test",
      "```",
      "",
      "- unit",
      "- e2e",
      "",
      "See [docs](https://example.com/docs) or [local](file:///etc/passwd).",
      "",
      "![diagram](https://example.com/x.png)",
      "",
      "<script>window.__pwned = true</script>",
    ].join("\n"),
  },
];

/** Desktop with the shipped Agent Host bridge and RACP Host over a fake host-core and internal IPC. */
export function desktop({ dataDir, liveVoice, pluginUi }) {
  const groups = [
    { id: "g-a", name: "Alpha", primaryPath: "/work/a", roots: [{ path: "/work/a", name: "a", position: 0 }], pinned: false, lastOpenedAt: 2, createdAt: 0, updatedAt: 0 },
    { id: "g-b", name: "Beta", primaryPath: "/work/b", roots: [{ path: "/work/b", name: "b", position: 0 }, { path: "/work/b2", name: "b2", position: 1 }], pinned: false, lastOpenedAt: 1, createdAt: 0, updatedAt: 0 },
    { id: "g-r", name: "Remote", primaryPath: "/remote", roots: [], pinned: false, lastOpenedAt: 3, createdAt: 0, updatedAt: 0, remote: { hostKey: "h", path: "/x" } },
  ];
  const sessions = [
    { id: "s-a1", title: "Fix login", projectPath: "/work/a", mode: "agent", updatedAt: "2026-11-01" },
    { id: "s-b1", title: "Second root chat", projectPath: "/work/b2", mode: "agent", updatedAt: "2026-11-02" },
    { id: "s-plan", title: "A plan", projectPath: "/work/a", mode: "plan", updatedAt: "2026-10-01" },
    { id: "s-tmp", title: "Scratch", projectPath: null, mode: "agent", updatedAt: "2026-11-03" },
    { id: "s-ssh", title: "SSH session", projectPath: "/remote", mode: "agent" },
    { id: "s-ungrouped", title: "Ungrouped", projectPath: "/unregistered", mode: "agent" },
  ];
  const meta = { projectMeta: {}, sessionMeta: {} };
  const calls = [];
  const turns = [];
  const activeTurns = new Map();
  const prompts = [];
  const rendered = [];
  const permissions = new Map([["s-b1", [{}]]]);
  const decisions = [];
  let permissionSequence = 0;
  function requestToolPermission(sessionId, toolName = "Bash") {
    const requestId = `permission-${++permissionSequence}`;
    const request = {
      requestId, sessionId, toolName, toolCallId: `call-${permissionSequence}`, risk: "high",
      argsPreview: { command: "fixture only", path: "/private/workspace/file", content: "fixture-secret" },
      reason: "Runs a shell command in your workspace",
      turnId: activeTurns.get(sessionId),
    };
    permissions.set(sessionId, [...(permissions.get(sessionId) ?? []), request]);
    const envelope = { sessionId, turnId: request.turnId, ts: Date.now(), event: { type: "tool_permission_request", request } };
    bridge.ingest(envelope);
    workspace.ingest(envelope);
    return requestId;
  }
  const deliver = (sessionId, event) => {
    const envelope = { sessionId, turnId: activeTurns.get(sessionId), ts: Date.now(), event };
    bridge.ingest(envelope);
    workspace.ingest(envelope);
    racpHost.observeEvent(IPC.event.agentMessage, envelope);
  };
  const answers = [];
  const confirmations = [];
  /** The agent asks the person; `questions` as the asktool sends them. */
  function ask(sessionId, questions) {
    const requestId = `ask-${++permissionSequence}`;
    deliver(sessionId, { type: "asktool_request", request: { requestId, sessionId, toolCallId: `call-${permissionSequence}`, questions } });
    return requestId;
  }
  const plans = [];
  /** A Plan or Goal handed in for approval, as host-core stores it. */
  function propose(sessionId, { kind = "plan", title = "Add login", markdown = "# Steps\n\n1. Write the test", question = "Start with this?" } = {}) {
    const id = `proposal-${++permissionSequence}`;
    plans.push({ id, sessionId, kind, title, markdown, question, plan: markdown, turnId: "t", toolCallId: "c", version: 1, status: "pending" });
    deliver(sessionId, { type: "planning_state", state: "awaiting_approval", kind, proposalId: id, title, question, version: 1 });
    return id;
  }
  const recorded = new Map();
  const providers = [
    { id: "local-ai", name: "Local AI", enabled: true, authKind: "none", models: [
      { id: "swift-chat", alias: "Swift" }, { id: "steady-chat", alias: "Steady" },
      { id: "retired-chat" }, { id: "gpt-image-1" },
    ], baseUrl: "https://private.example.test" },
    { id: "inactive", name: "Inactive", enabled: false, hasSecret: true, models: [{ id: "hidden-chat" }] },
    { id: "signed-out", name: "Signed out", enabled: true, authKind: "oauth", hasSecret: false, models: [{ id: "unavailable-chat" }] },
  ];
  let created = 0;
  const host = {
    async call(method, params) {
      if (method === "project.groups.list") return { groups };
      if (method === "projects.list") return { projects: [] };
      if (method === "permissions.pending") return { requests: permissions.get(params.sessionId) ?? [] };
      if (method === "session.containsMessage") return { exists: false, contains: false };
      if (method === "experts.confirmations.list") return { confirmations };
      if (method === "plans.pending") return { plans: plans.filter(({ sessionId }) => sessionId === params.sessionId) };
      if (method === "session.queueList") return { entries: [] };
      if (method === "session.queuePush") return { entry: { ...params, position: 1, steerAttempted: false, createdAt: new Date().toISOString() } };
      if (method === "session.queueRemove") return { removed: true };
      if (method === "session.list") return { sessions };
      if (method === "session.configure") {
        const { id, ...config } = params;
        calls.push(["configure", [id, config]]);
        const session = sessions.find((s) => s.id === id);
        const { providerId, modelId, thinkingLevel } = config;
        Object.assign(session, { providerId, modelId, thinkingLevel: thinkingLevel ?? session.thinkingLevel ?? "off" });
        return { session };
      }
      if (method === "providers.list") return { providers };
      if (method === "settings.get") return { imageGeneration: { providerId: "local-ai", modelId: "gpt-image-1" } };
      if (method === "session.get") {
        const session = sessions.find((s) => s.id === params.id);
        return {
          session: session && {
            ...session,
            messageStart: 0,
            hasMoreBefore: false,
            messages: [...(params.id === "s-tmp" ? richTranscript : params.id.startsWith("s-new-") ? [] : [
              { id: "m1", role: "user", content: "hello" },
              { id: "m2", role: "assistant", content: "hi there" },
              { id: "m3", role: "tool", content: "/secret/path output", toolName: "Bash", toolArgs: { command: "pnpm test" }, toolStatus: "error" },
              { id: "m4", role: "assistant", content: "nested", parentToolCallId: "t1" },
            ]), ...(recorded.get(params.id) ?? [])],
          },
        };
      }
      if (method === "worktree.sessionContext") {
        const session = sessions.find((s) => s.id === params.sessionId);
        if (!session?.projectPath || params.sessionId === "s-plan") return null;
        return params.sessionId === "s-a1"
          ? { branch: "feat/lan-webui-session-context", head: "a5ac0b39de51cc4b902d2c8d9d5e980c8f522d1d" }
          : { branch: "main", head: "b".repeat(40) };
      }
      if (method === "review.sessionFiles") {
        if (params.sessionId === "s-a1") {
          return { total: 5, files: [
            { id: "snap-1", path: "apps/desktop/resources/lan-webui/context.js", root: "workspace", additions: 186, deletions: 0, snapshotIds: ["snap-1"] },
            { id: "snap-2", path: "apps/desktop/resources/lan-webui/styles.css", root: "/work/a", additions: 214, deletions: 2, snapshotIds: ["snap-2"] },
            { id: "snap-3", path: "../outside/notes.md", root: "workspace", additions: 1, deletions: 0, snapshotIds: ["snap-3"] },
            { id: "snap-4", path: "README.md", additions: 2, deletions: 1, snapshotIds: ["snap-4"] },
            { id: "snap-5", path: "docs/spec/01-product/03-lan-webui-mvp.md", root: "workspace", additions: 5, deletions: 0, snapshotIds: ["snap-5"] },
          ] };
        }
        if (params.sessionId === "s-b1") {
          return { total: 1, files: [
            { id: "snap-b1", path: "src/index.ts", root: "workspace", additions: 3, deletions: 1, snapshotIds: ["snap-b1"] },
          ] };
        }
        return { total: 0, files: [] };
      }
      if (method === "todos.get") {
        if (params.sessionId !== "s-a1" && params.sessionId !== "s-b1") {
          throw Object.assign(new Error("session has no checklist"), { errorCode: "NOT_FOUND" });
        }
        if (params.sessionId === "s-b1") {
          return { sessionId: "s-b1", revision: 0, updatedAt: 0, todos: [] };
        }
        return { sessionId: "s-a1", revision: 3, updatedAt: 1, todos: [
          { content: "Map the session context projection", status: "completed", priority: "high" },
          { content: "Build the responsive context card", status: "completed", priority: "high" },
          { content: "Check phone, tablet and desktop layouts", status: "in_progress", priority: "medium" },
          { content: "Run validation and open the pull request", status: "pending", priority: "medium" },
          { content: "Drop the placeholder experiment", status: "cancelled", priority: "low" },
        ] };
      }
      throw new Error(`unexpected host call ${method}`);
    },
  };
  /** What the sidecar does when a turn ends. */
  function endTurn(sessionId) {
    const envelope = { sessionId, turnId: activeTurns.get(sessionId), ts: Date.now(), event: { type: "agent_end", messageIds: [] } };
    activeTurns.delete(sessionId);
    bridge.ingest(envelope);
    workspace.ingest(envelope);
    racpHost.observeEvent(IPC.event.agentMessage, envelope);
  }
  /** The shipped Agent Host over a runtime that only records what it was asked to do. */
  function agentHostBridge() {
    let started = 0;
    const live = createAgentHostBridge({
      channels: IPC.invoke, getHost: () => host, log: () => {}, isSessionBusy: (sessionId) => activeTurns.has(sessionId),
      async invoke(channel, [request]) {
        if (channel === IPC.invoke.agentPrompt) {
          const turnId = `run-turn-${++started}`;
          prompts.push(request);
          activeTurns.set(request.sessionId, turnId);
          const envelope = { sessionId: request.sessionId, turnId, ts: Date.now(), event: { type: "agent_start" } };
          live.ingest(envelope);
          workspace.ingest(envelope);
          return { accepted: true, turnId };
        }
        if (channel === IPC.invoke.agentAbort) {
          endTurn(request.sessionId);
          return { ok: true };
        }
        if (channel === IPC.invoke.askToolResolve) {
          answers.push(request);
          return { ok: true };
        }
        if (channel === IPC.invoke.plansResolve) {
          plans.splice(plans.findIndex(({ id }) => id === request.proposalId), 1);
          decisions.push(request);
          return { ok: true };
        }
        if (channel === IPC.invoke.toolResolvePermission) return workspaceDeps.invoke("resolveTool", [request]);
        throw new Error(`unexpected runtime call ${channel}`);
      },
    });
    const { agentHost } = live;
    const startTurn = agentHost.startTurn.bind(agentHost);
    agentHost.startTurn = async (principal, params) => {
      const result = await startTurn(principal, params);
      turns.push({ principal, params });
      return result;
    };
    return live;
  }
  const bridge = agentHostBridge();
  const organization = {
    read: () => structuredClone(meta),
    patch(entry) {
      const bucket = entry.kind === "project" ? meta.projectMeta : meta.sessionMeta;
      bucket[entry.key] = { ...(bucket[entry.key] ?? {}), ...entry.patch };
    },
  };
  // Desktop's own session lock and configuration handler: the lock is not reentrant.
  const { acquireSessionOperation } = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  let configureChannel;
  const { configureHeldSession } = registerSessionConfigureIpc({
    registrar: { handle: (_channel, handler) => { configureChannel = handler; } },
    getHost: () => host, getSidecar: () => null, activeTurns, acquireSessionOperation,
    plugins: { broadcastEvent() {} }, modeCatalog: { snapshotFor: async () => undefined },
    sessionCapabilityContext: async () => ({ providers, defaults: {} }), enrichSession: (session) => session,
  });
  const workspaceDeps = {
    getHost: () => host,
    getBridge: () => bridge,
    channels: { sessionRename: "rename", projectGroupRename: "groupRename" },
    acquireSessionOperation,
    configureHeldSession,
    readCachedModels: async () => [{ modelId: "retired-chat", discoveryState: "unlisted" }, { modelId: "unconfigured-chat" }],
    // Unpinned sessions run the saved default, Steady; Swift has no reasoning control.
    async readThinkingTarget({ providerId, modelId }) {
      const target = providerId ? { providerId, modelId } : { providerId: "local-ai", modelId: "steady-chat" };
      return target.modelId === "steady-chat"
        ? { ...target, supportsReasoning: true, supportedThinkingLevels: ["low", "medium", "high"], defaultThinkingLevel: "medium" }
        : { ...target, supportsReasoning: false, supportedThinkingLevels: ["off"], defaultThinkingLevel: null };
    },
    activeTurns,
    async invoke(channel, args) {
      if (channel === "configure") return configureChannel(...args);
      calls.push([channel, args]);
      if (channel === "create") {
        const id = `s-new-${++created}`;
        sessions.push({ id, title: "", projectPath: args[0].projectPath ?? null, mode: "agent", updatedAt: "2026-11-09" });
        return { session: { id } };
      }
      if (channel === "rename") {
        const session = sessions.find((s) => s.id === args[0]);
        session.title = args[1];
        return {};
      }
      if (channel === "resolveTool") {
        const [resolution] = args;
        for (const [sessionId, items] of permissions) {
          if (!items.some(({ requestId }) => requestId === resolution.requestId)) continue;
          permissions.set(sessionId, items.filter(({ requestId }) => requestId !== resolution.requestId));
          decisions.push(resolution);
          return { ok: true };
        }
        throw Object.assign(new Error("permission no longer pending"), { errorCode: "NOT_FOUND" });
      }
      return {};
    },
  };
  const workspace = createLanWorkspace({
    ...workspaceDeps,
    log: () => {},
    organization,
    notifyDesktop: (sessionId) => {
      calls.push(["notify", sessionId ?? null]);
      racpHost.observeEvent(IPC.event.sessionsChanged, { sessionId });
    },
  });
  const channels = { [IPC.invoke.sessionCreate]: "create", [IPC.invoke.sessionConfigure]: "configure", [IPC.invoke.sessionRename]: "rename" };
  /** `access` is what the listeners' owner supplies: devices and the page's views. */
  const logs = [];
  let real = {};
  let received = [];
  /** Desktop handlers by their own channel, for operations the page does not use. */
  const handlers = { set(next, calls) { real = next; received = calls; } };
  /** One open tab whose pictures say how often it was used; tests replace its methods. */
  const browser = {
    pages: [{ sessionId: "s-a1", tabId: "tab-1", url: "http://localhost:3000/", title: "Local app", isLoading: false, canGoBack: true, canGoForward: false }],
    used: [],
    getPages(sessionId) { return this.pages.filter((page) => page.sessionId === sessionId); },
    async navigate({ url }, sessionId, tabId) { return Object.assign(this.getPages(sessionId).find((page) => page.tabId === tabId), { url }); },
    async openTab({ url }, sessionId) {
      const state = { sessionId, tabId: `tab-${this.pages.length + 1}`, url, title: "Opened", isLoading: false, canGoBack: false, canGoForward: false };
      this.pages.push(state);
      return { tabId: state.tabId, state };
    },
    action(action) { this.used.push([action]); },
    async cdpCommand(method, params) {
      if (method === "Page.captureScreenshot") return { data: Buffer.from(this.picture?.() ?? `picture ${this.used.length}`).toString("base64") };
      if (method === "Runtime.evaluate") return { result: { value: [400, 800] } };
      this.used.push([method, params]);
      return {};
    },
  };
  function createRacpHost(access) {
    const racp = createDesktopRacpHost({
      ...access, liveVoice, browser, pluginUi, dataDir, version: "1.0.0", browseRoot: dataDir, log: (...entry) => logs.push(entry), getAgentHost: () => bridge.agentHost, getHost: () => host,
      invoke: async (channel, args) => {
        if (!real[channel]) return workspaceDeps.invoke(channels[channel], args);
        received.push([channel, args]);
        const result = await real[channel](...args);
        racp.observeInvoke(channel);
        return result;
      },
      sendToRenderer: (channel, payload) => { rendered.push([channel, payload]); racp.observeEvent(channel, payload); },
    });
    return racp;
  }
  const racpHost = createRacpHost({
    catalog: workspace.catalog, admitTurn: workspace.admitTurn, projectPath: workspace.projectPath,
    devices: { list: async () => [], setRoles: async () => {} }, revokeDevice: async () => false,
    apps: { authenticate: () => null, pair: async () => { throw new Error("not used"); } },
  });
  return { browser, racpHost, createRacpHost, bridge, workspace, workspaceDeps, host, calls, turns, prompts, rendered, activeTurns, meta, sessions, groups, decisions, answers, confirmations, requestToolPermission, ask, propose, endTurn, recorded, handlers, logs };
}

/** The page's RACP client: a browser sends its cookie and Origin by itself. */
export async function connectPage(t, origin, cookie, { headers = {}, ...options } = {}) {
  const Socket = class extends WebSocket {
    constructor(url, protocols) { super(url, protocols, { headers: { Cookie: cookie, Origin: origin, ...headers } }); }
  };
  const client = new RacpClient({
    transport: webSocketTransport({ url: `${origin.replace("http", "ws")}${RACP_WS_PATH}`, WebSocket: Socket }), client: { name: "page", version: "1" }, ...options,
  });
  t.after(() => client.close());
  await client.connect();
  return client;
}

let request = 0;
/** Send a message the way the page does. */
export async function send(client, sessionId, text, { queue = false, key, ...input } = {}) {
  const { turn } = await client.call("turn/start", {
    sessionId, admission: queue ? "queue" : "reject_if_busy", input: { text, ...input },
    ...(key ? { idempotencyKey: key } : {}), context: { requestId: key ?? `r${++request}` },
  });
  return turn.id;
}

/** The shipped listener over that Desktop, and devices that pair with it. */
export async function webui(t, { now, assets = new Map(), liveVoice, pluginUi } = {}) {
  const dataDir = await realpath(await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "lan-webui-")));
  const fake = desktop({ dataDir, liveVoice, pluginUi });
  const server = createLanServer({ racp: fake.racpHost, now, assets });
  const { port } = await server.start("127.0.0.1", 0);
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await server.stop();
    fake.racpHost.dispose();
    fake.workspace.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  async function pair(label = "Phone", roles) {
    const page = browser(origin);
    assert.deepEqual(await page.request("POST", "/pair", { code: server.issueCode().value, label }), { status: 200, body: { state: "paired" } });
    const { id } = server.devices().at(-1);
    if (roles) server.setRoles(id, roles);
    await page.signIn();
    return { id, page, connect: (options) => connectPage(t, origin, page.cookie(), options) };
  }
  return { ...fake, dataDir, server, origin, pair };
}

/** A tiny cookie-keeping browser against the real HTTP listener. */
export function browser(origin) {
  const jar = new Map();
  let csrf = "";
  const cookie = () => [...jar].map(([key, value]) => `${key}=${value}`).join("; ");
  const request = async (method, path, body, extra = {}) => {
    const headers = { Accept: "application/json", ...extra };
    if (jar.size) headers.Cookie = cookie();
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      if (csrf && !("X-CSRF-Token" in extra)) headers["X-CSRF-Token"] = csrf;
    }
    const response = await fetch(`${origin}${path}`, { method, headers, body: method === "POST" ? JSON.stringify(body ?? {}) : undefined });
    for (const raw of response.headers.getSetCookie()) {
      const [pair] = raw.split(";");
      const [name, value] = pair.split("=");
      if (value) jar.set(name, value);
      else jar.delete(name);
    }
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  return {
    request,
    cookie,
    async signIn() {
      const me = await request("GET", "/session");
      csrf = me.body.csrf;
      return me;
    },
  };
}
