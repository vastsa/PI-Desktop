#!/usr/bin/env node
/** Agent builtin prompt override through the production sidecar and a loopback-only model. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("PI_DESKTOP_") || key === "ELECTRON_RUN_AS_NODE") delete process.env[key];
}

import { AgentSidecar } from "../packages/host-runtime/dist/agent-sidecar.js";
import { createSession } from "./e2e/session.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";
import { withScenario } from "./e2e/fixture.mjs";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService } = await import("../apps/desktop/electron/main/runtime/mode-catalog.ts");
const { createModeRunCoordinator } = await import("../apps/desktop/electron/main/runtime/mode-runs.ts");
const { toSidecarModeDefinition } = await import("../apps/desktop/electron/main/runtime/mode-sidecar-definition.ts");

const scratch = process.env.PI_SCRATCH_DIR;
assert.ok(scratch, "PI_SCRATCH_DIR is required for isolated state");
const temp = await mkdtemp(join(scratch, "agent-prompt-override-"));
process.env.HOME = join(temp, "home");
process.env.TMPDIR = temp;
process.env.TMP = temp;
process.env.TEMP = temp;
const requests = [];
const fixtureErrors = [];
const server = createServer(async (request, response) => {
  try {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    assert.equal(request.url, "/v1/chat/completions");
    requests.push(JSON.parse(raw));
    const text = requests.length === 1 ? "The saved Agent prompt reached this local model." : "The shipped Agent prompt is restored.";
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    response.end(`data: ${JSON.stringify({ id: "prompt-override", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "prompt-override", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } })}\n\ndata: [DONE]\n\n`);
  } catch (error) {
    response.writeHead(500).end("Local model fixture rejected the request");
    fixtureErrors.push(error);
  }
});
let sidecar;
let turn = null;
const errors = [];
const answers = [];
let agentEnd;
try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const binary = process.argv[2] ? resolve(process.argv[2]) : resolveHostBinary();
  await withScenario("agent-prompt-override", async (scenario) => {
    try {
      await checkOverride(scenario);
    } finally {
      // The child owns the workspace as its cwd. Release it before fixture cleanup.
      await sidecar?.dispose();
    }
  }, binary, temp);

  async function checkOverride({ host, dataDir, workspace, scenarioRoot }) {
    const session = await createSession(host, workspace, "Agent prompt override");
    const catalog = createModeCatalogService({ dir: join(dataDir, "modes") });
    const original = await catalog.read("agent");
    const added = "Please keep answers concise.";
    const edited = `${original.source}\n${added}\n`;
    assert.equal((await catalog.validate("agent", edited)).ok, true);
    await catalog.write("agent", edited);

    const coordinator = createModeRunCoordinator({
      catalog,
      getHost: () => host,
      startContinuation: async () => assert.fail("simple Agent must not schedule a continuation"),
      abortTurn: async () => {},
      notifyTurn: async () => {},
      logger: { app() {} },
      isQuitting: () => false,
    });
    const selected = await coordinator.definitionForPrompt("agent");
    assert.equal(selected.source, "user");
    assert.equal(selected.permission, "agent");
    assert.ok(selected.prompt.includes(added));
    const shell = (await host.call("commandShells.list")).effective;
    const provider = {
      id: "offline-fixture", name: "Offline fixture", vendorKey: "custom", baseUrl,
      modelId: "fixture", apiKey: "offline-only", apiStyle: "chat_completions",
      supportsReasoning: false, supportedThinkingLevels: ["off"],
      modelConfig: { source: "generic", name: "Fixture", baseUrl, reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 512 },
    };
    const entry = fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url));
    sidecar = new AgentSidecar({
      launch: { command: process.execPath, args: [entry], cwd: workspace,
        env: { HOME: process.env.HOME, TMPDIR: temp, TMP: temp, TEMP: temp, PI_DESKTOP_DATA_DIR: dataDir,
          PI_DESKTOP_AGENTS_DIR: join(scenarioRoot, "agents") } },
      onStderr: (chunk) => { if (process.env.DEBUG_AGENT_PROMPT_E2E) process.stderr.write(chunk); },
    });
    sidecar.setHost({ call: host.call.bind(host), onNotification: () => () => {}, onExit: () => () => {} });
    sidecar.onNotification((method, envelope) => {
      if (method !== "agent.event" || envelope.turnId !== turn?.turnId) return;
      const event = envelope.event;
      if (event.type === "error") errors.push(event.error);
      if (event.type === "message_end" && event.message.role === "assistant") answers.push(event.message.content);
      if (event.type === "agent_end") agentEnd?.resolve();
    });
    await sidecar.call("sidecar.configure", { networkProxy: { mode: "direct" } });

    const send = async (definition) => {
      const opened = await host.call("session.beginTurn", { sessionId: session.id });
      turn = { turnId: opened.turnId };
      const ended = Promise.withResolvers();
      agentEnd = ended;
      const timeout = setTimeout(() => ended.reject(new Error("Agent prompt override sidecar turn timed out")), 20_000);
      try {
        const sidecarDefinition = definition ? toSidecarModeDefinition(definition) : undefined;
        await sidecar.call("agent.prompt", {
          sessionId: session.id, turnId: turn.turnId, userMessageId: `user-${requests.length + 1}`,
          content: "Reply with a short acknowledgement.", mode: "agent",
          ...(sidecarDefinition ? { modeDefinition: sidecarDefinition } : {}),
          workspaceRoot: workspace, projectPath: workspace, projectInstructions: { entries: [] }, scratchDir: scenarioRoot,
          commandShell: shell, thinkingLevel: "off", trustedExtensions: [], pluginTools: [], pluginSkills: [], subagents: [],
          compactionSettings: { enabled: false, reserveTokens: 0, keepRecentTokens: 0 }, provider,
        });
        await ended.promise;
        await host.call("session.endTurn", { turnId: turn.turnId, status: "completed", createNotification: false });
      } finally {
        clearTimeout(timeout);
        turn = null;
        agentEnd = null;
      }
    };

    await send(selected);
    assert.equal(await coordinator.definitionForPrompt("agent"), selected);
    const firstSystem = requests[0].messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
    assert.ok(firstSystem.includes(added), "edited Agent prompt must reach the local model request");
    assert.match(answers[0], /saved Agent prompt reached this local model/);
    assert.deepEqual(errors, []);
    assert.equal(await catalog.read("agent").then((value) => value.source), edited);

    await catalog.remove("agent");
    assert.equal(await coordinator.definitionForPrompt("agent"), undefined);
    await send(undefined);
    const restoredSystem = requests[1].messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
    assert.ok(!restoredSystem.includes(added), "restoring defaults must remove the override from later requests");
    assert.match(answers[1], /shipped Agent prompt is restored/);
    assert.deepEqual(errors, []);
    assert.deepEqual(fixtureErrors, []);
    assert.equal(requests.length, 2);
    console.log("PASS saved Agent override -> coordinator -> production sidecar -> loopback model; restored default reaches next request");
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
