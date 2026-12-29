import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { withScenario } from "./e2e/fixture.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";

async function scratchReport({ host, workspace }) {
  const { session } = await host.call("session.create", { mode: "agent", projectPath: workspace });
  const { path: scratchDir } = await host.call("session.getScratchPath", { sessionId: session.id });
  const path = join(scratchDir, "report.md");
  const sibling = join(scratchDir, "unlisted.md");
  let readBack = false;
  let failure;
  function next({ model, tools, messages }) {
    const result = (id) => messages.find((message) => message.role === "tool" && message.tool_call_id === id)?.content;
    if (model === "worker") {
      assert.ok(!tools.some((tool) => tool.function.name === "Bash"));
      if (!result("draft")) return ["draft", "Write", { path, content: "draft\n" }];
      const draft = JSON.parse(result("draft"));
      assert.equal(draft.root, "scratch");
      if (!result("edit")) return ["edit", "Edit", { path, tag: draft.tag, ops: "PUT 1.=1:\n+---\n+  report: ready\n+---" }];
      assert.equal(JSON.parse(result("edit")).root, "scratch");
      if (!result("outside")) return ["outside", "Write", { path: sibling, content: "blocked" }];
      assert.match(result("outside"), /WRITE_SCOPE_VIOLATION/);
      return "Report complete.";
    }
    if (!result("delegate")) return ["delegate", "Task", { agent: "writer", task: "Write a report.", scope: { write: [path] } }];
    if (!result("wait")) return ["wait", "TaskWait", {}];
    assert.match(result("wait"), /Report complete/);
    if (!result("read")) return ["read", "Read", { path }];
    assert.match(result("read"), /report: ready/);
    readBack = true;
    return "Read the delegated report.";
  }

  const server = createServer(async (request, response) => {
    try {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      const action = next(body);
      const emit = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({
        id: `fixture-${body.messages.length}`, object: "chat.completion.chunk", created: 1, model: body.model,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`);
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (Array.isArray(action)) {
        const [id, name, args] = action;
        emit({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
        emit({}, "tool_calls");
      } else {
        emit({ role: "assistant", content: action });
        emit({}, "stop");
      }
      response.end("data: [DONE]\n\n");
    } catch (error) {
      failure ??= error;
      response.writeHead(400).end("Unexpected fixture request");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const provider = (modelId) => ({
    id: "fixture", name: "Fixture", modelId, baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: "", authKind: "none", apiStyle: "openai-chat", supportsReasoning: false, supportedThinkingLevels: ["off"],
  });
  let runtime;
  let timer;
  try {
    runtime = new DesktopAgentRuntime({
      sessionId: session.id, mode: "agent", projectPath: session.projectPath, scratchDir,
      host, provider: provider("parent"), thinkingLevel: "off", onEvent() {},
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      subagents: [{ name: "writer", description: "Write reports.", prompt: "Write reports.", source: "user",
        tools: ["Write", "Edit", "Bash"], permission: "ask", model: { providerId: "fixture", modelId: "worker" } }],
      subagentProviders: { "fixture/worker": provider("worker") },
    });
    await Promise.race([
      runtime.prompt("Delegate a report and read it back."),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Scoped scratch delegation timed out")), 30_000);
      }),
    ]);
    if (failure) throw failure;
    assert.ok(readBack);
    assert.equal(await readFile(path, "utf8"), "---\n  report: ready\n---\n");
    assert.deepEqual(await readdir(scratchDir), ["report.md"]);
    assert.deepEqual(await readdir(workspace), []);
    assert.ok(!host.notifications.some((event) => event.method === "permissions.request"));
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    server.close();
    await runtime?.dispose();
  }
}

process.env.PI_DESKTOP_PLUGIN_MARKET_URL = "file:///nope/does-not-exist-catalog.json";
await withScenario("scoped-scratch", scratchReport, resolveHostBinary(), tmpdir(), PROTOCOL_VERSION);
console.log("PASS scoped Task scratch report, Edit whitespace, sibling denial and parent readback");
