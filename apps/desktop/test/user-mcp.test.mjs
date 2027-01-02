import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { IPC } from "@pi-desktop/shared";

import { UserMcpRuntime, configurationChanged } from "../electron/main/user-mcp.ts";
import { McpServerClient } from "../electron/main/plugin-mcp.ts";
import { registerMcpIpc } from "../electron/main/ipc/mcp-ipc.ts";
import { deferred, startSessionServer } from "./helpers/mcp-session-server.mjs";

/**
 * A stdio MCP server small enough to read: it answers the handshake, advertises
 * two tools, and echoes back the argument it was given plus the name it was
 * started under, so a test can prove which process served a call.
 */
const STUB = `
import { writeFileSync } from "node:fs";
if (process.env.STUB_PID_FILE) writeFileSync(process.env.STUB_PID_FILE, String(process.pid));
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\\n");
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line) handle(JSON.parse(line));
    index = buffer.indexOf("\\n");
  }
});
function handle(msg) {
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} } } });
    return;
  }
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "lookup", description: "Look something up" },
          { name: "ping" },
          ...(process.env.STUB_REPORT_CWD ? [{ name: "cwd" }] : []),
          ...(process.cwd() === process.env.STUB_TOOL_ONLY_IN_CWD ? [{ name: "project_only" }] : []),
        ],
        // A server that keeps handing back the same cursor can never be listed
        // to its last page, so the client has to refuse it.
        ...(process.env.STUB_REPEAT_CURSOR ? { nextCursor: "more" } : {}),
      },
    });
    return;
  }
  if (msg.method === "tools/call") {
    const tag = process.env.STUB_TAG ?? "untagged";
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{
          type: "text",
          text: msg.params.name === "cwd"
            ? process.cwd() + "|" + process.pid
            : tag + ":" + msg.params.name,
        }],
      },
    });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no" } });
}
`;

function stubDir() {
  const dir = mkdtempSync(join(tmpdir(), "pi-user-mcp-"));
  writeFileSync(join(dir, "server.mjs"), STUB);
  return dir;
}

function projectDir(name = "project") {
  return realpathSync(mkdtempSync(join(tmpdir(), `pi-user-mcp-${name}-`)));
}

/** A saved record for the stub, scoped globally unless told otherwise. */
function stubRecord(dir, overrides = {}) {
  return {
    id: "stub",
    label: "Stub",
    transport: "stdio",
    command: "node",
    args: [join(dir, "server.mjs")],
    env: {},
    enabled: true,
    scope: { mode: "global", projects: [] },
    ...overrides,
  };
}

/** Poll until a stub process is gone; closing the client signals it. */
async function waitForExit(pid) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`user mcp child ${pid} is still running`);
}

function runtime(t, options = {}) {
  const { spawnImpl, ...rest } = options;
  const instance = new UserMcpRuntime({
    createClient: (config) => new McpServerClient({ ...config, spawnImpl }),
    connectTimeoutMs: 5_000,
    callTimeoutMs: 5_000,
    ...rest,
  });
  t.after(() => instance.disposeAll());
  return instance;
}

test("PTC binds a discovered MCP tool to its server generation and project", async (context) => {
  const instance = runtime(context);
  const server = stubRecord(stubDir());
  const project = projectDir();
  instance.setRecords([server]);
  const [tool] = await instance.toolsForProject(project);
  instance.setRecords([{ ...server }]);
  const call = projectPath => instance.callTool(tool.fullName, {}, projectPath, "ptc", tool.binding);
  await call(project);
  await assert.rejects(call(projectDir("other-project")), /unknown mcp tool/);
  instance.setRecords([{ ...server, env: { STUB_TAG: "replacement" } }]);
  const [replacement] = await instance.toolsForProject(project);
  assert.notEqual(tool.binding, replacement.binding);
  await assert.rejects(call(project), /unknown mcp tool/);
  await instance.callTool(tool.fullName, {}, project, "ptc", replacement.binding);
});

test("a global server contributes mcp_-prefixed tools to any session", async (t) => {
  const dir = stubDir();
  const projectPath = projectDir();
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir)]);

  const tools = await rt.toolsForProject(projectPath);
  assert.deepEqual(
    tools.map((tool) => tool.fullName),
    ["mcp_stub_lookup", "mcp_stub_ping"],
  );
  assert.equal(tools[0].description, "Look something up");
  // A tool with no description of its own still gets one the model can read.
  assert.match(tools[1].description, /Stub/);
  assert.equal(rt.statusFor("stub").state, "ready");
  assert.equal(rt.statusFor("stub").toolCount, 2);

  // A session with no project at all still sees a global server.
  assert.equal((await rt.toolsForProject(null)).length, 2);
});

test("a stdio server runs from and is reused only within its session workspace", async (t) => {
  const serverDir = stubDir();
  const firstProject = projectDir("project-a");
  const secondProject = projectDir("project-b");
  const rt = runtime(t);
  rt.setRecords([stubRecord(serverDir, {
    env: { STUB_REPORT_CWD: "1", STUB_TOOL_ONLY_IN_CWD: firstProject },
  })]);

  const firstTools = await rt.toolsForProject(firstProject);
  const secondTools = await rt.toolsForProject(secondProject);
  const projectlessTools = await rt.toolsForProject(null);
  assert.ok(firstTools.some((tool) => tool.fullName === "mcp_stub_cwd"));
  assert.ok(secondTools.some((tool) => tool.fullName === "mcp_stub_cwd"));
  assert.ok(firstTools.some((tool) => tool.fullName === "mcp_stub_project_only"));
  assert.ok(!secondTools.some((tool) => tool.fullName === "mcp_stub_project_only"));
  assert.ok(projectlessTools.some((tool) => tool.fullName === "mcp_stub_cwd"));

  const firstResult = await rt.callTool("mcp_stub_cwd", {}, firstProject);
  const firstAgain = await rt.callTool("mcp_stub_cwd", {}, firstProject);
  const secondResult = await rt.callTool("mcp_stub_cwd", {}, secondProject);
  const projectlessResult = await rt.callTool("mcp_stub_cwd", {}, null);
  const firstValue = firstResult.content[0].text;
  const firstAgainValue = firstAgain.content[0].text;
  const secondValue = secondResult.content[0].text;
  const projectlessValue = projectlessResult.content[0].text;

  assert.equal(firstValue.split("|")[0], firstProject);
  assert.equal(firstAgainValue, firstValue, "the same workspace should reuse its process");
  assert.equal(secondValue.split("|")[0], secondProject);
  assert.notEqual(secondValue.split("|")[1], firstValue.split("|")[1]);
  assert.equal(projectlessValue.split("|")[0], realpathSync(homedir()));
  await assert.rejects(
    rt.callTool("mcp_stub_project_only", {}, secondProject),
    { errorCode: "TOOL_NOT_FOUND" },
    "a tool advertised in one workspace must not be dispatched through another",
  );
});

