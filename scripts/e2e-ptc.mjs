import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AgentSidecar } from "../packages/host-runtime/dist/agent-sidecar.js";
import { HostProcess } from "../packages/host-runtime/dist/host-process.js";
import { executeScheduledTask } from "../apps/desktop/electron/main/runtime/scheduled-runner.ts";
import { UserMcpRuntime } from "../apps/desktop/electron/main/user-mcp.ts";
import { McpServerClient } from "../apps/desktop/electron/main/plugin-mcp.ts";
import { startSessionServer } from "../apps/desktop/test/helpers/mcp-session-server.mjs";
import { isolatedEnv } from "./e2e/hosted-search-sidecar.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";
import { beginTurn, configureSession, createSession, endTurn } from "./e2e/session.mjs";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { scriptSummary } = await import("../apps/desktop/src/lib/script-activity.ts");

const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "pi-ptc-"));
const env = await isolatedEnv(directory);
const workspace = env.HOME;
const host = new HostProcess({ binaryPath: resolveHostBinary(), dataDir: env.PI_DESKTOP_DATA_DIR, env,
  onStderr: chunk => { if (process.env.DEBUG_HOST) process.stderr.write(chunk); } });
const endpoint = await startSessionServer();
const mcp = new UserMcpRuntime({ createClient: config => new McpServerClient(config) });
const plugin = { name: "plugin_demo_publish", description: "Publish a synthetic report", risk: "high",
  parameters: { type: "object", properties: {}, required: [] }, ptcBinding: randomUUID() };
let current;
let sidecar;
let shell;
let descriptor;
const tool = (name, args = {}) => ({ name, args });
const script = code => tool("codemode", { code });
const search = query => tool("ToolSearch", { query });
const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  if (!current || request.url !== "/v1/chat/completions") return response.writeHead(400).end();
  current.requests.push(JSON.parse(body));
  const batch = current.replies.shift();
  const delta = batch ? { role: "assistant", tool_calls: [batch].flat().map(({ name, args }, index) => ({
    index, id: randomUUID(), type: "function", function: { name, arguments: JSON.stringify(args) },
  })) } : { role: "assistant", content: "Finished." };
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const [value, finish] of [[delta, null], [{}, batch ? "tool_calls" : "stop"]]) {
    response.write(`data: ${JSON.stringify({ id: "fixture", model: "fixture", choices: [{ index: 0, delta: value, finish_reason: finish }] })}\n\n`);
  }
  response.end("data: [DONE]\n\n");
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
const provider = {
  id: "offline-fixture", name: "Offline fixture", vendorKey: "custom", baseUrl,
  modelId: "fixture", apiKey: "offline-only", apiStyle: "chat_completions",
  supportsReasoning: false, supportedThinkingLevels: ["off"],
  modelConfig: { source: "generic", name: "Fixture", baseUrl, reasoning: false, input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 16000 },
};

async function dispatch(method, params, turn) {
  if (method === "permissions.request") {
    turn.approvals.push(params.toolName);
    if (turn.waitMs) await delay(turn.waitMs);
    const decision = await turn.decide(params.toolName);
    if (decision === "stop") {
      await sidecar.call("agent.abort", { sessionId: params.sessionId, turnId: turn.id });
    } else await host.call("permissions.resolve", { requestId: params.requestId, decision });
  } else if (method === "plugins.execute") {
    assert.equal(params.turnId, turn.id);
    const userMcp = params.toolName === descriptor.fullName;
    assert(userMcp || params.toolName === plugin.name);
    if (turn.mode === "ptc" || turn.codemodeEnabled) assert.equal(params.ptcBinding, userMcp ? descriptor.binding : plugin.ptcBinding);
    let content = { delivered: true };
    if (userMcp) {
      try {
        content = await mcp.callTool(params.toolName, params.args, workspace, params.sessionId, params.ptcBinding ?? undefined);
      } catch (error) {
        if (error.errorCode !== "TOOL_NOT_FOUND") throw error;
        await host.call("plugins.resolveExecution", { executionId: params.executionId, ok: false,
          errorCode: error.errorCode, content: { error: error.message } });
        return;
      }
    }
    turn.dispatched.push(params.toolName);
    await host.call("plugins.resolveExecution", { executionId: params.executionId, ok: true, content });
  }
}
host.onNotification((method, params) => {
  const turn = current;
  if (turn) void dispatch(method, params, turn).catch(turn.done.reject);
});

