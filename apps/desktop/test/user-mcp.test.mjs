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
    if (msg.params.arguments?.exit) process.exit(1);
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

test("servers beyond the active cap are flagged in statuses instead of dropped silently", async (t) => {
  const rt = fakeRuntime(t);
  const servers = Array.from({ length: 17 }, (_, index) =>
    stubRecord(stubDir(), {
      id: `server-${index}`,
      label: `Server ${index}`,
      transport: "http",
      url: "http://localhost/mcp",
    }),
  );
  rt.setRecords(servers);

  const tools = await rt.toolsForProject(null);
  assert.equal(tools.length, 16);

  const statuses = rt.listStatuses(null);
  const flagged = statuses.filter((status) => status.skippedOverCap).map((status) => status.serverId);
  assert.deepEqual(flagged, ["server-16"]);
  assert.equal(statuses.filter((status) => !status.skippedOverCap).length, 16);

  rt.setRecords(servers.slice(0, 16), "/other-repo");
  assert.ok(rt.listStatuses("/other-repo").every((status) => !status.skippedOverCap));

  rt.setRecords([...servers.slice(0, 15), servers[16]]);
  const readmitted = await rt.toolsForProject(null);
  assert.ok(readmitted.some((tool) => tool.fullName === "mcp_server_16_lookup"));
  assert.ok(rt.listStatuses(null).every((status) => !status.skippedOverCap));
});

test("a remembered stdio tool cannot cross a workspace's active-server cap", async (t) => {
  const rt = runtime(t);
  const directory = stubDir();
  const open = projectDir("open");
  const viewed = projectDir("viewed");
  const shared = stubRecord(directory, { id: "shared", env: { STUB_REPORT_CWD: "1" } });
  const admitted = Array.from({ length: 16 }, (_, index) =>
    stubRecord(directory, { id: `server-${index}` }),
  );
  rt.setRecords([shared], open);
  rt.setRecords([...admitted, shared], viewed);
  await rt.toolsForProject(open);
  await rt.toolsForProject(viewed);

  const status = rt.listStatuses(viewed).find(({ serverId }) => serverId === "shared");
  assert.equal(status?.skippedOverCap, true);
  assert.equal(status?.state, "idle");
  assert.equal(status?.toolNames, undefined);
  await assert.rejects(rt.callTool("mcp_shared_lookup", {}, viewed), { errorCode: "TOOL_NOT_FOUND" });
  await rt.callTool("mcp_shared_lookup", {}, open);

  rt.setRecords([...admitted.slice(1), shared], viewed);
  assert.equal(rt.listStatuses(viewed).find(({ serverId }) => serverId === "shared")?.skippedOverCap, undefined);
  assert.match(JSON.stringify(await rt.callTool("mcp_shared_lookup", {}, viewed)), /lookup/);
});

test("mcp.list reports over-cap flags for the queried project, not the open workspace", async (t) => {
  const rt = fakeRuntime(t);
  const servers = Array.from({ length: 17 }, (_, index) =>
    stubRecord(stubDir(), {
      id: `server-${index}`,
      label: `Server ${index}`,
      transport: "http",
      url: "http://localhost/mcp",
    }),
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
      rt.setRecords(projectPath === open ? servers.slice(0, 16) : servers, projectPath ?? null);
      return servers;
    },
    describeError: (error) => error.message,
    sendToRenderer: () => {},
    searchMcpMarket: async () => ({ entries: [] }),
  });

  rt.setRecords(servers, viewed);
  await rt.toolsForProject(viewed);

  const viewedList = await handlers.get(IPC.invoke.mcpList)({ projectPath: viewed });
  const viewedStatuses = viewedList.statuses
    .filter((status) => status.skippedOverCap)
    .map((status) => status.serverId);
  assert.deepEqual(viewedStatuses, ["server-16"]);

  const openList = await handlers.get(IPC.invoke.mcpList)({});
  assert.equal(openList.statuses.length, 16);
  assert.ok(openList.statuses.every((status) => !status.skippedOverCap));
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
  online = true;
  client.callTool = async () => "recovered";
  const cancelled = rt.callTool("mcp_stub_lookup", {}, "/repo", "cancelled-session");
  rt.cancelSessionCalls("cancelled-session");
  await assert.rejects(cancelled, { code: "TOOL_ABORTED" });
  const nextCall = rt.callTool("mcp_stub_lookup", {}, "/repo");
  finishCall({ content: [{ type: "text", text: "completed" }] });
  assert.deepEqual(await pendingCall, { content: [{ type: "text", text: "completed" }] });
  assert.equal(pings, 2);

  assert.equal(await nextCall, "recovered");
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