test("remote projects run user stdio servers from home in isolated workspaces (#3351)", async (t) => {
  const serverDir = stubDir();
  const rt = runtime(t);
  const remoteProject = "remote-project:0d6a3c4e-6f0e-4a4e-9c6d-2f1b8a2d9e11";
  const otherRemote = "remote-project:7b1e2f3a-4c5d-4e6f-8a9b-0c1d2e3f4a5b";
  const record = stubRecord(serverDir, { env: { STUB_REPORT_CWD: "1" } });
  rt.setRecords([record], null);
  rt.setRecords([record], remoteProject);
  rt.setRecords([record], otherRemote);

  const tools = await rt.toolsForProject(remoteProject);
  assert.ok(tools.some((tool) => tool.fullName === "mcp_stub_cwd"));
  const home = await rt.callTool("mcp_stub_cwd", {}, null);
  const remoteResult = await rt.callTool("mcp_stub_cwd", {}, remoteProject);
  const otherResult = await rt.callTool("mcp_stub_cwd", {}, otherRemote);
  for (const result of [home, remoteResult, otherResult]) {
    assert.equal(result.content[0].text.split("|")[0], realpathSync(homedir()));
  }
  const pid = (result) => result.content[0].text.split("|")[1];
  assert.notEqual(pid(remoteResult), pid(home), "a remote project keeps its own connection");
  assert.notEqual(pid(remoteResult), pid(otherResult), "remote projects never share connections");
  assert.notEqual(pid(otherResult), pid(home), "another remote project keeps its own connection");
  // A PTC binding from one remote project cannot dispatch through another.
  await assert.rejects(
    rt.callTool(tools[0].fullName, {}, otherRemote, "ptc", tools[0].binding),
    { errorCode: "TOOL_NOT_FOUND" },
  );
  await rt.callTool(tools[0].fullName, {}, remoteProject, "ptc", tools[0].binding);
});

test("a server scoped to a remote project is active there and hidden elsewhere (#3351)", async (t) => {
  const serverDir = stubDir();
  const rt = runtime(t);
  const remoteProject = "remote-project:0d6a3c4e-6f0e-4a4e-9c6d-2f1b8a2d9e11";
  const otherRemote = "remote-project:7b1e2f3a-4c5d-4e6f-8a9b-0c1d2e3f4a5b";
  const scoped = stubRecord(serverDir, { scope: { mode: "projects", projects: [remoteProject] } });
  rt.setRecords([scoped], remoteProject);
  rt.setRecords([], otherRemote);
  rt.setRecords([], null);

  assert.equal((await rt.toolsForProject(remoteProject)).length, 2);
  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, remoteProject)), /lookup/);
  assert.deepEqual(await rt.toolsForProject(otherRemote), []);
  assert.deepEqual(await rt.toolsForProject(null), []);
  await assert.rejects(rt.callTool("mcp_stub_lookup", {}, otherRemote), { errorCode: "TOOL_NOT_FOUND" });
  await assert.rejects(rt.callTool("mcp_stub_lookup", {}, null), { errorCode: "TOOL_NOT_FOUND" });
});

test("a remote server hidden by scope is refused even while its tool name is cached (#3351)", async (t) => {
  const serverDir = stubDir();
  const rt = runtime(t);
  const remoteProject = "remote-project:0d6a3c4e-6f0e-4a4e-9c6d-2f1b8a2d9e11";
  const otherRemote = "remote-project:7b1e2f3a-4c5d-4e6f-8a9b-0c1d2e3f4a5b";
  rt.setRecords([stubRecord(serverDir)], remoteProject);
  await rt.toolsForProject(remoteProject);
  assert.equal(rt.hasTool("mcp_stub_lookup"), true);

  rt.setRecords([stubRecord(serverDir, { scope: { mode: "projects", projects: [otherRemote] } })], remoteProject);
  assert.equal(rt.hasTool("mcp_stub_lookup"), true, "the cached name survives as a routing hint");
  assert.deepEqual(await rt.toolsForProject(remoteProject), []);
  await assert.rejects(rt.callTool("mcp_stub_lookup", {}, remoteProject), (error) => {
    assert.equal(error.errorCode, "TOOL_NOT_FOUND");
    assert.match(error.message, /not active for this session/);
    return true;
  });
});

test("same-id project servers stay isolated across remote and home workspaces (#3351)", async (t) => {
  const serverDir = stubDir();
  const rt = runtime(t);
  const remoteProject = "remote-project:0d6a3c4e-6f0e-4a4e-9c6d-2f1b8a2d9e11";
  const otherRemote = "remote-project:7b1e2f3a-4c5d-4e6f-8a9b-0c1d2e3f4a5b";
  const localProject = projectDir("local");
  rt.setRecords([projectStubRecord(serverDir, remoteProject, { env: { STUB_TAG: "remote" } })], remoteProject);
  rt.setRecords([projectStubRecord(serverDir, otherRemote, { env: { STUB_TAG: "other" } })], otherRemote);
  rt.setRecords([projectStubRecord(serverDir, localProject, { env: { STUB_TAG: "local" } })], localProject);

  assert.deepEqual(rt.listRecords(remoteProject).map((record) => record.projectPath), [remoteProject]);
  assert.deepEqual(rt.listRecords(otherRemote).map((record) => record.projectPath), [otherRemote]);
  assert.deepEqual(rt.listRecords(localProject).map((record) => record.projectPath), [localProject]);
  for (const project of [remoteProject, otherRemote, localProject]) {
    assert.equal((await rt.toolsForProject(project)).length, 2);
  }
  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, remoteProject)), /remote:lookup/);
  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, otherRemote)), /other:lookup/);
  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, localProject)), /local:lookup/);

  rt.setRecords([], remoteProject);
  assert.deepEqual(await rt.toolsForProject(remoteProject), []);
  assert.equal((await rt.toolsForProject(otherRemote)).length, 2);
  assert.equal((await rt.toolsForProject(localProject)).length, 2);
  await assert.rejects(rt.callTool("mcp_stub_lookup", {}, remoteProject), { errorCode: "TOOL_NOT_FOUND" });
});

test("a legacy remote path runs user stdio servers from home, not from that path (#3351)", async (t) => {
  const serverDir = stubDir();
  const rt = runtime(t);
  const legacyRemote = "/srv/legacy-workspace";
  rt.setRecords([stubRecord(serverDir, { env: { STUB_REPORT_CWD: "1" } })], null);
  rt.setRecords([stubRecord(serverDir, { env: { STUB_REPORT_CWD: "1" } })], legacyRemote, { remote: true });

  assert.equal(rt.isRemoteWorkspace(legacyRemote), true);
  const tools = await rt.toolsForProject(legacyRemote);
  assert.ok(tools.some((tool) => tool.fullName === "mcp_stub_cwd"));
  const remoteResult = await rt.callTool("mcp_stub_cwd", {}, legacyRemote);
  const homeResult = await rt.callTool("mcp_stub_cwd", {}, null);
  assert.equal(remoteResult.content[0].text.split("|")[0], realpathSync(homedir()));
  assert.equal(homeResult.content[0].text.split("|")[0], realpathSync(homedir()));
  assert.notEqual(
    remoteResult.content[0].text.split("|")[1],
    homeResult.content[0].text.split("|")[1],
    "a legacy remote identity never borrows the home workspace connection",
  );
  await rt.callTool(tools[0].fullName, {}, legacyRemote, "ptc", tools[0].binding);
  // A later settings refresh without options keeps the workspace remote and
  // its home spawn root.
  rt.setRecords([stubRecord(serverDir, { env: { STUB_REPORT_CWD: "1" } })], legacyRemote);
  assert.equal(rt.isRemoteWorkspace(legacyRemote), true);
  const refreshed = await rt.callTool("mcp_stub_cwd", {}, legacyRemote);
  assert.equal(refreshed.content[0].text.split("|")[0], realpathSync(homedir()));
});