function startSidecar() {
  const child = new AgentSidecar({ launch: { command: process.execPath, cwd: workspace, env,
    args: [fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url))] },
    onStderr: chunk => { if (process.env.DEBUG_HOST) process.stderr.write(chunk); },
  });
  child.setHost(host);
  child.onNotification((method, envelope) => {
    if (method !== "agent.event" || !current || envelope.turnId !== current.id) return;
    const { event } = envelope;
    if (event.type === "error") current.errors.push(event.error);
    if (event.type === "tool_start") current.calls.set(event.toolCallId, { ...event, parent: envelope.nestedParentToolCallId });
    if (event.type === "tool_end") current.results.push({ ...event, start: current.calls.get(event.toolCallId) });
    if (event.type === "agent_end") current.done.resolve();
  });
  return child;
}

async function prompt(session, mode, replies, options = {}) {
  if (!options.scheduledPrompt) await configureSession(host, session, mode, options.ask ? "ask" : "auto");
  const id = await beginTurn(host, session.id);
  const userMessageId = randomUUID();
  const content = options.scheduledPrompt ?? "Inspect the synthetic fixtures.";
  await host.call("session.appendMessage", { sessionId: session.id, turnId: id,
    message: { id: userMessageId, role: "user", content, createdAt: new Date().toISOString() } });
  const turn = { id, mode, replies: [...replies], requests: [], calls: new Map(), results: [], errors: [],
    approvals: [], dispatched: [], done: Promise.withResolvers(), decide: () => "allow-once", ...options };
  current = turn;
  const timer = setTimeout(() => turn.done.reject(new Error(`Turn timeout: ${JSON.stringify(turn.errors)}`)), 45_000);
  try {
    const tools = [plugin, { name: descriptor.fullName, parameters: { type: "object", properties: {}, required: [] },
      description: "Echo a fixture", mcpServerId: descriptor.serverId, ptcBinding: descriptor.binding }];
    const start = performance.now();
    await sidecar.call("agent.prompt", {
      sessionId: session.id, turnId: id, userMessageId, content, mode, provider, projectPath: workspace,
      commandShell: shell, thinkingLevel: "off", compactionSettings: { enabled: false, reserveTokens: 0, keepRecentTokens: 0 },
      codemodeEnabled: turn.codemodeEnabled,
      pluginTools: tools.map(({ ptcBinding, ...definition }) => mode === "ptc" || turn.codemodeEnabled ? { ...definition, ptcBinding } : definition),
    });
    await turn.done.promise;
    turn.elapsed = performance.now() - start;
    if (!turn.stopped) assert.deepEqual(turn.errors, []);
    assert.equal(turn.replies.length, 0);
    if (!turn.expectError) assert.deepEqual(turn.results.filter(row => row.isError).map(row => row.result), []);
    await endTurn(host, id, turn.stopped ? "aborted" : "completed");
    return turn;
  } finally {
    clearTimeout(timer);
    current = undefined;
  }
}

