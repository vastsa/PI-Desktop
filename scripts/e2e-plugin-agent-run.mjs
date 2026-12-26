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
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    reply(res, (requests.length - 1) % 4);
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
  const permissions = ["agent.run", "agent.tool.register", "session.import"];
  await writeFile(join(path, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: "demo.runs", name: "Test runs",
    version: "1.0.0", main: "main.js", permissions }));
  await writeFile(join(path, "main.js"),     `module.exports = { async onLoad() {
      await pi.agent.registerTool({ name: "lookup", description: "Local lookup", risk: "low",
        schema: { type: "object", properties: {} }, execute: async () => {
          try { await pi.agent.run({}); } catch (error) { return error.code; }
          return "unexpected";
        } });
      for (const id of ["first", "second"]) await pi.commands.register({ id, title: id, run: async () => {
        const result = await pi.agent.run({ modelKey: "local/fixture", system: "Stable instructions",
          messages: [{ role: "user", content: id }], tools: ["plugin_demo_runs_lookup", "Write", "Read"],
          keepTemporaryChat: id === "second" });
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
    assert.equal(result.toolCalls, 3);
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
  assert.equal(requests.length, 8);
  assert.ok(requests[0].prompt_cache_key);
  for (const body of requests) {
    assert.equal(body.prompt_cache_key, requests[0].prompt_cache_key);
    assert.deepEqual(body.tools, requests[0].tools);
  }
  assert.match(JSON.stringify(requests[1].messages), /PERMISSION_DENIED/);
  assert.match(JSON.stringify(requests[3].messages), /scratch-only/);
  assert.doesNotMatch(JSON.stringify(requests[4].messages), /first|scratch-only/);
  await host.restart();
  assert.equal((await list()).length, before.length + 1);
  assert.deepEqual(await host.call("projects.list"), projects);
  const chat = await host.call("session.get", { id: b.sessionId });
  assert.match(JSON.stringify(chat), /second/);
  assert.doesNotMatch(JSON.stringify(chat), /first|scratch-only|fixture-key|Stable instructions/);
});