test("the stdio connection cache stays bounded and evicted workspaces reconnect", async (t) => {
  let active = 0;
  let peakActive = 0;
  let handshakes = 0;
  const rt = new UserMcpRuntime({
    createClient: () => {
      let connected = false;
      const tools = [{ name: "lookup" }];
      return {
        connect: async () => {
          handshakes += 1;
          connected = true;
          active += 1;
          peakActive = Math.max(peakActive, active);
          return tools;
        },
        getTools: () => connected ? tools : [],
        isConnected: () => connected,
        callTool: async () => "called",
        ping: async () => {},
        close: () => {
          if (!connected) return;
          connected = false;
          active -= 1;
        },
      };
    },
  });
  t.after(() => rt.disposeAll());
  rt.setRecords([stubRecord("/unused")]);

  for (let index = 0; index < 65; index += 1) {
    await rt.toolsForProject(`/workspace/${index}`);
  }
  assert.equal(active, 64);
  assert.equal(peakActive, 64);

  assert.equal(await rt.callTool("mcp_stub_lookup", {}, "/workspace/0"), "called");
  assert.equal(active, 64);
  assert.equal(handshakes, 66, "the evicted workspace should reconnect on demand");

  rt.disposeAll();
  assert.equal(active, 0);
});

test("refreshing HTTP MCP status detects a server that went offline", async (t) => {
  let online = true;
  let pings = 0;
  let handshakes = 0;
  let connected = false;
  let finishCall;
  let failCall;
  let markCallStarted;
  const callStarted = new Promise((resolve) => { markCallStarted = resolve; });
  const client = {
    isConnected: () => connected,
    getTools: () => [{ name: "lookup" }],
    connect: async () => {
      handshakes += 1;
      connected = true;
      return [{ name: "lookup" }];
    },
    callTool: () => new Promise((resolve, reject) => {
      finishCall = resolve;
      failCall = reject;
      markCallStarted();
    }),
    ping: async () => {
      pings += 1;
      if (!online) throw new Error("server offline");
    },
    close: () => {
      connected = false;
      failCall?.(new Error("tool call interrupted by close"));
    },
  };
  const rt = new UserMcpRuntime({ createClient: () => client });
  t.after(() => rt.disposeAll());
  rt.setRecords([stubRecord("/unused", { transport: "http", command: undefined, args: undefined, url: "http://127.0.0.1:9999/mcp" })]);

  await rt.toolsForProject("/repo");
  assert.equal(rt.statusFor("stub").state, "ready");
  assert.equal((await rt.refreshStatuses())[0].state, "ready");
  const pendingCall = rt.callTool("mcp_stub_lookup", {}, "/repo");
  await callStarted;
  online = false;
  const statuses = await rt.refreshStatuses();
  assert.equal(statuses[0].state, "failed");
  assert.equal(rt.statusFor("stub").state, "failed");
  assert.equal(connected, true, "a settings probe must not close an in-flight call");
  finishCall({ content: [{ type: "text", text: "completed" }] });
  assert.deepEqual(await pendingCall, { content: [{ type: "text", text: "completed" }] });
  assert.equal(pings, 2);

  online = true;
  client.callTool = async () => "recovered";
  assert.equal(await rt.callTool("mcp_stub_lookup", {}, "/repo"), "recovered");
  assert.equal(handshakes, 2, "a failed live transport should be re-handshaken");
  assert.equal(rt.statusFor("stub").state, "ready");
});
test("stopping one session cancels only its active MCP call", async (t) => {
  const started = new Map();
  const finish = new Map();
  const client = {
    isConnected: () => true,
    getTools: () => [{ name: "lookup" }],
    close: () => {},
    connect: async () => [{ name: "lookup" }],
    callTool: async (_name, args, signal) => new Promise((resolve, reject) => {
      finish.set(args.id, resolve);
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      started.get(args.id)();
    }),
  };
  const rt = new UserMcpRuntime({ createClient: () => client });
  t.after(() => rt.disposeAll());
  rt.setRecords([stubRecord("/unused")]);
  await rt.toolsForProject("/repo");

  const firstStarted = new Promise((resolve) => started.set("first", resolve));
  const first = rt.callTool("mcp_stub_lookup", { id: "first" }, "/repo", "session-a");
  await firstStarted;
  const secondStarted = new Promise((resolve) => started.set("second", resolve));
  const second = rt.callTool("mcp_stub_lookup", { id: "second" }, "/repo", "session-b");
  await secondStarted;

  rt.cancelSessionCalls("session-a");
  await assert.rejects(first, /aborted/);
  finish.get("second")("finished");
  assert.equal(await second, "finished");
});

test("a project-scoped server is invisible outside its projects", async (t) => {
  const dir = stubDir();
  const projectPath = projectDir();
  const nestedProject = join(projectPath, "apps", "web");
  mkdirSync(nestedProject, { recursive: true });
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir, { scope: { mode: "projects", projects: [projectPath] } })]);

  assert.deepEqual(await rt.toolsForProject("/elsewhere"), []);
  assert.deepEqual(await rt.toolsForProject(null), []);
  // Subdirectories of a scoped project count as inside it.
  assert.equal((await rt.toolsForProject(nestedProject)).length, 2);
});

test("a disabled server contributes nothing and is never connected", async (t) => {
  const dir = stubDir();
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir, { enabled: false })]);

  assert.deepEqual(await rt.toolsForProject("/repo"), []);
  assert.equal(rt.statusFor("stub").state, "idle");
});

/** A runtime whose clients never spawn: enough to exercise admission alone. */
function fakeRuntime(t) {
  const instance = new UserMcpRuntime({
    createClient: () => ({
      connect: async () => [{ name: "lookup" }],
      callTool: async () => ({}),
      getTools: () => [{ name: "lookup" }],
      isConnected: () => true,
      close: () => {},
      ping: async () => {},
    }),
    connectTimeoutMs: 5_000,
    callTimeoutMs: 5_000,
  });
  t.after(() => instance.disposeAll());
  return instance;
}

test("servers beyond the active cap are flagged in statuses instead of dropped silently (#2734)", async (t) => {
  const rt = fakeRuntime(t);
  const servers = Array.from({ length: 17 }, (_, index) =>
    stubRecord(stubDir(), { id: `server-${index}`, label: `Server ${index}`, transport: "http", url: "http://localhost/mcp" }),
  );
  rt.setRecords(servers);

  const tools = await rt.toolsForProject(null);
  assert.equal(tools.length, 16);

  const statuses = rt.listStatuses(null);
  const flagged = statuses.filter((status) => status.skippedOverCap).map((status) => status.serverId);
  assert.deepEqual(flagged, ["server-16"]);
  assert.equal(statuses.filter((status) => !status.skippedOverCap).length, 16);

  // Other workspaces were never assembled, so none of their statuses is flagged.
  assert.ok(rt.listStatuses("/other-repo").every((status) => !status.skippedOverCap));

  // Freeing a slot by removing an admitted server readmits the skipped one:
  // it contributes tools again and loses its flag.
  rt.setRecords([...servers.slice(0, 15), servers[16]]);
  const readmitted = await rt.toolsForProject(null);
  assert.ok(readmitted.some((tool) => tool.fullName === "mcp_server_16_lookup"));
  assert.ok(rt.listStatuses(null).every((status) => !status.skippedOverCap));
});

