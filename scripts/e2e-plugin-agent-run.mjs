#!/usr/bin/env node
/** Real plugin child, model adapter and Rust host; only inference is simulated. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { forkPluginProcess } from "../apps/desktop/test/helpers/plugin-projects.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const { PluginRuntime } = await import("../apps/desktop/electron/main/plugin-runtime.ts");
const { createPluginRunService } = await import("../apps/desktop/electron/main/plugin-agent-run.ts");

function reply(response, step) {
  const [name, args] = [
    ["plugin_demo_runs_lookup", {}], ["Write", { path: "note.txt", content: "scratch-only" }],
    ["Read", { path: "note.txt" }], [],
    ["Delegate", { target: "research", text: "read project note" }],
    ["Read", { path: "missing.txt" }],
    ["Edit", { path: "note.txt", old_string: "missing", new_string: "wrong" }],
    ["Grep", { pattern: "[" }],
  ][step];
  const delta = name ? { tool_calls: [{ index: 0, id: "call_" + step, type: "function",
    function: { name, arguments: JSON.stringify(args) } }] } : { content: "done" };
  const chunk = { id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture" };
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: name ? "tool_calls" : "stop" }]) {
    response.write("data: " + JSON.stringify({ ...chunk, choices: [{ index: 0, ...choice }] }) + "\n\n");
  }
  response.end("data: [DONE]\n\n");
}

test("plugin agent: cache routing survives host restart without sharing history", { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-plugin-run-"));
  const dataDir = join(root, "data");
  const path = join(root, "fixture");
  const host = new Host(resolveHostBinary(), dataDir, { env: { PI_DESKTOP_AGENTS_DIR: join(root, "agents") } });
  const requests = [];
  let throttled;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    // Throttle only the request following a successful scratch write.
    if (requests.length === 3 && !throttled) {
      throttled = body;
      res.writeHead(429, { "Retry-After": "0" });
      res.end();
      return;
    }
    requests.push(body);
    const steps = [5, 0, 1, 6, 7, 2, 3];
    reply(res, steps[(requests.length - 1) % steps.length]);
  });
  const saved = [];
  const runtime = new PluginRuntime({
    hostEntry: fileURLToPath(new URL("../apps/desktop/electron/main/plugin-host-process.mjs", import.meta.url)),
    spawnProcess: forkPluginProcess, pluginActiveInProject: (_, project) => project === null,
    runAgent: createPluginRunService({ dataDir, getHost: () => host,
      resolveSessionModel: async () => ({ binding: {
        id: "local", name: "Fixture", modelId: "fixture", vendorKey: "custom", apiKey: "fixture-key",
        baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", supportsReasoning: false, supportedThinkingLevels: ["off"],
      } }),
    }, (_, id) => saved.push(id)),
  });
  t.after(async () => {
    await runtime.disposeAll();
    server.close(); server.closeAllConnections();
    await host.stop();
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  await mkdir(path);
  const permissions = ["agent.run", "agent.run.tools", "agent.tool.register", "session.import"];
  await writeFile(join(path, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: "demo.runs", name: "Test runs",
    contributes: { agentTools: [{ name: "lookup", description: "Local lookup", risk: "low" }] },
    version: "1.0.0", main: "main.js", permissions }));
  await writeFile(join(path, "main.js"),     `module.exports = { async onLoad() {
      await pi.agent.registerTool({ name: "lookup", description: "Local lookup", risk: "low",
        schema: { type: "object", properties: {} }, execute: async (_, ctx) => {
          if (!ctx.runId || ctx.agentId !== "worker") throw Error("Missing run identity");
          try { await pi.agent.run({}); } catch (error) { return error.code; }
          return "unexpected";
        } });
      for (const id of ["first", "second"]) await pi.commands.register({ id, title: id, run: async () => {
        const events = [];
        const result = await pi.agent.run({ agentId: "worker", modelKey: "local/fixture", system: "Stable instructions",
          onEvent: event => events.push(event),
          messages: [{ role: "user", content: id }], tools: ["plugin_demo_runs_lookup", "Write", "Read", "Edit", "Grep"],
          keepTemporaryChat: id === "second" });
        if (!events.some(event => event.runId === result.runId && event.type === "text" && event.text === "done")) {
          throw Error("Missing streamed text for " + result.stopReason);
        }
        await pi.ui.showToast(JSON.stringify(result));
      }});
    } };`);
  await host.start();
  await host.call("plugins.installFromPath", { path, enable: true });
  await runtime.loadFromPath(path, permissions);
  const list = async () => (await host.call("session.list")).sessions;
  const before = await list();
  const projects = await host.call("projects.list");
  const run = async id => {
    await runtime.getCommands().find(command => command.id === id).run();
    const result = JSON.parse(runtime.drainToasts()[0]);
    assert.equal(result.stopReason, "completed", JSON.stringify(result));
    assert.equal(result.text, "done");
    assert.equal(result.turns, 7);
    assert.equal(result.toolCalls, 6);
    assert.equal(result.retryCount ?? 0, id === "first" ? 1 : 0);
    assert.equal(result.recoveredToolErrors, 3);
    assert.deepEqual(await readdir(join(dataDir, "plugin-agent-runs")), []);
    return result;
  };
  const a = await run("first");
  assert.equal(a.sessionId, undefined);
  assert.deepEqual(await list(), before);
  await host.restart();
  const b = await run("second");
  assert.notEqual(a.runId, b.runId);
  assert.ok(b.sessionId);
  assert.deepEqual(saved, [b.sessionId]);
  assert.equal(requests.length, 14);
  assert.deepEqual(throttled.messages, requests[3].messages);
  assert.ok(requests[0].prompt_cache_key);
  for (const body of requests) {
    assert.equal(body.prompt_cache_key, requests[0].prompt_cache_key);
    assert.deepEqual(body.tools, requests[0].tools);
  }
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /FILE_NOT_FOUND/);
  assert.match(JSON.stringify(requests[2].messages.at(-1)), /PERMISSION_DENIED/);
  assert.match(JSON.stringify(requests[4].messages.at(-1)), /EDIT_NO_MATCH/);
  assert.match(JSON.stringify(requests[5].messages.at(-1)), /INVALID_PATTERN/);
  assert.match(JSON.stringify(requests[6].messages.at(-1)), /scratch-only/);
  assert.doesNotMatch(JSON.stringify(requests[7].messages), /first|scratch-only/);
  await host.restart();
  assert.equal((await list()).length, before.length + 1);
  assert.deepEqual(await host.call("projects.list"), projects);
  const chat = await host.call("session.get", { id: b.sessionId });
  assert.match(JSON.stringify(chat), /second/);
  assert.doesNotMatch(JSON.stringify(chat), /first|scratch-only|fixture-key|Stable instructions/);
});

test("two plugin agents delegate, continue privately and publish to a selected project", { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-agent-team-"));
  const dataDir = join(root, "data");
  const path = join(root, "fixture");
  const project = join(root, "project");
  const host = new Host(resolveHostBinary(), dataDir, { env: { PI_DESKTOP_AGENTS_DIR: join(root, "agents") } });
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    const tool = body.tools?.[0]?.function.name;
    reply(res, body.messages.at(-1).role === "tool" ? 3 : tool === "Delegate" ? 4 : tool === "Read" ? 2 : 3);
  });
  const saved = [];
  const runtime = new PluginRuntime({
    hostEntry: fileURLToPath(new URL("../apps/desktop/electron/main/plugin-host-process.mjs", import.meta.url)),
    spawnProcess: forkPluginProcess, pluginActiveInProject: (_, dir) => dir === null || dir.endsWith("project"),
    runAgent: createPluginRunService({ dataDir, getHost: () => host,
      resolveSessionModel: async () => ({ binding: {
        id: "local", name: "Fixture", modelId: "fixture", vendorKey: "custom", apiKey: "fixture-key",
        baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", supportsReasoning: false, supportedThinkingLevels: ["off"],
      } }),
    }, (_, id) => saved.push(id)),
  });
  t.after(async () => {
    await runtime.disposeAll();
    server.close(); server.closeAllConnections();
    await host.stop();
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  await mkdir(path);
  await mkdir(project);
  await writeFile(join(project, "note.txt"), "only in this project");
  await writeFile(join(project, "AGENTS.md"), "explicit project instruction");
  await host.start();
  await host.call("projects.create", { path: project });
  await host.call("skills.create", { skill: { name: "Review", level: "project", projectPath: project, body: "project skill body" } });
  await host.call("project.memory.set", { path: project, content: "explicit memory entry" });
  const projectId = String((await host.call("projects.list")).projects[0].id);
  const permissions = ["agent.run", "agent.run.project", "agent.run.session", "agent.run.delegate", "session.import"];
  await writeFile(join(path, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: "demo.team", name: "Team",
    version: "1.0.0", main: "main.js", permissions }));
  await writeFile(join(path, "main.js"), `module.exports = { async onLoad() {
    const projectId = ${JSON.stringify(projectId)};
    const ask = (agentId, content, options) => pi.agent.run({ agentId, modelKey: "local/fixture", system: agentId,
      messages: [{ role: "user", content }], ...options });
    let sessionId;
    await pi.commands.register({ id: "team", title: "Team", run: async () => {
      let dispatch;
      const settled = Promise.withResolvers();
      const task = await ask("manager", "delegate", { background: true, tools: ["Delegate"], scope: { targets: ["research"] },
        onEvent(event) {
          if (event.type === "delegate") dispatch = event;
          if (event.state === "finished") settled.resolve();
        } });
      await settled.promise;
      const status = await pi.agent.run({ action: "status", runId: task.runId });
      if (!dispatch || status.result?.stopReason !== "completed") throw Error("Delegation failed");
      const result = await ask(dispatch.target, dispatch.text, { session: { persist: true, projectId },
        context: { projectInstructions: true, skills: ["review"], memory: true }, tools: ["Read"] });
      sessionId = result.sessionId;
      await pi.ui.showToast(JSON.stringify(result));
    }});
    for (const action of ["continue", "foreign", "publish"]) await pi.commands.register({ id: action, title: action, run: async () => {
      const session = action === "publish" ? { persist: true, visible: true, title: "Report", projectId } : { id: sessionId };
      const result = await ask(action === "foreign" ? "manager" : "research", action, { session });
      await pi.ui.showToast(JSON.stringify(result));
    }});
  } };`);
  await host.call("plugins.installFromPath", { path, enable: true });
  await runtime.loadFromPath(path, permissions);
  const invoke = async id => {
    await runtime.getCommands().find(command => command.id === id).run();
    return JSON.parse(runtime.drainToasts()[0]);
  };
  const first = await invoke("team");
  assert.equal(first.stopReason, "completed", JSON.stringify(first));
  assert.ok(first.sessionId, JSON.stringify(first));
  assert.notEqual(requests[0].prompt_cache_key, requests[2].prompt_cache_key);
  assert.match(JSON.stringify(requests[3].messages), /only in this project/);
  assert.match(JSON.stringify(requests[2].messages), /explicit project instruction/);
  assert.match(JSON.stringify(requests[2].messages), /project skill body/);
  assert.match(JSON.stringify(requests[2].messages), /explicit memory entry/);
  assert.deepEqual((await host.call("session.list")).sessions, []);
  await host.restart();
  assert.equal((await invoke("foreign")).stopReason, "denied");
  assert.equal(requests.length, 4);
  const next = await invoke("continue");
  assert.equal(next.sessionId, first.sessionId, JSON.stringify(next));
  assert.match(JSON.stringify(requests[4].messages), /read project note/);
  assert.doesNotMatch(JSON.stringify(requests[4].messages), /explicit project instruction|project skill body|explicit memory entry/);
  assert.equal(requests[2].prompt_cache_key, requests[4].prompt_cache_key);
  const report = await invoke("publish");
  assert.ok(report.sessionId, JSON.stringify(report));
  assert.deepEqual(saved, [report.sessionId]);
  const chat = (await host.call("session.get", { id: report.sessionId })).session;
  assert.equal(chat.title, "Report");
  assert.ok(chat.projectPath.endsWith("project"));
  assert.doesNotMatch(JSON.stringify(chat.messages), /read project note/);
});