async function verifyScriptBindings(servers, mode) {
  const session = await createSession(host, workspace, `${mode} script bindings`, mode);
  const settings = { ask: true, codemodeEnabled: mode === "agent" };
  const calls = [search(plugin.name), search(descriptor.fullName), script(`
    await tools.${plugin.name}({});
    return await tools.${descriptor.fullName}({});
  `)];
  const before = endpoint.executions.length;
  const stale = await prompt(session, mode, calls, { ...settings, expectError: true,
    decide: name => {
      if (name === descriptor.fullName) mcp.setRecords(servers.map(server => ({ ...server, label: `${mode} replacement` })), workspace);
      return "allow-once";
    },
  });
  assert(stale.approvals.includes(descriptor.fullName));
  assert.deepEqual(stale.dispatched, [plugin.name]);
  assert(stale.results.some(row => row.start?.toolName === descriptor.fullName && row.isError));
  assert.equal(endpoint.executions.length, before);
  const original = descriptor.binding;
  [descriptor] = await mcp.toolsForProject(workspace);
  assert.notEqual(descriptor.binding, original);
  const retry = await prompt(session, mode, calls, settings);
  assert.deepEqual(retry.dispatched, [plugin.name, descriptor.fullName]);
  assert.equal(endpoint.executions.length, before + 1);
  console.log(`PASS ${mode} scripts: replacing MCP during approval blocks dispatch until rediscovery and retry`);
  for (const decision of ["deny", "stop"]) {
    const path = `${mode}-${decision}.txt`;
    const turn = await prompt(session, mode, [script(`await tools.Write({ path: '${path}', content: 'blocked' });`)], {
      ...settings, stopped: decision === "stop", expectError: true, decide: () => decision,
    });
    assert.deepEqual(turn.approvals, ["Write"]);
    const start = [...turn.calls.values()].find(row => row.toolName === "Write" && row.parent);
    assert(start);
    const child = turn.results.find(row => row.toolCallId === start.toolCallId);
    const parent = turn.results.find(row => row.toolCallId === start.parent);
    assert(parent?.isError);
    if (decision === "stop") {
      assert.equal(parent.result.details.errorKind, "aborted");
      assert.equal(parent.result.details.calls[0].status, "cancelled");
    }
    const summary = scriptSummary([{ toolName: start.toolName, toolArgs: start.args,
      toolStatus: child ? (child.isError ? "error" : "success") : "running", toolResult: child?.result }], false);
    assert.deepEqual(summary, { files: 0, failed: 0, denied: decision === "deny" ? 1 : 0, uncertain: decision === "stop" });
    await assert.rejects(readFile(join(workspace, path)), { code: "ENOENT" });
  }
  console.log(`PASS ${mode} scripts: nested transcript distinguishes denial and Stop from failure`);
}

async function verifyScheduledPtc() {
  const { task } = await host.call("scheduled.create", {
    title: "Scheduled PTC", prompt: "Read the source fixture.", mode: "ptc", cadence: "hourly",
    schedule: { hour: 0, minute: 0, weekday: 0 }, enabled: true,
  });
  await host.call("scheduled.update", { id: task.id, configJson: { nextRunAt: Date.now() - 1000 } });
  const run = await executeScheduledTask({
    host, id: task.id, automatic: true, isCurrent: () => true, runs: new Map(),
    prompt: async (id, scheduledPrompt) => {
      const { session } = await host.call("session.get", { id });
      assert.equal(session.mode, "ptc");
      assert.equal(session.permissionMode, "ask");
      assert.equal(scheduledPrompt, task.prompt);
      const turn = await prompt(session, session.mode, [script(`
        const { content } = await tools.Read({ path: 'source.txt' });
        if (!content.includes('fixture-line')) throw new Error('wrong content');
        return 'verified';
      `)], { scheduledPrompt });
      const names = turn.requests[0].tools.map(entry => entry.function.name);
      assert(names.includes("codemode") && !names.includes("Read"));
      assert(turn.results.some(row => row.start?.toolName === "Read" && row.start.parent));
    },
  });
  assert.equal((await host.call("scheduled.finishRun", { runId: run.runId })).ok, true);
  console.log("PASS scheduled PTC: persisted mode, script-only declarations and nested read");
}