// The settings page can view a project other than the one open in the window;
// over-cap admission is per workspace, so `mcp.list` must flag the queried
// project's servers, not the open workspace's (#2734).
test("mcp.list reports over-cap flags for the queried project, not the open workspace (#2734)", async (t) => {
  const rt = fakeRuntime(t);
  const servers = Array.from({ length: 17 }, (_, index) =>
    stubRecord(stubDir(), { id: `server-${index}`, label: `Server ${index}`, transport: "http", url: "http://localhost/mcp" }),
  );
  const viewed = projectDir("viewed");
  const open = projectDir("open");
  const handlers = new Map();
  registerMcpIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({ call: async () => ({ servers }) }),
    userMcp: rt,
    currentWorkspacePath: () => open,
    refreshUserMcp: async (projectPath) => {
      rt.setRecords(servers, projectPath ?? null);
      return servers;
    },
    describeError: (error) => error.message,
    sendToRenderer: () => {},
    searchMcpMarket: async () => ({ entries: [] }),
  });

  // The real flow refreshes a workspace's list before assembling its session.
  rt.setRecords(servers, viewed);
  await rt.toolsForProject(viewed);

  const originalRefresh = rt.refreshStatuses;
  rt.refreshStatuses = () => assert.fail("picker must not refresh server connections");
  const catalog = await handlers.get(IPC.invoke.mcpList)({ projectPath: viewed, catalogOnly: true });
  assert.equal(catalog.servers.length, 17);
  assert.ok(catalog.statuses.some(status => status.skippedOverCap));
  rt.refreshStatuses = originalRefresh;
  const viewedList = await handlers.get(IPC.invoke.mcpList)({ projectPath: viewed });
  const viewedStatuses = viewedList.statuses.filter((status) => status.skippedOverCap).map((status) => status.serverId);
  assert.deepEqual(viewedStatuses, ["server-16"]);

  // The same servers queried without a project read the open workspace, whose
  // last assembly never skipped anything.
  const openList = await handlers.get(IPC.invoke.mcpList)({});
  assert.equal(openList.statuses.length, 17);
  assert.ok(openList.statuses.every((status) => !status.skippedOverCap));
});

// Scope has to hold at dispatch too: a session assembled before the user
// narrowed the scope still remembers the tool name.
test("a call is refused once the server no longer applies to the session", async (t) => {
  const dir = stubDir();
  const projectPath = projectDir();
  const otherProject = projectDir("other");
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir)]);
  await rt.toolsForProject(projectPath);

  const before = await rt.callTool("mcp_stub_lookup", {}, projectPath);
  assert.match(JSON.stringify(before), /lookup/);

  rt.setRecords([stubRecord(dir, { scope: { mode: "projects", projects: [otherProject] } })]);
  await rt.toolsForProject(otherProject);
  await assert.rejects(rt.callTool("mcp_stub_lookup", {}, projectPath), (error) => {
    assert.equal(error.errorCode, "TOOL_NOT_FOUND");
    assert.match(error.message, /not active for this session/);
    return true;
  });
});

/** A server saved in a project's own `.agents/servers`, as host-core lists it. */
function projectStubRecord(dir, projectPath, overrides = {}) {
  return stubRecord(dir, {
    level: "project",
    projectPath,
    scope: { mode: "projects", projects: [projectPath] },
    ...overrides,
  });
}

// #2332: host-core answers `mcp.active` per project, and each session refreshes
// its own project. One project's answer must not replace another's.
test("refreshing another project keeps a running project's own server callable", async (t) => {
  const dir = stubDir();
  const projectA = projectDir("a");
  const projectB = projectDir("b");
  const rt = runtime(t);
  rt.setRecords([projectStubRecord(dir, projectA)], projectA);
  assert.equal((await rt.toolsForProject(projectA)).length, 2);

  rt.setRecords([], projectB);

  assert.deepEqual(await rt.toolsForProject(projectB), []);
  assert.equal(rt.hasTool("mcp_stub_lookup"), true);
  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, projectA)), /lookup/);
  assert.equal((await rt.toolsForProject(projectA)).length, 2);
  await assert.rejects(rt.callTool("mcp_stub_lookup", {}, projectB), (error) => {
    assert.equal(error.errorCode, "TOOL_NOT_FOUND");
    return true;
  });
});

test("a global server switched off in one project stays on in another", async (t) => {
  const dir = stubDir();
  const projectA = projectDir("a");
  const projectB = projectDir("b");
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir)], projectA);
  rt.setRecords([], projectB);

  assert.equal((await rt.toolsForProject(projectA)).length, 2);
  assert.deepEqual(await rt.toolsForProject(projectB), []);
  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, projectA)), /lookup/);
  await assert.rejects(rt.callTool("mcp_stub_lookup", {}, projectB), /unknown mcp tool/);
  assert.deepEqual(rt.listRecords(projectA).map((record) => record.id), ["stub"]);
  assert.deepEqual(rt.listRecords(projectB), []);
});

test("a global server edited from one project reaches every project at once", async (t) => {
  const dir = stubDir();
  const projectA = projectDir("a");
  const projectB = projectDir("b");
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir, { env: { STUB_TAG: "old" } })], projectA);
  rt.setRecords([stubRecord(dir, { env: { STUB_TAG: "old" } })], projectB);
  await rt.toolsForProject(projectA);
  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, projectA)), /old:lookup/);

  // The settings page refreshes only the open project; the saved server is one.
  rt.setRecords([stubRecord(dir, { env: { STUB_TAG: "new" } })], projectB);

  await rt.toolsForProject(projectA);
  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, projectA)), /new:lookup/);
});

test("a project server reusing a global id is a separate server", async (t) => {
  const dir = stubDir();
  const projectA = projectDir("a");
  const projectB = projectDir("b");
  const rt = runtime(t);
  rt.setRecords([projectStubRecord(dir, projectA, { env: { STUB_TAG: "project" } })], projectA);
  rt.setRecords([stubRecord(dir, { env: { STUB_TAG: "global" } })], projectB);
  await rt.toolsForProject(projectA);
  await rt.toolsForProject(projectB);

  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, projectA)), /project:lookup/);
  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, projectB)), /global:lookup/);
  // Refreshing B with the same global server leaves A's own server in place.
  rt.setRecords([stubRecord(dir, { env: { STUB_TAG: "global" } })], projectB);
  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, projectA)), /project:lookup/);
  assert.deepEqual(rt.listedWorkspaces().sort(), [projectA, projectB].sort());
});

test("a server no project lists any more is disconnected", async (t) => {
  const dir = stubDir();
  const pidFile = join(dir, "pid");
  const projectA = projectDir("a");
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir, { env: { STUB_PID_FILE: pidFile } })], projectA);
  await rt.toolsForProject(projectA);
  const pid = Number(readFileSync(pidFile, "utf8"));

  rt.setRecords([], projectA);

  assert.equal(rt.hasTool("mcp_stub_lookup"), false);
  assert.equal(rt.statusFor("stub").state, "idle");
  await waitForExit(pid);
});

test("testing a saved server another workspace does not list adopts it nowhere", async (t) => {
  const dir = stubDir();
  const projectA = projectDir("a");
  const rt = runtime(t);
  rt.setRecords([], projectA);
  const saved = projectStubRecord(dir, projectA, { enabled: false });

  const status = await rt.test("stub", projectA, saved);

  assert.equal(status.state, "ready");
  assert.deepEqual(rt.listRecords(projectA), []);
  assert.deepEqual(await rt.toolsForProject(projectA), []);
});

test("a name the server never advertised is refused, not forwarded", async (t) => {
  const dir = stubDir();
  const projectPath = projectDir();
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir)]);
  await rt.toolsForProject(projectPath);

  await assert.rejects(rt.callTool("mcp_stub_delete_everything", {}, projectPath), (error) => {
    assert.equal(error.errorCode, "TOOL_NOT_FOUND");
    return true;
  });
});

test("editing what a server runs drops the live connection", async (t) => {
  const dir = stubDir();
  const projectPath = projectDir();
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir, { env: { STUB_TAG: "first" } })]);
  await rt.toolsForProject(projectPath);
  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, projectPath)), /first:lookup/);

  rt.setRecords([stubRecord(dir, { env: { STUB_TAG: "second" } })]);
  // Routing survives the edit, but dispatch must handshake the new config.
  assert.equal(rt.hasTool("mcp_stub_lookup"), true);
  assert.equal(rt.statusFor("stub").state, "idle");

  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, projectPath)), /second:lookup/);
});

