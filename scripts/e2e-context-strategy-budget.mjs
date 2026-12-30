/**
 * Issue #3114 — PI-Desktop vs Codex automatic compaction strategy & budget
 * separation verified through the real production sidecar bundle against a
 * localhost Responses gateway.
 *
 *   node scripts/e2e-context-strategy-budget.mjs [--bundle <sidecar.js>]
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { OfflineSidecar, fixtureHost, fixtureRestoreContext, isolatedEnv } from "./e2e/hosted-search-sidecar.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: { bundle: { type: "string" } } });
const bundle = values.bundle ? resolve(values.bundle) : join(root, "packages/agent-runtime/dist-bundle/sidecar.js");
const temporary = await mkdtemp(join(tmpdir(), "pi-context-strategy-budget-"));

class StrategySidecar extends OfflineSidecar {
  subagentOutcomes = [];

  async receive(line) {
    const frame = JSON.parse(line);
    if (frame.method === "agent.diagnostic") {
      assert.equal(frame.params.kind, "compaction_shape");
      return;
    }
    if (frame.method?.startsWith("subagent.")) {
      if (frame.method === "subagent.lifecycle" && frame.params.phase === "settled") {
        this.subagentOutcomes.push(frame.params);
      }
      return;
    }
    await super.receive(line);
  }
}

function responsesEvents(serial, { text, toolCall, usage }) {
  const item = toolCall
    ? {
        id: `item-${serial}`,
        type: "function_call",
        call_id: toolCall.id,
        name: toolCall.name,
        arguments: JSON.stringify(toolCall.args),
        status: "completed",
      }
    : {
        id: `message-${serial}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      };
  return [
    { type: "response.created", response: { id: `response-${serial}` } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: toolCall ? { ...item, arguments: "", status: "in_progress" } : { ...item, content: [], status: "in_progress" },
    },
    toolCall
      ? { type: "response.function_call_arguments.delta", output_index: 0, delta: JSON.stringify(toolCall.args) }
      : { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: { id: `response-${serial}`, status: "completed", output: [item], usage },
    },
  ];
}

async function runScenario(name, config) {
  const dir = join(temporary, name);
  await mkdir(dir, { recursive: true });
  const requests = [];
  const timeline = [];
  const checkpoints = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    const summary = JSON.stringify(body.input).includes("structured context checkpoint summary");
    requests.push({ body, summary });
    timeline.push(summary ? "summary" : "turn");
    const serial = requests.length;
    const turnIndex = requests.filter((r) => !r.summary).length;
    const reply = summary
      ? {
          text: "## Goal\nContinue task cleanly.\n\n## Constraints & Preferences\n- Preserve constraints.\n\n## Progress\n### Done\n- [x] Prior work summarized.\n### In Progress\n- [ ] Active step.\n### Blocked\n(none)\n\n## Key Decisions\n- **Strategy**: Verified.\n\n## Next Steps\n1. Continue.\n\n## Critical Context\n- Ready.",
          usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
        }
      : config.onTurn(turnIndex, body);
    const events = responsesEvents(serial, reply);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const baseHost = fixtureHost();
  const host = (method, params) => {
    if (method === "session.appendCompaction") {
      timeline.push("checkpoint");
      checkpoints.push(params.compaction);
      return { ok: true };
    }
    if (method === "tools.execute" && config.toolResult) {
      timeline.push(`tool:${params.toolName}`);
      return { ok: true, content: config.toolResult(params.toolName, params.args) };
    }
    if (method === "session.restoreContext" && config.restore) {
      return fixtureRestoreContext(config.restore, params);
    }
    return baseHost(method, params);
  };
  let sidecar;
  try {
    const env = await isolatedEnv(dir);
    const child = spawn(process.execPath, [bundle], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
    sidecar = new StrategySidecar(child, dir, host, 25_000);
    assert.equal((await sidecar.call("sidecar.health")).ok, true);
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const params = {
      sessionId: `e2e-3114-${name}`,
      mode: "agent",
      thinkingLevel: "off",
      scratchDir: dir,
      ...(config.contextStrategy ? { contextStrategy: config.contextStrategy } : {}),
      ...(config.subagents ? { subagents: config.subagents } : {}),
      ...(config.subagentProviders ? { subagentProviders: config.subagentProviders(baseUrl) } : {}),
      pluginTools: [],
      pluginSkills: [],
      trustedExtensions: [],
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      provider: {
        id: "fixture",
        name: "Fixture",
        baseUrl,
        modelId: "fixture-model",
        apiKey: "fixture-only",
        apiStyle: "responses",
        supportsReasoning: false,
        supportedThinkingLevels: ["off"],
        modelConfig: {
          source: "generic",
          name: "Fixture model",
          baseUrl,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: config.contextWindow ?? 272_000,
          maxTokens: config.maxTokens ?? 105_000,
        },
      },
    };
    await config.run({ sidecar, params, requests, timeline, checkpoints });
    sidecar.check();
    console.log(JSON.stringify({ scenario: name, passed: true, timeline, checkpoints: checkpoints.length }));
  } finally {
    await sidecar?.stop();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

try {
  // 1. 272K / 105K PI-Desktop: 204,000 (old hardLimit) & 230,000 do NOT compact; 231,500 DOES compact!
  await runScenario("pi-desktop-272k-105k", {
    contextWindow: 272_000,
    maxTokens: 105_000,
    contextStrategy: "pi-desktop",
    onTurn: (index) => {
      if (index === 1) return { text: "Step 1 complete.", usage: { input_tokens: 203_900, output_tokens: 100, total_tokens: 204_000 } };
      if (index === 2) return { text: "Step 2 complete.", usage: { input_tokens: 230_500, output_tokens: 100, total_tokens: 230_600 } };
      if (index === 3) return { text: "Step 3 complete.", usage: { input_tokens: 231_400, output_tokens: 100, total_tokens: 231_500 } };
      return { text: "Step 4 post-compaction.", usage: { input_tokens: 500, output_tokens: 20, total_tokens: 520 } };
    },
    run: async ({ sidecar, params, timeline, checkpoints }) => {
      await sidecar.prompt(params, "Step 1.");
      await sidecar.prompt(params, "Step 2.");
      await sidecar.prompt(params, "Step 3.");
      assert.equal(checkpoints.length, 0, "must not compact below 231,200 (old 183,600 / 204,000 must not fire)");
      await sidecar.prompt(params, "Step 4.");
      assert.equal(checkpoints.length, 1, "must compact once past 231,200");
      assert.deepEqual(timeline, ["turn", "turn", "turn", "summary", "checkpoint", "turn"]);
    },
  });

  // 2. 272K / 105K Codex: 235,000 & 244,000 do NOT compact; 245,000 DOES compact with codex-users-v1!
  let savedCodexCheckpoint;
  await runScenario("codex-272k-105k", {
    contextWindow: 272_000,
    maxTokens: 105_000,
    contextStrategy: "codex",
    onTurn: (index) => {
      if (index === 1) return { text: "Codex step 1.", usage: { input_tokens: 235_000, output_tokens: 100, total_tokens: 235_100 } };
      if (index === 2) return { text: "Codex step 2.", usage: { input_tokens: 244_900, output_tokens: 100, total_tokens: 245_000 } };
      return { text: "Codex step 3 post-compaction.", usage: { input_tokens: 500, output_tokens: 20, total_tokens: 520 } };
    },
    run: async ({ sidecar, params, timeline, checkpoints }) => {
      await sidecar.prompt(params, "Keep Codex user prompt A.");
      await sidecar.prompt(params, "Keep Codex user prompt B.");
      assert.equal(checkpoints.length, 0, "Codex must not compact at 235,100 (< 244,800)");
      await sidecar.prompt(params, "Proceed after Codex compaction.");
      assert.equal(checkpoints.length, 1, "Codex must compact at 245,000 (>= 244,800)");
      assert.equal(checkpoints[0].details?.retainedTailShape, "codex-users-v1");
      assert.ok(JSON.stringify(checkpoints[0].retainedTail).includes("Keep Codex user prompt A."));
      assert.deepEqual(timeline, ["turn", "turn", "summary", "checkpoint", "turn"]);
      savedCodexCheckpoint = checkpoints[0];
    },
  });

  // 3. Cross-strategy session restore: reopen Codex checkpoint under PI-Desktop without data loss.
  const createdAt = "2026-12-01T00:00:00.000Z";
  const restoredMessages = [
    { id: savedCodexCheckpoint.firstKeptMessageId ?? "m-1", role: "user", content: "Keep Codex user prompt A.", status: "complete", createdAt },
    { id: savedCodexCheckpoint.throughMessageId, role: "assistant", content: "Codex step 2.", status: "complete", createdAt },
  ];
  await runScenario("cross-strategy-restore", {
    contextWindow: 272_000,
    maxTokens: 105_000,
    contextStrategy: "pi-desktop",
    restore: { messages: restoredMessages, compaction: savedCodexCheckpoint },
    onTurn: () => ({ text: "Restored under PI-Desktop.", usage: { input_tokens: 400, output_tokens: 20, total_tokens: 420 } }),
    run: async ({ sidecar, params, requests, checkpoints }) => {
      await sidecar.prompt(params, "Continue after switching to PI-Desktop.");
      assert.equal(checkpoints.length, 0);
      const wireInput = JSON.stringify(requests[0].body.input);
      assert.ok(wireInput.includes("Keep Codex user prompt A."), "restored Codex tail must survive under PI-Desktop");
      assert.ok(wireInput.includes("Continue after switching to PI-Desktop."));
    },
  });

  // 4. Single massive tool result directly crossing hardLimit compacts before dispatching next model request.
  await runScenario("tool-burst-hard-limit-protection", {
    contextWindow: 64_000,
    maxTokens: 16_384,
    contextStrategy: "codex",
    onTurn: (index) => {
      if (index === 1) {
        return {
          toolCall: { id: "call-huge-read", name: "Read", args: { path: "giant.log" } },
          usage: { input_tokens: 25_000, output_tokens: 50, total_tokens: 25_050 },
        };
      }
      return { text: "Summarized giant log safely.", usage: { input_tokens: 600, output_tokens: 20, total_tokens: 620 } };
    },
    toolResult: () => "giant log payload line\n".repeat(7_000),
    run: async ({ sidecar, params, timeline, checkpoints, requests }) => {
      await sidecar.prompt(params, "Analyze giant.log.");
      assert.equal(checkpoints.length, 1);
      assert.deepEqual(timeline, ["turn", "tool:Read", "summary", "checkpoint", "turn"]);
      const secondTurn = requests.filter((r) => !r.summary)[1];
      assert.ok(secondTurn, "expected second turn after compaction");
      assert.ok(JSON.stringify(secondTurn.body.input).includes("Analyze giant.log."));
      assert.ok(!JSON.stringify(secondTurn.body.input).includes("giant log payload line\n".repeat(20)));
    },
  });

  // 5. Near the 64K threshold, clamp wire output below the configured 32K cap.
  await runScenario("dynamic-output-cap-64k", {
    contextWindow: 64_000,
    maxTokens: 32_768,
    contextStrategy: "pi-desktop",
    onTurn: () => ({ text: "Clamped output reply.", usage: { input_tokens: 40_000, output_tokens: 20, total_tokens: 40_020 } }),
    run: async ({ sidecar, params, requests, checkpoints }) => {
      await sidecar.prompt(params, "detailed architecture review ".repeat(4_600));
      assert.equal(checkpoints.length, 0);
      const sentMax = Number(requests[0].body.max_output_tokens);
      assert.ok(sentMax > 0 && sentMax < 32_768, `expected dynamic clamp below 32768, got ${sentMax}`);
    },
  });

  // 6. Parent (272K) delegates to a pinned 64K subagent under PI-Desktop; subagent uses its own 64K model independently.
  let subagentParentTurn = 0;
  await runScenario("subagent-independent-budget-64k", {
    contextWindow: 272_000,
    maxTokens: 105_000,
    contextStrategy: "pi-desktop",
    subagents: [{
      name: "worker-64k",
      description: "Focused worker on a 64K model.",
      tools: ["Read"],
      prompt: "Return concise findings.",
      model: { providerId: "sub-64k", modelId: "model-64k" },
      source: "builtin",
    }],
    subagentProviders: (baseUrl) => ({
      "sub-64k/model-64k": {
        id: "sub-64k",
        name: "Sub 64K",
        baseUrl,
        modelId: "model-64k",
        apiKey: "fixture-only",
        apiStyle: "responses",
        supportsReasoning: false,
        supportedThinkingLevels: ["off"],
        modelConfig: {
          source: "generic",
          name: "Sub 64K model",
          baseUrl,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 64_000,
          maxTokens: 16_384,
        },
      },
    }),
    onTurn: (_index, body) => {
      if (body.model === "model-64k") {
        return { text: "Subagent 64K finding: budget isolated.", usage: { input_tokens: 1_200, output_tokens: 30, total_tokens: 1_230 } };
      }
      subagentParentTurn += 1;
      if (subagentParentTurn === 1) {
        return {
          toolCall: { id: "call-sub-64k", name: "Task", args: { agent: "worker-64k", task: "Check 64K budget." } },
          usage: { input_tokens: 10_000, output_tokens: 40, total_tokens: 10_040 },
        };
      }
      return { text: "Parent received 64K subagent result cleanly.", usage: { input_tokens: 10_500, output_tokens: 30, total_tokens: 10_530 } };
    },
    run: async ({ sidecar, params, requests, checkpoints }) => {
      await sidecar.prompt(params, "Delegate a quick check to worker-64k.");
      await sidecar.waitFor(
        () => sidecar.subagentOutcomes.length > 0,
        "subagent model-64k completion",
      );
      assert.equal(checkpoints.length, 0);
      const subRequests = requests.filter((r) => r.body.model === "model-64k");
      const parentRequests = requests.filter((r) => r.body.model === "fixture-model");
      assert.equal(subRequests.length, 1, "subagent should execute on its pinned 64K model");
      assert.ok(parentRequests.length >= 2, "parent should dispatch Task and complete cleanly");
      assert.deepEqual(sidecar.subagentOutcomes.map(({ summary }) => summary.status), ["completed"]);
      const { delivery } = sidecar.subagentOutcomes[0];
      assert.equal(delivery.parentToolCallId.split("|")[0], "call-sub-64k");
      assert.equal(delivery.report, "Subagent 64K finding: budget isolated.");
      assert.ok(Number(subRequests[0].body.max_output_tokens) <= 16_384);
    },
  });
} finally {
  await rm(temporary, { recursive: true, force: true });
}
