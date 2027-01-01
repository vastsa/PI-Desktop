import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  McpControlServer,
  createMcpControlController,
  mcpControlRendererEvent,
} = await import("../electron/main/mcp-control.ts");
const { createUiControlInvoker } = await import("../electron/main/ui-control.ts");

const fixtureChannels = {
  appGetVersion: "pi-desktop/app/getVersion",
  projectSet: "pi-desktop/project/set",
  sessionCreate: "pi-desktop/session/create",
};

const pluginCaller = { source: "plugin", pluginContext: { pluginId: "demo.pet" }, userGesture: true };

async function post(url, token, body, headers = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  return { response, body: raw ? JSON.parse(raw) : null };
}

test("ui/newTask routes an authorized plugin to the native New Task command with no arguments", async () => {
  const ipcCalls = [];
  const deliveries = [];
  const completions = [];
  const controller = createMcpControlController({
    channels: fixtureChannels,
    invoke: async (channel, args) => {
      ipcCalls.push({ channel, args });
      return { ok: true };
    },
    invokeUiNewTask: async (input) => {
      deliveries.push(input);
      return { ok: true };
    },
    onOperationComplete: (operation, result, args, source) => {
      completions.push({ operation: operation.id, result, args, source });
    },
  });

  const operation = controller.operations.find((entry) => entry.id === "ui/newTask");
  assert.ok(operation, "ui/newTask is listed for plugin callers");
  assert.equal(operation.risk, "write");
  assert.equal(operation.pluginOnly, true);
  assert.equal(operation.channel, "internal:ui");

  const first = await controller.invoke({
    operation: "ui/newTask",
    args: [],
    ...pluginCaller,
  });
  assert.deepEqual(first, { ok: true });
  // A repeated click is a second native New Task, not a deduplicated no-op.
  const second = await controller.invoke({
    operation: "ui/newTask",
    ...pluginCaller,
  });
  assert.deepEqual(second, { ok: true });

  assert.equal(deliveries.length, 2);
  assert.deepEqual(deliveries[0].args, []);
  assert.equal(deliveries[0].source, "plugin");
  assert.equal(deliveries[0].userGesture, true);
  assert.deepEqual(deliveries[0].pluginContext, { pluginId: "demo.pet" });
  assert.equal(deliveries[1].operation, "ui/newTask");
  assert.deepEqual(ipcCalls, [], "ui/newTask never invokes an arbitrary IPC channel");
  assert.equal(
    mcpControlRendererEvent(operation, first, [], "plugin"),
    null,
    "the native menu event is the only renderer route; no session refresh event is emitted",
  );
  assert.deepEqual(
    completions.map((entry) => entry.operation),
    ["ui/newTask", "ui/newTask"],
  );
});

test("ui/newTask rejects arbitrary arguments and non-plugin callers before delivery", async () => {
  const deliveries = [];
  const completions = [];
  const controller = createMcpControlController({
    channels: fixtureChannels,
    invoke: async () => ({ ok: true }),
    invokeUiNewTask: async (input) => {
      deliveries.push(input);
      return { operation: "ui/newTask", delivered: true };
    },
    onOperationComplete: (operation) => completions.push(operation.id),
  });

  for (const args of [["prompt"], [{}], [null], [""], [{ title: "x" }]]) {
    await assert.rejects(
      () => controller.invoke({ operation: "ui/newTask", args, ...pluginCaller }),
      (error) => error.code === "INVALID_PARAMS",
      `args ${JSON.stringify(args)} must be rejected`,
    );
  }

  for (const caller of [
    {},
    { source: "mcp" },
    { source: "plugin" },
    { source: "plugin", pluginContext: {} },
    { source: "plugin", pluginContext: { pluginId: "  " } },
  ]) {
    await assert.rejects(
      () => controller.invoke({ operation: "ui/newTask", args: [], ...caller }),
      (error) => error.code === "PERMISSION_DENIED",
      `caller ${JSON.stringify(caller)} must be refused`,
    );
  }

  assert.deepEqual(deliveries, [], "refused calls never reach the native command");
  assert.deepEqual(completions, []);
});

test("ui/newTask requires a trusted gesture from the plugin call", async () => {
  const deliveries = [];
  const invoker = createUiControlInvoker(async () => {
    deliveries.push(true);
    return true;
  });
  const controller = createMcpControlController({
    channels: fixtureChannels,
    invoke: async () => ({ ok: true }),
    invokeUiNewTask: invoker,
  });

  for (const input of [
    { operation: "ui/newTask", args: [], source: "plugin", pluginContext: { pluginId: "demo.pet" } },
    { operation: "ui/newTask", args: [], source: "plugin", pluginContext: { pluginId: "demo.pet" }, userGesture: false },
  ]) {
    await assert.rejects(
      () => controller.invoke(input),
      (error) => error.code === "PERMISSION_DENIED",
      JSON.stringify(input),
    );
  }
  await assert.rejects(
    () => invoker({ operation: "ui/newTask", args: [], source: "plugin", pluginContext: { pluginId: "demo.pet" } }),
    (error) => error.code === "PERMISSION_DENIED",
  );
  assert.deepEqual(deliveries, [], "a call without a trusted gesture never reaches the native command");
});