test("a terminated stdio process recovers on the next tool call", async (t) => {
  const dir = stubDir();
  const projectPath = projectDir();
  const pidFile = join(dir, "pid");
  let client;
  const rt = runtime(t, {
    createClient: (config) => { client = new McpServerClient(config); return client; },
  });
  rt.setRecords([stubRecord(dir, { env: { STUB_PID_FILE: pidFile } })]);
  await rt.toolsForProject(projectPath);
  process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM");
  for (let attempt = 0; client.isConnected() && attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(client.isConnected(), false);
  assert.deepEqual(client.getTools(), []);
  assert.match(JSON.stringify(await rt.callTool("mcp_stub_lookup", {}, projectPath)), /lookup/);
  assert.equal(rt.statusFor("stub").state, "ready");
});

test("changing only scope or label keeps the connection", async (t) => {
  const dir = stubDir();
  const projectPath = projectDir();
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir)]);
  await rt.toolsForProject(projectPath);

  rt.setRecords([
    stubRecord(dir, { label: "Renamed", scope: { mode: "projects", projects: [projectPath] } }),
  ]);
  assert.equal(rt.statusFor("stub").state, "ready");
  assert.equal(rt.hasTool("mcp_stub_lookup"), true);
});

/** A transport disconnect clears the client's tools, just like onClose. */
function reconnectingRuntime(t) {
  let connected = false;
  let tools = [];
  const state = { handshakes: 0, calls: [], advertised: [{ name: "lookup" }], fail: false, gate: null };
  const client = {
    isConnected: () => connected,
    getTools: () => tools,
    close: () => { connected = false; tools = []; },
    connect: async () => {
      state.handshakes += 1;
      await state.gate;
      if (state.fail) throw new Error("offline");
      connected = true;
      tools = state.advertised;
      return tools;
    },
    callTool: async (name) => { state.calls.push(name); return name; },
  };
  const rt = new UserMcpRuntime({ createClient: () => client });
  t.after(() => rt.disposeAll());
  rt.setRecords([stubRecord("/unused")]);
  return { rt, client, state };
}

test("an advertised tool reconnects after transport loss without another search", async (t) => {
  const { rt, client, state } = reconnectingRuntime(t);
  await rt.toolsForProject("/repo");
  client.close();
  assert.equal(await rt.callTool("mcp_stub_lookup", {}, "/repo"), "lookup");
  assert.equal(state.handshakes, 2);
  assert.deepEqual(state.calls, ["lookup"]);
});

test("reconnection revalidates the advertised tool list before dispatch", async (t) => {
  const { rt, client, state } = reconnectingRuntime(t);
  await rt.toolsForProject("/repo");
  client.close();
  state.advertised = [{ name: "replacement" }];
  await assert.rejects(rt.callTool("mcp_stub_lookup", {}, "/repo"), { errorCode: "TOOL_NOT_FOUND" });
  assert.equal(state.handshakes, 2);
  assert.deepEqual(state.calls, []);
});

test("a failed reconnect is retried and can recover on a later tool call", async (t) => {
  const { rt, client, state } = reconnectingRuntime(t);
  await rt.toolsForProject("/repo");
  client.close();
  state.fail = true;
  await assert.rejects(rt.callTool("mcp_stub_lookup", {}, "/repo"), { errorCode: "UNAVAILABLE" });
  assert.equal(state.handshakes, 2);

  assert.deepEqual(await rt.toolsForProject("/repo"), []);
  assert.equal(state.handshakes, 2, "session assembly should not repeatedly dial a failed server");
  await assert.rejects(rt.callTool("mcp_stub_lookup", {}, "/repo"), { errorCode: "UNAVAILABLE" });
  assert.equal(state.handshakes, 3, "an explicit tool call should retry the failed handshake");
  assert.deepEqual(state.calls, []);

  state.fail = false;
  assert.equal(await rt.callTool("mcp_stub_lookup", {}, "/repo"), "lookup");
  assert.equal(state.handshakes, 4);
  assert.deepEqual(state.calls, ["lookup"]);
  assert.equal(rt.statusFor("stub").state, "ready");
});

test("scope and enablement are checked before reconnecting a remembered tool", async (t) => {
  for (const change of [{ enabled: false }, { scope: { mode: "projects", projects: ["/other"] } }]) {
    const { rt, client, state } = reconnectingRuntime(t);
    await rt.toolsForProject("/repo");
    client.close();
    rt.setRecords([stubRecord("/unused", change)]);
    await assert.rejects(rt.callTool("mcp_stub_lookup", {}, "/repo"), (error) => {
      assert.equal(error.errorCode, "TOOL_NOT_FOUND");
      assert.match(error.message, /not active for this session/);
      return true;
    });
    assert.equal(state.handshakes, 1);
    assert.deepEqual(state.calls, []);
  }
});

test("concurrent calls share one recovery handshake", async (t) => {
  const { rt, client, state } = reconnectingRuntime(t);
  await rt.toolsForProject("/repo");
  client.close();
  let release;
  state.gate = new Promise((resolve) => { release = resolve; });
  const first = rt.callTool("mcp_stub_lookup", {}, "/repo");
  const second = rt.callTool("mcp_stub_lookup", {}, "/repo");
  assert.equal(state.handshakes, 2);
  release();
  assert.deepEqual(await Promise.all([first, second]), ["lookup", "lookup"]);
});

test("scope changes during recovery prevent dispatch", async (t) => {
  const { rt, client, state } = reconnectingRuntime(t);
  await rt.toolsForProject("/repo");
  client.close();
  let release;
  state.gate = new Promise((resolve) => { release = resolve; });
  const pending = rt.callTool("mcp_stub_lookup", {}, "/repo");
  rt.setRecords([stubRecord("/unused", { scope: { mode: "projects", projects: ["/other"] } })]);
  release();
  await assert.rejects(pending, { errorCode: "TOOL_NOT_FOUND" });
  assert.deepEqual(state.calls, []);
});

test("removing a server during recovery cannot restore its tools", async (t) => {
  const { rt, client, state } = reconnectingRuntime(t);
  await rt.toolsForProject("/repo");
  client.close();
  let release;
  state.gate = new Promise((resolve) => { release = resolve; });
  const pending = rt.callTool("mcp_stub_lookup", {}, "/repo");
  rt.setRecords([]);
  release();
  await assert.rejects(pending, { errorCode: "TOOL_NOT_FOUND" });
  assert.equal(rt.hasTool("mcp_stub_lookup"), false);
  assert.equal(client.isConnected(), false);
  assert.deepEqual(state.calls, []);
});

test("unknown names never cause a handshake and failed calls are not replayed", async (t) => {
  const { rt, client, state } = reconnectingRuntime(t);
  await assert.rejects(rt.callTool("mcp_stub_lookup", {}, "/repo"), { errorCode: "TOOL_NOT_FOUND" });
  assert.equal(state.handshakes, 0);
  await rt.toolsForProject("/repo");
  client.callTool = async (name) => {
    state.calls.push(name);
    client.close();
    throw Object.assign(new Error("response lost"), { errorCode: "UNAVAILABLE" });
  };
  await assert.rejects(rt.callTool("mcp_stub_lookup", {}, "/repo"), { errorCode: "UNAVAILABLE" });
  assert.deepEqual(state.calls, ["lookup"]);
  assert.equal(state.handshakes, 1);
});