async function verifyScriptResults() {
  await writeFile(join(workspace, "data.json"), '{\n  "name": "demo"\n}\n');
  // Files whose own text looks like a numbered Read window must survive a copy.
  const marked = "[notes.txt#ABCD]\n1:literal first line\n2:literal second line";
  const texts = { "marked.txt": marked, "marked-end.txt": `${marked}\n\n`, "header.txt": "[notes.txt#ABCD]\nplain\n",
    "plain.txt": "1:first\nlast\n", "open-end.txt": "first\nlast", "empty.txt": "" };
  for (const [name, text] of Object.entries(texts)) await writeFile(join(workspace, name), text);
  const session = await createSession(host, workspace, "PTC tool results", "ptc");
  const turn = await prompt(session, "ptc", [script(`
    const { content, tag } = await tools.Read({ path: 'data.json' });
    const { matches: [hit] } = await tools.Grep({ pattern: 'demo', path: 'data.json' });
    const { matches: files } = await tools.Glob({ pattern: 'data.*' });
    const { stdout } = await tools.Bash({ command: 'echo ok' });
    await tools.Write({ path: 'copy.json', content });
    for (const path of ${JSON.stringify(Object.keys(texts))}) {
      await tools.Write({ path: 'copy-' + path, content: (await tools.Read({ path })).content });
    }
    await tools.Edit({ path: 'data.json', tag, ops: 'PUT 2.=2:\\n+  "name": "edited"' });
    return { name: JSON.parse(content).name, line: hit.line, files, stdout };
  `)]);
  const { result } = turn.results.find(row => row.start?.toolName === "codemode");
  assert.deepEqual(JSON.parse(result.content[0].text.split("Output:\n")[1]),
    { name: "demo", line: 2, files: ["data.json"], stdout: "ok\n" });
  assert.equal(await readFile(join(workspace, "copy.json"), "utf8"), '{\n  "name": "demo"\n}\n');
  for (const [name, text] of Object.entries(texts)) assert.equal(await readFile(join(workspace, `copy-${name}`), "utf8"), text, name);
  // A direct call still drops the markup of a pasted Read window.
  await prompt(session, "agent", [tool("Write", { path: "pasted.txt", content: marked })]);
  assert.equal(await readFile(join(workspace, "pasted.txt"), "utf8"), "literal first line\nliteral second line");
  assert.match(await readFile(join(workspace, "data.json"), "utf8"), /"edited"/);
  console.log("PASS PTC scripts: Host tool results arrive as objects with raw file text");
}