test("ui/newTask is absent unless the host wires it and stays off the external MCP surface", async (t) => {
  const unwired = createMcpControlController({
    channels: fixtureChannels,
    invoke: async () => ({ ok: true }),
  });
  assert.equal(
    unwired.operations.some((operation) => operation.id === "ui/newTask"),
    false,
    "the plugin-only op is only registered by a host that can deliver it",
  );
  await assert.rejects(
    () => unwired.invoke({ operation: "ui/newTask", args: [], ...pluginCaller }),
    (error) => error.code === "NOT_FOUND",
  );

  const controller = createMcpControlController({
    channels: fixtureChannels,
    invoke: async () => ({ ok: true }),
    invokeUiNewTask: async () => ({ ok: true }),
  });
  const server = new McpControlServer({
    dataDir: mkdtempSync(join(tmpdir(), "pi-mcp-ui-new-task-")),
    port: 0,
    channels: fixtureChannels,
    controller,
    invoke: async () => ({}),
  });
  t.after(() => server.stop());
  const info = await server.start();
  assert.ok(info);

  const initialized = await post(info.url, info.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18" },
  });
  const sessionId = initialized.response.headers.get("mcp-session-id");
  assert.ok(sessionId);

  const listed = await post(
    info.url,
    info.token,
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { "Mcp-Session-Id": sessionId },
  );
  const toolNames = listed.body.result.tools.map((tool) => tool.name);
  assert.equal(toolNames.includes("ui/newTask"), false);
  const invokeTool = listed.body.result.tools.find((tool) => tool.name === "pi_desktop_invoke");
  assert.equal(invokeTool.inputSchema.properties.operation.enum.includes("ui/newTask"), false);

  const described = await post(
    info.url,
    info.token,
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "pi_control_describe", arguments: {} } },
    { "Mcp-Session-Id": sessionId },
  );
  assert.equal(
    described.body.result.structuredContent.some((entry) => entry.id === "ui/newTask"),
    false,
  );

  const hidden = await post(
    info.url,
    info.token,
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "pi_desktop_invoke", arguments: { operation: "ui/newTask", args: [] } },
    },
    { "Mcp-Session-Id": sessionId },
  );
  assert.equal(hidden.body.result.isError, true);
  assert.equal(hidden.body.result.structuredContent.error.code, "NOT_FOUND");
});

test("deliverApplicationMenuCommand reports whether the native command reached the window", async () => {
  const mainSource = await readFileAsync(
    new URL("../electron/main/bootstrap/app-lifecycle.ts", import.meta.url),
    "utf8",
  );
  const deliverStart = mainSource.indexOf("async function deliverApplicationMenuCommand");
  const deliverEnd = mainSource.indexOf("function dispatchApplicationMenuCommand");
  assert.ok(deliverStart >= 0 && deliverEnd > deliverStart);
  const deliver = mainSource.slice(deliverStart, deliverEnd);
  assert.match(deliver, /Promise<boolean>/);
  assert.match(deliver, /return false;/);
  assert.match(deliver, /window\.restore\(\)/);
  assert.match(deliver, /window\.show\(\)/);
  assert.match(deliver, /window\.focus\(\)/);
  assert.match(deliver, /sendToRenderer\(IPC\.event\.menuCommand, \{ command \}\)/);
  assert.match(deliver, /return true;/);
});

test("ui/newTask is wired to the existing native newTask menu command end to end", async () => {
  const indexSource = await readFileAsync(
    new URL("../electron/main/index.ts", import.meta.url),
    "utf8",
  );
  const startupSource = await readFileAsync(
    new URL("../electron/main/bootstrap/startup.ts", import.meta.url),
    "utf8",
  );
  const runtimeSource = await readFileAsync(
    new URL("../src/features/app/useAppShellRuntime.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    indexSource,
    /invokeUiNewTask:\s*createUiControlInvoker\(\(options\) =>\s*deliverApplicationMenuCommand\("newTask", options\),\s*\)/,
  );
  assert.match(startupSource, /invokeUiNewTask:\s*deps\.invokeUiNewTask/);
  // The native renderer handler owns blank-task reuse, project draft handling and composer focus.
  const newTaskCase = runtimeSource.slice(
    runtimeSource.indexOf('case "newTask":'),
    runtimeSource.indexOf('case "openProject":'),
  );
  assert.match(newTaskCase, /store\.newSession\(\)/);
  assert.match(newTaskCase, /\.composer-input/);
  assert.match(newTaskCase, /\.focus\(\)/);
});