test("a broken server fails as status and is not retried every session", async (t) => {
  const dir = stubDir();
  const attempts = [];
  const rt = runtime(t, {
    spawnImpl: (command) => {
      attempts.push(command);
      throw new Error("spawn refused");
    },
  });
  rt.setRecords([stubRecord(dir)]);

  assert.deepEqual(await rt.toolsForProject("/repo"), []);
  const status = rt.statusFor("stub");
  assert.equal(status.state, "failed");
  assert.ok(status.message);

  assert.deepEqual(await rt.toolsForProject("/repo"), []);
  assert.equal(attempts.length, 1, "a failed server was reconnected during session assembly");
});

test("testing a server retries it and reports the tools it found", async (t) => {
  const dir = stubDir();
  const rt = runtime(t);
  // Point at a script that does not exist, so the first handshake fails.
  rt.setRecords([stubRecord(dir, { args: [join(dir, "missing.mjs")] })]);
  const failed = await rt.test("stub");
  assert.equal(failed.state, "failed");

  rt.setRecords([stubRecord(dir)]);
  const ready = await rt.test("stub");
  assert.equal(ready.state, "ready");
  assert.deepEqual(ready.toolNames, ["lookup", "ping"]);
});

test("testing a server clears failed workspace caches without an enable toggle", async (t) => {
  const dir = stubDir();
  const firstProject = projectDir("retry-a");
  const secondProject = projectDir("retry-b");
  const readyFile = join(dir, "ready");
  const original = readFileSync(join(dir, "server.mjs"), "utf8");
  writeFileSync(join(dir, "server.mjs"),
    `import { existsSync } from "node:fs";
if (!existsSync(${JSON.stringify(readyFile)})) process.exit(1);
${original}`);
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir, { env: { STUB_REPORT_CWD: "1" } })]);
  assert.deepEqual(await rt.toolsForProject(firstProject), []);
  assert.deepEqual(await rt.toolsForProject(secondProject), []);
  writeFileSync(readyFile, "ready");

  // The default settings test used to repair only the home-directory cache.
  const status = await rt.test("stub");
  assert.equal(status.state, "ready");
  assert.ok((await rt.toolsForProject(firstProject)).some((tool) => tool.fullName === "mcp_stub_cwd"));
  assert.ok((await rt.toolsForProject(secondProject)).some((tool) => tool.fullName === "mcp_stub_cwd"));
  assert.equal((await rt.callTool("mcp_stub_cwd", {}, firstProject)).content[0].text.split("|")[0], firstProject);
  assert.equal((await rt.callTool("mcp_stub_cwd", {}, secondProject)).content[0].text.split("|")[0], secondProject);
});

test("testing a server handshakes its requested workspace", async (t) => {
  const dir = stubDir();
  const projectPath = projectDir("requested");
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir, { env: { STUB_TOOL_ONLY_IN_CWD: projectPath } })]);

  const status = await rt.test("stub", projectPath);
  assert.equal(status.state, "ready");
  assert.ok(status.toolNames.includes("project_only"), "the test must not discover a home-directory catalog");
  assert.equal(await rt.callTool("mcp_stub_project_only", {}, projectPath).then((value) => value.content[0].text), "untagged:project_only");
});

for (const sameProject of [false, true]) {
test(`testing a server does not interrupt a tool call in ${sameProject ? "the same" : "another"} workspace`, async (t) => {
  const firstProject = projectDir("active");
  const testedProject = sameProject ? firstProject : projectDir("tested");
  let started;
  let finish;
  const callStarted = new Promise((resolve) => { started = resolve; });
  const clients = new Map();
  const rt = new UserMcpRuntime({
    createClient: ({ rootPath }) => {
      let connected = false;
      const tools = [{ name: "lookup" }];
      const client = {
        connect: async () => { connected = true; return tools; },
        getTools: () => connected ? tools : [],
        isConnected: () => connected,
        callTool: async () => new Promise((resolve, reject) => {
          finish = resolve;
          client.failCall = reject;
          started();
        }),
        close: () => { connected = false; client.failCall?.(new Error("active call interrupted")); },
        ping: async () => {},
      };
      clients.set(rootPath, client);
      return client;
    },
  });
  t.after(() => rt.disposeAll());
  rt.setRecords([stubRecord("/unused")]);
  await rt.toolsForProject(firstProject);
  const activeClient = clients.get(firstProject);
  const pending = rt.callTool("mcp_stub_lookup", {}, firstProject);
  await callStarted;

  assert.equal((await rt.test("stub", testedProject)).state, "ready");
  assert.equal(activeClient.isConnected(), true);
  finish("completed");
  assert.equal(await pending, "completed");
  assert.equal(clients.get(firstProject), activeClient);
});

}

test("testing a server reuses its pending workspace handshake", async (t) => {
  const projectPath = projectDir("connecting");
  let release;
  let closeCount = 0;
  let handshakes = 0;
  let connected = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const tools = [{ name: "lookup" }];
  const rt = new UserMcpRuntime({
    createClient: () => ({
      connect: async () => { handshakes += 1; await gate; connected = true; return tools; },
      getTools: () => connected ? tools : [],
      isConnected: () => connected,
      close: () => { closeCount += 1; connected = false; },
      callTool: async () => "called",
      ping: async () => {},
    }),
  });
  t.after(() => rt.disposeAll());
  rt.setRecords([stubRecord("/unused")]);
  const pendingTools = rt.toolsForProject(projectPath);
  const pendingTest = rt.test("stub", projectPath);
  assert.equal(closeCount, 0);
  release();
  assert.equal((await pendingTools)[0].fullName, "mcp_stub_lookup");
  assert.equal((await pendingTest).state, "ready");
  assert.equal(handshakes, 1);
});

for (const pendingHandshake of [false, true]) {
  test(`testing HTTP MCP during token rotation preserves a pending ${pendingHandshake ? "handshake" : "call"}`, async (t) => {
    let token = "first";
    let release;
    let markStarted;
    const gate = new Promise((resolve) => { release = resolve; });
    const started = new Promise((resolve) => { markStarted = resolve; });
    const clients = [];
    const tools = [{ name: "lookup" }];
    const rt = new UserMcpRuntime({
      oauth: { getValidAccessToken: async () => token, hasOAuth: async () => true },
      createClient: ({ server }) => {
        let connected = false;
        let rejectCall;
        const client = {
          token: server.headers.Authorization,
          closes: 0,
          connect: async () => {
            if (pendingHandshake && clients.length === 1) { markStarted(); await gate; }
            connected = true;
            return tools;
          },
          getTools: () => connected ? tools : [],
          isConnected: () => connected,
          callTool: () => new Promise((resolve, reject) => {
            rejectCall = reject;
            markStarted();
            gate.then(() => resolve("completed"));
          }),
          close: () => { client.closes += 1; connected = false; rejectCall?.(new Error("call interrupted")); },
          ping: async () => {},
        };
        clients.push(client);
        return client;
      },
    });
    t.after(() => rt.disposeAll());
    rt.setRecords([stubRecord("/unused", { transport: "http", command: undefined, args: undefined, url: "http://127.0.0.1:9999/mcp" })]);
    let pending;
    if (pendingHandshake) pending = rt.toolsForProject("/repo");
    else {
      await rt.toolsForProject("/repo");
      pending = rt.callTool("mcp_stub_lookup", {}, "/repo");
    }
    await started;
    token = "second";
    const tested = rt.test("stub", "/repo");
    // Explicitly release the old operation, then verify no replacement killed it.
    release();
    assert.equal((await tested).state, "ready");
    if (pendingHandshake) assert.equal((await pending)[0].fullName, "mcp_stub_lookup");
    else assert.equal(await pending, "completed");
    assert.equal(clients[0].closes, 0);
    await rt.toolsForProject("/repo");
    assert.equal(clients.at(-1).token, "Bearer second");
    assert.equal(clients[0].closes, 1, "rotation is deferred until the original operation is idle");
  });
}