test("a stdio child that exits during a tool call is rediscovered in the next session", async (t) => {
  const rt = runtime(t);
  const project = projectDir();
  rt.setRecords([stubRecord(stubDir())], project);
  await rt.toolsForProject(project);
  await assert.rejects(rt.callTool("mcp_stub_lookup", { exit: true }, project), { code: "UNAVAILABLE" });
  assert.ok((await rt.toolsForProject(project)).some(({ toolName }) => toolName === "lookup"));
  await rt.callTool("mcp_stub_lookup", {}, project);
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

  assert.deepEqual((await rt.toolsForProject("/repo")).map((tool) => tool.fullName), ["mcp_stub_lookup"]);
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

test("a cancelled recovery caller exits before the shared handshake completes", async (t) => {
  const { rt, client, state } = reconnectingRuntime(t);
  const [tool] = await rt.toolsForProject("/repo");
  client.close();
  const gate = Promise.withResolvers();
  state.gate = gate.promise;
  const first = rt.callTool(tool.fullName, {}, "/repo", "session-a");
  const other = rt.callTool(tool.fullName, {}, "/repo", "session-b");
  const joined = rt.callTool(tool.fullName, {}, "/repo", "session-c");
  rt.cancelSessionCalls("session-a");
  rt.cancelSessionCalls("session-c");
  try {
    await Promise.all([first, joined].map((pending) => assert.rejects(pending, { code: "TOOL_ABORTED" })));
    assert.deepEqual(state.calls, []);
  } finally {
    gate.resolve();
  }
  assert.equal(await other, "lookup");
  assert.deepEqual(state.calls, ["lookup"]);
  assert.equal(state.handshakes, 2);
});

test("cancelling during OAuth refresh does not start a recovery handshake", async (t) => {
  const gate = Promise.withResolvers();
  let refresh = false;
  let handshakes = 0;
  let connected = false;
  const tools = [{ name: "lookup" }];
  const rt = runtime(t, {
    oauth: { getValidAccessToken: async () => refresh ? gate.promise : "token" },
    createClient: () => ({
      connect: async () => { handshakes++; connected = true; return tools; },
      getTools: () => tools, isConnected: () => connected, close: () => { connected = false; },
      callTool: async () => { throw Object.assign(new Error("offline"), { status: 503 }); },
    }),
  });
  rt.setRecords([stubRecord("/unused", { transport: "http", url: "http://localhost/mcp" })]);
  const [tool] = await rt.toolsForProject("/repo");
  await assert.rejects(rt.callTool(tool.fullName, {}, "/repo"), /offline/);
  refresh = true;
  const call = rt.callTool(tool.fullName, {}, "/repo", "stopped");
  rt.cancelSessionCalls("stopped");
  try {
    await assert.rejects(call, { code: "TOOL_ABORTED" });
  } finally {
    gate.resolve("token");
  }
  assert.equal(handshakes, 1);
});

test("an offline server removed during turn assembly contributes no cached schema", async (t) => {
  const gate = Promise.withResolvers();
  const rt = runtime(t, { createClient: ({ server }) => ({
    connect: async () => { if (server.id === "slow") await gate.promise; return [{ name: "lookup" }]; },
    getTools: () => [{ name: "lookup" }], isConnected: () => true, close() {},
    ping: async () => { throw new Error("offline"); },
  }) });
  const offline = stubRecord("/unused", { transport: "http", url: "http://localhost/mcp" });
  const slow = stubRecord("/unused", { id: "slow" });
  rt.setRecords([offline]);
  await rt.toolsForProject("/repo");
  await rt.refreshStatuses("/repo");
  rt.setRecords([offline, slow]);
  const turn = rt.toolsForProject("/repo");
  await new Promise((resolve) => setImmediate(resolve));
  rt.setRecords([slow]);
  gate.resolve();
  assert.deepEqual((await turn).map((tool) => tool.fullName), ["mcp_slow_lookup"]);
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
  const statuses = rt.listStatuses(projectPath);
  assert.deepEqual(
    statuses.map((entry) => [entry.serverId, entry.state]),
    [
      ["stub", "ready"],
      ["second", "idle"],
    ],
  );
  assert.equal(rt.listStatuses().find(({ serverId }) => serverId === "stub")?.state, "idle");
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

for (const failure of ["404", "timeout", "502", "503", "504"]) test(`HTTP ${failure} reports the lost call and handshakes before the next explicit call`, async (t) => {
  let generation = 1;
  const calls = [];
  const fetchImpl = async (_url, { body, headers, signal }) => {
    const { id, method, params } = JSON.parse(body);
    if (method === "initialize") {
      return Response.json({ jsonrpc: "2.0", id, result: {} }, { headers: { "mcp-session-id": String(generation) } });
    }
    if (method === "tools/call") calls.push(params.arguments.label);
    if (params?.arguments?.label === "invoice") {
      return Response.json({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "invoice 401 not found" }] } });
    }
    if (headers["mcp-session-id"] !== String(generation)) {
      if (failure === "timeout" && method === "tools/call") {
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      return new Response(null, { status: params?.arguments?.label === "first" ? Number(failure) : 404 });
    }
    if (id === undefined) return new Response(null, { status: 202 });
    const result = method === "tools/list" ? { tools: [{ name: "lookup" }] } : { content: [{ type: "text", text: "ok" }] };
    return Response.json({ jsonrpc: "2.0", id, result });
  };
  const rt = runtime(t, { createClient: (config) => new McpServerClient({ ...config, fetchImpl, callTimeoutMs: 100 }) });
  rt.setRecords([stubRecord("/unused", { transport: "http", url: "http://localhost/mcp" })]);
  await rt.toolsForProject("/repo");
  await assert.rejects(rt.callTool("mcp_stub_lookup", { label: "invoice" }, "/repo"), /invoice 401/);
  assert.equal(rt.statusFor("stub").state, "ready");
  generation++;
  await assert.rejects(rt.callTool("mcp_stub_lookup", { label: "first" }, "/repo"), failure === "timeout" ? /timed out/ : new RegExp(failure));
  assert.equal(rt.statusFor("stub").state, failure === "404" ? "ready" : "failed");
  const [nextTurnTool] = await rt.toolsForProject("/repo");
  assert.equal(nextTurnTool?.fullName, "mcp_stub_lookup");
  assert.match(JSON.stringify(await rt.callTool(nextTurnTool.fullName, { label: "second" }, "/repo")), /ok/);
  assert.deepEqual(calls, ["invoice", "first", "second"]);
});

function sessionHttpRuntime(t, fixture, options = {}) {
  const clients = [];
  const rt = new UserMcpRuntime({
    createClient: (config) => {
      const client = new McpServerClient({
        ...config,
        connectTimeoutMs: 1_000,
        callTimeoutMs: 2_000,
        ...options,
      });
      clients.push(client);
      return client;
    },
  });
  const record = {
    id: "expired",
    label: "Expired HTTP",
    transport: "http",
    url: fixture.url,
    enabled: true,
    scope: { mode: "global", projects: [] },
    level: "global",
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
  await assert.rejects(rt.callTool("mcp_expired_echo", {}, "/repo"), {
    code: "HTTP_ERROR",
    status: 404,
  });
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
  await assert.rejects(rt.callTool("mcp_expired_echo", {}, "/repo"), { status: 404 });
  assert.equal(rt.statusFor("expired").state, "failed");
  assert.equal(rt.statusFor("expired").toolCount, 0);
  assert.equal(rt.statusFor("expired").authRequired, false);
  assert.match(rt.statusFor("expired").message, /503/);
  // The release branch retains offline declarations for explicit retries.
  const before = fixture.requests.length;
  assert.deepEqual((await rt.toolsForProject("/repo")).map((tool) => tool.fullName), ["mcp_expired_echo"]);
  assert.equal(fixture.requests.length, before);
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
  assert.equal(
    fixture.requests.filter(({ message }) => message.method === "initialize").length,
    2,
  );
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
    const rejected = assert.rejects(
      rt.callTool("mcp_expired_echo", {}, "/repo"),
      (error) => {
        assert.ok(["UNAVAILABLE", "TOOL_NOT_FOUND"].includes(error.code ?? error.errorCode));
        return true;
      },
    );
    await opening.promise;
    if (change === "dispose") rt.disposeAll();
    else {
      rt.setRecords([
        {
          ...record,
          ...(change === "disabled" ? { enabled: false } : {}),
          ...(change === "configuration" ? { url: `${fixture.url}?changed=1` } : {}),
          ...(change === "scope" ? { scope: { mode: "projects", projects: ["/other"] } } : {}),
        },
      ], "/repo");
    }
    release.resolve();
    await rejected;
    assert.equal(fixture.executions.length, 0);
    assert.equal(
      fixture.requests.filter(({ message }) => message.method === "tools/call").length,
      1,
    );
    if (change === "dispose") assert.equal(rt.hasTool("mcp_expired_echo"), false);
  });
}

for (const status of [404, 500]) {
  test(`a late settings ping returning ${status} cannot mark a freshly recovered HTTP session failed`, { timeout: 5_000 }, async (t) => {
    const fixture = await startSessionServer(t);
    const { rt } = sessionHttpRuntime(t, fixture);
    await rt.toolsForProject("/repo");
    const pingSent = deferred();
    const release = deferred();
    fixture.onRequest = async ({ message }, response) => {
      if (message.method !== "ping") return false;
      pingSent.resolve();
      await release.promise;
      response.writeHead(status).end();
      return true;
    };
    const probe = rt.refreshStatuses("/repo");
    await pingSent.promise;
    fixture.expire();
    await assert.rejects(rt.callTool("mcp_expired_echo", {}, "/repo"), { status: 404 });
    release.resolve();
    await probe;
    assert.equal(rt.statusFor("expired").state, "ready");
    assert.equal((await rt.toolsForProject("/repo")).length, 1);
    await rt.callTool("mcp_expired_echo", {}, "/repo");
    assert.equal(
      fixture.requests.filter(({ message }) => message.method === "initialize").length,
      2,
    );
  });
}

test("a late tool response cannot mark a replacement HTTP session as unauthorized", { timeout: 5_000 }, async (t) => {
  const fixture = await startSessionServer(t);
  const { rt } = sessionHttpRuntime(t, fixture);
  await rt.toolsForProject("/repo");
  const callSent = deferred();
  const release = deferred();
  fixture.onRequest = async ({ message }, response) => {
    if (message.method !== "tools/call" || !message.params.arguments.delayed) return false;
    callSent.resolve();
    await release.promise;
    response.writeHead(401).end();
    return true;
  };
  const stale = assert.rejects(rt.callTool("mcp_expired_echo", { delayed: true }, "/repo"), { status: 401 });
  await callSent.promise;
  fixture.expire();
  await assert.rejects(rt.callTool("mcp_expired_echo", {}, "/repo"), { status: 404 });
  release.resolve();
  await stale;
  assert.equal(rt.statusFor("expired").authRequired, false);
  assert.equal((await rt.toolsForProject("/repo")).length, 1);
});

test("a session-expired probe before a pending call's 404 cannot pin recovery as failed", { timeout: 5_000 }, async (t) => {
  const fixture = await startSessionServer(t);
  const { rt } = sessionHttpRuntime(t, fixture);
  await rt.toolsForProject("/repo");
  const callSent = deferred();
  const release = deferred();
  fixture.onRequest = async ({ message, headers }) => {
    if (
      message.method !== "tools/call" ||
      headers["mcp-session-id"] !== "session-1"
    ) return false;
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
  assert.equal(
    fixture.requests.filter(({ message }) => message.method === "initialize").length,
    2,
  );
});

for (const interruption of ["cancel", "timeout"]) {
  test(`catalog assembly adopts the background recovery after its caller's ${interruption}`, { timeout: 5_000 }, async (t) => {
    const fixture = await startSessionServer(t);
    const { rt, clients } = sessionHttpRuntime(
      t,
      fixture,
      interruption === "timeout" ? { callTimeoutMs: 40 } : {},
    );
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
    const pending = rt.callTool(
      "mcp_expired_echo",
      {},
      "/repo",
      "cancelled-session",
    );
    const rejected = assert.rejects(pending, {
      code: interruption === "cancel" ? "TOOL_ABORTED" : "TIMEOUT",
    });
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
    await rt.callTool(
      "mcp_expired_new_tool",
      { afterInterruption: true },
      "/repo",
    );
    assert.equal(fixture.executions.length, 1);
    assert.equal(
      fixture.requests.filter(({ message }) => message.method === "initialize").length,
      2,
    );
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
  assert.equal(
    fixture.requests.filter(({ message }) => message.method === "initialize").length,
    2,
  );
  assert.equal(fixture.executions.length, 0);
});
