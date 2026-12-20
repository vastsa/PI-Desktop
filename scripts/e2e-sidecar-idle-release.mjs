#!/usr/bin/env node
/** Production sidecar transport + isolated Host + local SSE provider (#2798).
 * An idle session's runtime is released, a running one is kept, and the
 * released session's next turn rebuilds from its transcript and sends the
 * provider the same request prefix a kept runtime would, so its prompt cache
 * still applies. Message persistence is harness-owned and follows Electron
 * main's rules for assistant and tool rows; the UI is not exercised.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentSidecar } from "../packages/host-runtime/dist/agent-sidecar.js";
import { DEEPSEEK_MODELS } from "../packages/agent-runtime/node_modules/@earendil-works/pi-ai/dist/providers/deepseek.models.js";
import { modelConfigFromPi } from "../packages/agent-runtime/dist/model-capabilities.js";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { withScenario } from "./e2e/fixture.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";
import { createSession } from "./e2e/session.mjs";

const root = await mkdtemp(join(tmpdir(), "pi-idle-release-e2e-"));
const requests = [];
const replies = [];
let holdReply;
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  requests.push(JSON.parse(body));
  const reply = replies.shift() ?? { text: "Done." };
  if (reply.hold) await reply.hold;
  const deltas = [{ role: "assistant", reasoning_content: reply.reasoning ?? "Thinking it over." },
    reply.tool
      ? { tool_calls: [{ index: 0, id: reply.tool.id, type: "function",
        function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) } }] }
      : { content: reply.text }];
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const delta of deltas) {
    res.write(`data: ${JSON.stringify({ id: "fixture", model: "fixture", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ id: "fixture", model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: reply.tool ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
  res.end("data: [DONE]\n\n");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
const model = Object.values(DEEPSEEK_MODELS).find((model) => model.id === "deepseek-flash");
const provider = { id: "fixture", name: "Flash fixture", modelId: model.id, baseUrl: model.baseUrl,
  modelConfig: modelConfigFromPi(model), apiKey: "fixture", authKind: "api_key",
  supportsReasoning: true, supportedThinkingLevels: ["high"] };
const fetchHook = join(root, "fixture-fetch.mjs");
await writeFile(fetchHook, `const fetch = globalThis.fetch; globalThis.fetch = (url, init) => {
  if (String(url) !== "https://api.deepseek.com/chat/completions") throw new Error("Unexpected fixture endpoint");
  return fetch(${JSON.stringify(baseUrl)}, init);
};`);

try {
  await withScenario("E2E-sidecar-idle-release", async ({ host, workspace }) => {
    await writeFile(join(workspace, "notes.txt"), "Release idle runtimes after thirty minutes.\n");
    let writes = Promise.resolve();
    let writeError;
    let stderr = "";
    const turns = new Map();
    const toolRows = new Map();
    const persist = (sessionId, message, turnId) => {
      writes = writes.then(() => host.call("session.appendMessage", { sessionId, turnId, message }))
        .catch((error) => { writeError ??= error; });
    };
    const sidecar = new AgentSidecar({
      launch: { command: process.execPath,
        args: [fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url))],
        cwd: workspace,
        env: { ...process.env, NODE_OPTIONS: `--import=${fetchHook}`, PI_DESKTOP_PLAN_UI_PROBE: "1" },
      },
      onStderr: (chunk) => { stderr += chunk; },
    });
    sidecar.setHost({ call: host.call.bind(host), onNotification: () => () => {}, onExit: () => () => {} });
    sidecar.onNotification((method, envelope) => {
      if (method !== "agent.event") return;
      const { event, turnId, sessionId } = envelope;
      const turn = turns.get(turnId);
      if (event.type === "error") turn?.errors.push(event.error);
      // Electron main keeps assistant rows that carry text, thinking, a tool call or provider replay data.
      if (event.type === "message_end" && event.message.role === "assistant") {
        const message = event.message;
        const empty = !(message.content || "").trim() && !(message.thinking || "").trim();
        if (!empty || message.toolName || message.toolCallId || message.error || message.providerReplay) {
          persist(sessionId, message, turnId);
        }
      }
      if (event.type === "tool_start") toolRows.set(event.toolCallId, {
        id: event.toolCallId, role: "tool", toolCallId: event.toolCallId, toolName: event.toolName,
        toolArgs: event.args, createdAt: new Date(envelope.ts).toISOString(),
      });
      if (event.type === "tool_end") {
        turn?.toolResults.push(event);
        persist(sessionId, { ...toolRows.get(event.toolCallId),
          content: typeof event.result === "string" ? event.result : JSON.stringify(event.result),
          toolResult: event.result, toolStatus: event.isError ? "error" : "success", isError: event.isError,
          status: "complete", toolCompletedAt: new Date(envelope.ts).toISOString() }, turnId);
      }
      if (event.type === "agent_end") turn?.resolve();
    });
    let trustedExtensions = [];
    sidecar.setPluginModelContextReader(async ({ instructionOwners, turnId }) => ({
      contributions: [], hasProviders: false,
      valid: turns.has(turnId) && instructionOwners.every(owner => trustedExtensions.some(extension =>
        extension.pluginId === owner.pluginId && extension.pluginRuntimeId === owner.runtimeId)),
    }));
    const params = (sessionId) => ({ sessionId, mode: "agent", provider, thinkingLevel: "high", projectPath: workspace, trustedExtensions, pluginModelContextEnabled: true,
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true } });
    const start = async (sessionId, id, content) => {
      const { turnId } = await host.call("session.beginTurn", { sessionId });
      await host.call("session.appendMessage", { sessionId, turnId,
        message: { id, role: "user", content, createdAt: new Date().toISOString() } });
      const turn = { errors: [], toolResults: [], from: requests.length };
      let timer;
      turn.ended = new Promise((resolve, reject) => {
        turn.resolve = resolve;
        timer = setTimeout(() => reject(new Error(`Turn timed out: ${JSON.stringify(turn.errors)}\n${stderr}`)), 20_000);
      }).finally(() => clearTimeout(timer));
      turns.set(turnId, turn);
      await sidecar.call("agent.prompt", { ...params(sessionId), turnId, userMessageId: id, content });
      turn.finish = async () => {
        await turn.ended;
        await writes;
        if (writeError) throw writeError;
        assert.deepEqual(turn.errors, [], JSON.stringify(turn.errors));
        assert.equal(turn.toolResults.filter((event) => event.isError).length, 0, JSON.stringify(turn.toolResults));
        await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
        turns.delete(turnId);
        return requests.slice(turn.from);
      };
      return turn;
    };
    const prompt = async (sessionId, id, content) => (await start(sessionId, id, content)).finish();
    const runtimeCount = async () => (await sidecar.call("sidecar.health", {})).runtimes;
    const releaseIdle = async () => (await sidecar.call("agent.testReleaseIdleRuntimes", {})).released;
    const readTurn = (callId) => [
      { tool: { id: callId, name: "Read", args: { path: "notes.txt" } }, reasoning: "Read the notes first." },
      { text: "The notes say to release idle runtimes.", reasoning: "Summarize them." },
    ];
    // Every request of a session extends the one before it byte for byte, and
    // declares the same tools: what a provider prompt cache needs to hit.
    const assertCachePrefix = (label, earlier, later) => {
      assert.deepEqual(later.tools, earlier.tools, `${label}: tool declarations changed`);
      assert.deepEqual(later.messages.slice(0, earlier.messages.length), earlier.messages,
        `${label}: the request no longer extends the previous one`);
    };

    try {
      const kept = (await createSession(host, workspace, "Kept runtime")).id;
      replies.push(...readTurn("call-kept"));
      const keptFirst = await prompt(kept, "kept-1", "What do the notes say?");
      replies.push({ text: "Thirty minutes." });
      const keptSecond = await prompt(kept, "kept-2", "How long?");
      assertCachePrefix("kept runtime", keptFirst.at(-1), keptSecond[0]);
      assert.equal(await runtimeCount(), 1);

      const released = (await createSession(host, workspace, "Released runtime")).id;
      replies.push(...readTurn("call-released"));
      const releasedFirst = await prompt(released, "released-1", "What do the notes say?");
      let unblock;
      replies.push({ text: "Still working.", hold: new Promise((resolve) => { unblock = resolve; }) });
      const busy = await start(kept, "kept-3", "Anything else?");
      assert.deepEqual((await releaseIdle()).sort(), [released],
        "the idle session is released and the one with a running turn is kept");
      assert.match(stderr, new RegExp(`\\[runtime\\] released idle ${released} after \\d+s`));
      assert.equal(await runtimeCount(), 1);
      unblock();
      await busy.finish();
      console.log("PASS: an idle runtime is released while a running one is kept");

      replies.push({ text: "Thirty minutes." });
      const releasedSecond = await prompt(released, "released-2", "How long?");
      assert.equal(await runtimeCount(), 2, "the released session rebuilt its runtime");
      assertCachePrefix("released runtime", releasedFirst.at(-1), releasedSecond[0]);
      assert.equal(releasedSecond[0].messages.length, keptSecond[0].messages.length,
        "the rebuilt runtime sends the same history a kept runtime does");
      assert.match(JSON.stringify(releasedSecond[0].messages), /reasoning_content/);
      console.log("PASS: the released session's next turn extends its earlier request, so the prompt cache still applies");

      const entry = join(root, "rules.mjs");
      const rules = join(root, "rules.txt");
      const revision = join(root, "revision.txt");
      await writeFile(revision, "v1");
      await writeFile(entry, `import { readFileSync } from "node:fs";
        export default function(pi) {
          pi.on("session_instructions", () => ({ text: readFileSync(${JSON.stringify(rules)}, "utf8") }),
            { revision: readFileSync(${JSON.stringify(revision)}, "utf8") });
        }`);
      await writeFile(rules, "fixture-original-policy");
      trustedExtensions = [{ id: entry, entry, root, label: "Rules", source: "plugin", pluginId: "fixture.rules", pluginRuntimeId: "first" }];
      const session = (await createSession(host, workspace, "Frozen instructions")).id;
      const [original] = await prompt(session, "rules-1", "Start with rules.");
      assert.match(JSON.stringify(original.messages), /fixture-original-policy/);
      await sidecar.call("agent.disposeSession", { sessionId: session });
      await writeFile(rules, "fixture-edited-policy");
      trustedExtensions[0].pluginRuntimeId = "restarted";
      const [restored] = await prompt(session, "rules-2", "Resume with rules.");
      assertCachePrefix("restored plugin instructions", original, restored);
      assert.equal(restored.messages.length, original.messages.length + 2, "no spurious instruction deltas on restore");
      assert.doesNotMatch(JSON.stringify(restored.messages), /fixture-edited-policy/);
      const other = (await createSession(host, workspace, "New instructions")).id;
      const [fresh] = await prompt(other, "other-1", "Start fresh.");
      assert.match(JSON.stringify(fresh.messages), /fixture-edited-policy/);
      await writeFile(revision, "v2");
      trustedExtensions[0].pluginRuntimeId = "restarted:2";
      const [updated] = await prompt(session, "rules-3", "Apply updated rules.");
      assert.match(JSON.stringify(updated.messages), /fixture-edited-policy/);
      assert.doesNotMatch(JSON.stringify(updated.messages), /fixture-original-policy/);
      const [extension] = trustedExtensions;
      trustedExtensions = [];
      const [disabled] = await prompt(session, "rules-4", "Continue without rules.");
      assert.doesNotMatch(JSON.stringify(disabled.messages), /fixture-(original|edited)-policy/);
      await writeFile(rules, "fixture-reenabled-policy");
      trustedExtensions = [extension];
      const [reenabled] = await prompt(session, "rules-5", "Re-enable rules.");
      assert.match(JSON.stringify(reenabled.messages), /fixture-reenabled-policy/);
      assert.doesNotMatch(JSON.stringify(reenabled.messages), /fixture-(original|edited)-policy/);
      console.log("PASS: plugin guidance survives cold restore byte-for-byte, refreshes in a new session and disappears on disable");
    } finally { await sidecar.dispose(); await writes; }
  }, resolveHostBinary(), root, PROTOCOL_VERSION);
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