test("testing a server that is not saved reports it instead of throwing", async (t) => {
  const rt = runtime(t);
  rt.setRecords([]);
  const status = await rt.test("ghost");
  assert.equal(status.state, "failed");
  assert.match(status.message, /not found/);
});

test("statuses are listed for every saved server, connected or not", async (t) => {
  const dir = stubDir();
  const projectPath = projectDir();
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir), stubRecord(dir, { id: "second", enabled: false })]);

  await rt.toolsForProject(projectPath);
  const statuses = rt.listStatuses();
  assert.deepEqual(
    statuses.map((entry) => [entry.serverId, entry.state]),
    [
      ["stub", "ready"],
      ["second", "idle"],
    ],
  );
});

test("disposing the runtime kills the server processes", async (t) => {
  const dir = stubDir();
  const projectPath = projectDir();
  const pidFile = join(dir, "pid");
  const rt = new UserMcpRuntime({
    createClient: (config) => new McpServerClient(config),
    connectTimeoutMs: 5_000,
    callTimeoutMs: 5_000,
  });

  rt.setRecords([stubRecord(dir, { env: { STUB_PID_FILE: pidFile } })]);
  await rt.toolsForProject(projectPath);

  const pid = Number(readFileSync(pidFile, "utf8"));
  rt.disposeAll();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("user mcp child survived disposeAll()");
});

test("configurationChanged separates what a server is from who may use it", () => {
  const base = {
    id: "s",
    label: "S",
    transport: "stdio",
    command: "node",
    args: ["a.mjs"],
    env: { A: "1" },
    enabled: true,
    scope: { mode: "global", projects: [] },
  };

  assert.equal(configurationChanged(base, { ...base }), false);
  assert.equal(configurationChanged(base, { ...base, label: "Other" }), false);
  assert.equal(
    configurationChanged(base, { ...base, scope: { mode: "projects", projects: ["/repo"] } }),
    false,
  );
  assert.equal(configurationChanged(base, { ...base, description: "new" }), false);

  assert.equal(configurationChanged(base, { ...base, command: "deno" }), true);
  assert.equal(configurationChanged(base, { ...base, args: ["b.mjs"] }), true);
  assert.equal(configurationChanged(base, { ...base, env: { A: "2" } }), true);
  assert.equal(configurationChanged(base, { ...base, transport: "http", url: "https://x" }), true);
  assert.equal(configurationChanged(base, { ...base, timeoutSeconds: 30 }), true);
  assert.equal(configurationChanged(base, { ...base, enabled: false }), true);
  // Re-enabling does not invalidate anything: nothing was running.
  assert.equal(configurationChanged({ ...base, enabled: false }, base), false);
});

test("a server whose catalog cannot be listed lands as failed with the reason", async (t) => {
  const dir = stubDir();
  const projectPath = projectDir();
  const rt = runtime(t);
  rt.setRecords([stubRecord(dir, { env: { STUB_REPEAT_CURSOR: "1" } })]);

  // The guard trips inside the handshake, so the server contributes nothing
  // rather than a prefix of its catalog.
  assert.deepEqual(await rt.toolsForProject(projectPath), []);
  const status = rt.statusFor("stub");
  assert.equal(status.state, "failed");
  assert.equal(status.toolCount, 0);
  assert.match(status.message, /repeated a tools\/list cursor/);

  // A server that already failed this run is not handshaken again per session.
  assert.deepEqual(await rt.toolsForProject(projectPath), []);
  assert.equal(rt.statusFor("stub").state, "failed");
});

test("custom timeoutSeconds overrides default connect and call timeouts on client creation", () => {
  let createdConfig = null;
  const rt = new UserMcpRuntime({
    createClient: (config) => {
      createdConfig = config;
      return {
        connect: async () => [],
        callTool: async () => ({}),
        getTools: () => [],
        isConnected: () => false,
        close: () => {},
        ping: async () => {},
      };
    },
    connectTimeoutMs: 10_000,
    callTimeoutMs: 100_000,
    discoveryTimeoutMs: 30_000,
  });

  rt.setRecords([
    {
      id: "slow-server",
      label: "Slow Server",
      transport: "stdio",
      command: "node",
      args: ["slow.mjs"],
      enabled: true,
      timeoutSeconds: 45,
      createdAt: "",
      updatedAt: "",
    },
  ]);

  void rt.connect(rt.listRecords()[0]);
  assert.ok(createdConfig);
  assert.equal(createdConfig.connectTimeoutMs, 45_000);
  assert.equal(createdConfig.callTimeoutMs, 100_000);
  assert.equal(createdConfig.discoveryTimeoutMs, 45_000);
});


function sessionHttpRuntime(t, fixture, options = {}) {
  const clients = [];
  const rt = new UserMcpRuntime({ createClient: (config) => {
    const client = new McpServerClient({ ...config, connectTimeoutMs: 1_000, callTimeoutMs: 2_000, ...options });
    clients.push(client);
    return client;
  } });
  const record = {
    id: "expired", label: "Expired HTTP", transport: "http", url: fixture.url,
    enabled: true, scope: { mode: "global", projects: [] }, level: "global",
  };
  rt.setRecords([record], "/repo");
  t.after(() => rt.disposeAll());
  return { rt, record, clients };
}

test("HTTP session recovery refreshes the runtime's status and newly discovered names", async (t) => {
  const fixture = await startSessionServer(t);
  const { rt } = sessionHttpRuntime(t, fixture);
  await rt.toolsForProject("/repo");
  await rt.callTool("mcp_expired_echo", {}, "/repo");
  fixture.expire();
  fixture.tools = [{ name: "echo" }, { name: "new_tool" }];
  await assert.rejects(rt.callTool("mcp_expired_echo", {}, "/repo"), { status: 404 });
  await rt.callTool("mcp_expired_new_tool", {}, "/repo");
  const status = rt.statusFor("expired");
  assert.equal(status.state, "ready");
  assert.equal(status.toolCount, 2);
  assert.deepEqual(status.toolNames, ["echo", "new_tool"]);
  assert.equal(rt.hasTool("mcp_expired_new_tool"), true);
  assert.equal(fixture.executions.length, 2);
});

test("a removed tool still refreshes the recovered HTTP catalog and is not replayed", async (t) => {
  const fixture = await startSessionServer(t);
  const { rt } = sessionHttpRuntime(t, fixture);
  await rt.toolsForProject("/repo");
  fixture.expire();
  fixture.tools = [{ name: "replacement" }];
  await assert.rejects(rt.callTool("mcp_expired_echo", {}, "/repo"), { code: "HTTP_ERROR", status: 404 });
  assert.equal(rt.statusFor("expired").state, "ready");
  assert.deepEqual(rt.statusFor("expired").toolNames, ["replacement"]);
  assert.equal(rt.hasTool("mcp_expired_replacement"), true);
  assert.equal(fixture.executions.length, 0);
});

test("failed HTTP session recovery stays failed for assembly but a later tool call can recover", async (t) => {
  const fixture = await startSessionServer(t);
  const { rt } = sessionHttpRuntime(t, fixture);
  await rt.toolsForProject("/repo");
  fixture.expire();
  fixture.initializeStatus = 503;
  await assert.rejects(rt.callTool("mcp_expired_echo", {}, "/repo"), { status: 503 });
  assert.equal(rt.statusFor("expired").state, "failed");
  assert.equal(rt.statusFor("expired").toolCount, 0);
  assert.equal(rt.statusFor("expired").authRequired, false);
  assert.deepEqual(await rt.toolsForProject("/repo"), []);
  fixture.initializeStatus = 200;
  await rt.callTool("mcp_expired_echo", {}, "/repo");
  assert.equal(rt.statusFor("expired").state, "ready");
  assert.equal(fixture.executions.length, 1);
});