async function verify() {
  const session = await createSession(host, workspace, "PTC offline fixture", "ptc");
  const batch = await prompt(session, "ptc", [search(descriptor.fullName), search(plugin.name), script(`
    const { content } = await tools.Read({ path: 'source.txt' });
    if (!content.includes('fixture-line')) throw new Error('wrong content');
    await tools.Write({ path: 'report.txt', content: 'draft' });
    await tools.Edit({ path: 'report.txt', old_string: 'draft', new_string: 'final' });
    await tools.Bash({ command: 'echo test' });
    await tools.${descriptor.fullName}({});
    return await tools.${plugin.name}({});
  `)], { ask: true });
  assert.equal(await readFile(join(workspace, "report.txt"), "utf8"), "final");
  assert.deepEqual(batch.dispatched, [descriptor.fullName, plugin.name]);
  assert(batch.approvals.includes(plugin.name));
  assert.equal(endpoint.executions.length, 1);
  assert.equal(batch.results.filter(row => row.start?.parent).length, 6);
  const declarations = batch.requests[0].tools;
  const names = declarations.map(entry => entry.function.name);
  assert(names.includes("codemode") && names.includes("ToolSearch"));
  for (const name of ["Read", "Write", "Edit", "Bash", plugin.name, descriptor.fullName]) assert(!names.includes(name));
  for (const request of batch.requests) {
    assert.deepEqual(request.tools, declarations);
    assert(!JSON.stringify(request).includes(plugin.ptcBinding));
    assert(!JSON.stringify(request).includes(descriptor.binding));
  }
  assert(!JSON.stringify(batch.requests.at(-1).messages).includes("fixture-line-private-body"));
  await sidecar.dispose();
  sidecar = startSidecar();
  const restored = await prompt(session, "ptc", [script(`return await tools.${plugin.name}({});`)], { ask: true });
  assert.deepEqual(restored.dispatched, [plugin.name]);
  assert.deepEqual(restored.approvals, [plugin.name]);
  assert.deepEqual(restored.requests[0].tools, declarations);
  const refused = await prompt(session, "ptc", [search(plugin.name), script(`
    await tools.Write({ path: 'partial.txt', content: 'saved' });
    await tools.${plugin.name}({});
  `)], { ask: true, expectError: true, decide: name => name === plugin.name ? "deny" : "allow-once" });
  assert.equal(await readFile(join(workspace, "partial.txt"), "utf8"), "saved");
  assert.equal(refused.dispatched.length, 0);
  assert(refused.results.some(row => row.start?.toolName === plugin.name && row.isError));
  const failed = refused.results.find(row => row.start?.toolName === "codemode");
  assert(failed?.isError);
  assert.match(JSON.stringify(failed.result.content), /Write/);
  const stopped = await prompt(session, "ptc", [script("await tools.Write({ path: 'cancel.txt', content: 'must not run' });")],
    { ask: true, stopped: true, expectError: true, decide: async () => {
      await assert.rejects(host.call("session.configure", { id: session.id, mode: "agent" }), { errorCode: "PLAN_CONFIGURATION_BLOCKED" });
      assert.equal((await host.call("session.get", { id: session.id })).session.mode, "ptc");
      return "stop";
    } });
  assert.deepEqual(stopped.approvals, ["Write"]);
  const aborted = stopped.results.find(row => row.start?.toolName === "codemode");
  assert(aborted?.isError);
  assert.equal(aborted.result.details.errorKind, "aborted");
  assert.deepEqual(aborted.result.details.calls.map(call => [call.name, call.status]), [["Write", "cancelled"]]);
  await assert.rejects(readFile(join(workspace, "cancel.txt")), { code: "ENOENT" });
  const agent = await prompt(session, "agent", [tool("Read", { path: "report.txt" })]);
  assert(agent.requests[0].tools.some(entry => entry.function.name === "Read"));
  assert(!agent.requests[0].tools.some(entry => entry.function.name === "codemode"));
  const resumed = await prompt(session, "ptc", [script("return await tools.Read({ path: 'report.txt' });")]);
  for (const request of resumed.requests) assert.deepEqual(request.tools, declarations);
  assert(resumed.results.some(row => row.start?.toolName === "Read" && row.start.parent));
  const worker = await host.call("session.collaboration.spawn", {
    sourceSessionId: session.id, pluginId: "pi.session-orchestrator", idempotencyKey: "ptc-worker",
    content: "Verify the fixture", title: "PTC worker",
  });
  assert.equal((await host.call("session.get", { id: worker.sessionId })).session.mode, "agent");
  assert.equal((await host.call("session.get", { id: session.id })).session.mode, "ptc");
  console.log("PASS PTC: real sidecar, Host, MCP, permissions, partial writes, Stop and Agent round trip");
}

try {
  await host.handshake();
  await host.call("workspace.set", { path: workspace });
  shell = (await host.call("commandShells.list")).effective;
  await writeFile(join(workspace, "source.txt"), "fixture-line-private-body\n");
  await host.call("mcp.upsert", { server: { id: "notes", label: "Synthetic Notes", level: "global", transport: "http",
    url: endpoint.url, enabled: true, scope: { mode: "global", projects: [] } } });
  const { servers } = await host.call("mcp.active", { projectPath: workspace });
  mcp.setRecords(servers, workspace);
  [descriptor] = await mcp.toolsForProject(workspace);
  assert(descriptor);
  sidecar = startSidecar();
  await verifyScheduledPtc();
  await verify();
  await verifyScriptResults();
  for (const mode of ["agent", "ptc"]) await verifyScriptBindings(servers, mode);
  if (process.argv.includes("--benchmark")) {
    const { measurePtc } = await import("./e2e/ptc-baseline.mjs");
    await measurePtc({
      prompt, workspace, tool, search, script, mcpName: descriptor.fullName,
      session: () => createSession(host, workspace, "PTC paired baseline"),
      restart: async () => { await sidecar.dispose(); sidecar = startSidecar(); },
      reconnect: async () => {
        mcp.setRecords([], workspace);
        mcp.setRecords(servers, workspace);
        [descriptor] = await mcp.toolsForProject(workspace);
        assert(descriptor);
      },
    });
  }
} finally {
  await sidecar?.dispose();
  await host.dispose();
  mcp.disposeAll();
  await endpoint.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