test("a second runtime call during HTTP session recovery awaits the same discovered catalog", { timeout: 5_000 }, async (t) => {
  const fixture = await startSessionServer(t);
  const { rt } = sessionHttpRuntime(t, fixture);
  await rt.toolsForProject("/repo");
  fixture.expire();
  const opening = deferred();
  const release = deferred();
  fixture.onRequest = async ({ message }) => {
    if (message.method !== "initialize") return false;
    opening.resolve();
    await release.promise;
    return false;
  };
  const first = rt.callTool("mcp_expired_echo", { first: true }, "/repo");
  await opening.promise;
  const second = rt.callTool("mcp_expired_echo", { second: true }, "/repo");
  const results = Promise.allSettled([first, second]);
  release.resolve();
  const [original, newcomer] = await results;
  assert.equal(original.status, "rejected");
  assert.equal(original.reason.status, 404);
  assert.equal(newcomer.status, "fulfilled");
  assert.equal(fixture.requests.filter(({ message }) => message.method === "initialize").length, 2);
  assert.equal(fixture.executions.length, 1);
  assert.equal(rt.statusFor("expired").state, "ready");
});

for (const change of ["disabled", "configuration", "scope", "dispose"]) {
  test(`HTTP recovery cannot dispatch after runtime ${change} changes`, { timeout: 5_000 }, async (t) => {
    const fixture = await startSessionServer(t);
    const { rt, record } = sessionHttpRuntime(t, fixture);
    await rt.toolsForProject("/repo");
    fixture.expire();
    const opening = deferred();
    const release = deferred();
    fixture.onRequest = async ({ message }) => {
      if (message.method !== "initialize") return false;
      opening.resolve();
      await release.promise;
      return false;
    };
    const rejected = assert.rejects(rt.callTool("mcp_expired_echo", {}, "/repo"), (error) => {
      assert.ok(["UNAVAILABLE", "TOOL_NOT_FOUND"].includes(error.code ?? error.errorCode));
      return true;
    });
    await opening.promise;
    if (change === "dispose") rt.disposeAll();
    else rt.setRecords([{
      ...record,
      ...(change === "disabled" ? { enabled: false } : {}),
      ...(change === "configuration" ? { url: fixture.url + "?changed=1" } : {}),
      ...(change === "scope" ? { scope: { mode: "projects", projects: ["/other"] } } : {}),
    }], "/repo");
    release.resolve();
    await rejected;
    assert.equal(fixture.executions.length, 0);
    assert.equal(fixture.requests.filter(({ message }) => message.method === "tools/call").length, 1);
    if (change === "dispose") assert.equal(rt.hasTool("mcp_expired_echo"), false);
  });
}


test("a late settings ping cannot mark a freshly recovered HTTP session failed", { timeout: 5_000 }, async (t) => {
  const fixture = await startSessionServer(t);
  const { rt } = sessionHttpRuntime(t, fixture);
  await rt.toolsForProject("/repo");
  const pingSent = deferred();
  const release = deferred();
  fixture.onRequest = async ({ message }) => {
    if (message.method !== "ping") return false;
    pingSent.resolve();
    await release.promise;
    return false;
  };
  const probe = rt.refreshStatuses("/repo");
  await pingSent.promise;
  fixture.expire();
  await assert.rejects(rt.callTool("mcp_expired_echo", {}, "/repo"), { status: 404 });
  release.resolve();
  await probe;
  assert.equal(rt.statusFor("expired").state, "ready");
  await rt.callTool("mcp_expired_echo", {}, "/repo");
  assert.equal(fixture.requests.filter(({ message }) => message.method === "initialize").length, 2);
});


test("a session-expired probe before a pending call's 404 cannot pin recovery as failed", { timeout: 5_000 }, async (t) => {
  const fixture = await startSessionServer(t);
  const { rt } = sessionHttpRuntime(t, fixture);
  await rt.toolsForProject("/repo");
  const callSent = deferred();
  const release = deferred();
  fixture.onRequest = async ({ message, headers }) => {
    if (message.method !== "tools/call" || headers["mcp-session-id"] !== "session-1") return false;
    callSent.resolve();
    await release.promise;
    return false;
  };
  fixture.expire();
  fixture.tools = [{ name: "echo" }, { name: "new_tool" }];
  const pending = rt.callTool("mcp_expired_echo", {}, "/repo");
  const rejected = assert.rejects(pending, { status: 404 });
  await callSent.promise;
  await rt.refreshStatuses("/repo");
  release.resolve();
  await rejected;
  assert.equal(rt.statusFor("expired").state, "ready");
  assert.equal(rt.statusFor("expired").toolCount, 2);
  assert.equal(rt.hasTool("mcp_expired_new_tool"), true);
  assert.equal((await rt.toolsForProject("/repo")).length, 2);
  assert.equal(fixture.requests.filter(({ message }) => message.method === "initialize").length, 2);
});

for (const interruption of ["cancel", "timeout"]) {
  test(`catalog assembly adopts the background recovery after its caller's ${interruption}`, { timeout: 5_000 }, async (t) => {
    const fixture = await startSessionServer(t);
    const { rt, clients } = sessionHttpRuntime(t, fixture, interruption === "timeout" ? { callTimeoutMs: 40 } : {});
    await rt.toolsForProject("/repo");
    fixture.expire();
    fixture.tools = [{ name: "echo" }, { name: "new_tool" }];
    const opening = deferred();
    const release = deferred();
    fixture.onRequest = async ({ message }) => {
      if (message.method !== "initialize") return false;
      opening.resolve();
      await release.promise;
      return false;
    };
    const pending = rt.callTool("mcp_expired_echo", {}, "/repo", "cancelled-session");
    const rejected = assert.rejects(pending, { code: interruption === "cancel" ? "TOOL_ABORTED" : "TIMEOUT" });
    await opening.promise;
    if (interruption === "cancel") rt.cancelSessionCalls("cancelled-session");
    await rejected;
    const backgroundHandshake = clients[0].connect();
    release.resolve();
    await backgroundHandshake;
    const descriptors = await rt.toolsForProject("/repo");
    assert.deepEqual(descriptors.map(({ toolName }) => toolName), ["echo", "new_tool"]);
    assert.equal(rt.hasTool("mcp_expired_new_tool"), true);
    assert.deepEqual(rt.statusFor("expired").toolNames, ["echo", "new_tool"]);
    await rt.callTool("mcp_expired_new_tool", { afterInterruption: true }, "/repo");
    assert.equal(fixture.executions.length, 1);
    assert.equal(fixture.requests.filter(({ message }) => message.method === "initialize").length, 2);
  });
}


test("a standalone expired-session probe returns idle and permits catalog rediscovery", async (t) => {
  const fixture = await startSessionServer(t);
  const { rt } = sessionHttpRuntime(t, fixture);
  await rt.toolsForProject("/repo");
  fixture.expire();
  const [status] = await rt.refreshStatuses("/repo");
  assert.equal(status.state, "idle");
  assert.equal(status.toolCount, 0);
  assert.equal(status.authRequired, false);
  assert.equal((await rt.toolsForProject("/repo")).length, 1);
  assert.equal(rt.statusFor("expired").state, "ready");
  assert.equal(fixture.requests.filter(({ message }) => message.method === "initialize").length, 2);
  assert.equal(fixture.executions.length, 0);
});
