#!/usr/bin/env node
/** Large synthetic history through production HostProcess and AgentSidecar. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { appendFile, mkdir, mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { resolveHostBinary } from "./e2e/host.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));
const { build } = require("esbuild");
const temp = await mkdtemp(join(tmpdir(), "pi-large-session-"));
const dataDir = join(temp, "data");
const workspace = join(temp, "workspace");
const createdAt = "2026-11-26T00:00:00.000Z";
const largeFixture = process.argv.includes("--large");
const oldRows = largeFixture ? 620 : 80;
const reviewFixtureBytes = 38_410_744;
const tailLimit = 16;
let host;
let sidecar;
let server;
const requests = [];
const hostReads = [];
const results = {};
const now = performance.now();

async function deadline(promise, label, ms = 30_000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms} ms`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
const message = (id, content, role = "user") => ({ id, content, role, createdAt, status: "complete" });
try {
  await mkdir(workspace);
  const bundle = join(temp, "transports.cjs");
  await build({
    stdin: { contents: 'export { HostProcess } from "./packages/host-runtime/src/host-process.ts"; export { AgentSidecar } from "./packages/host-runtime/src/agent-sidecar.ts";', resolveDir: root, loader: "ts" },
    outfile: bundle, bundle: true, platform: "node", format: "cjs",
  });
  const { HostProcess, AgentSidecar } = require(bundle);
  const startHost = async () => {
    host = new HostProcess({ binaryPath: resolveHostBinary(), dataDir, onStderr: () => {} });
    await deadline(host.handshake(), "host handshake");
  };
  await startHost();
  const { session: large } = await host.call("session.create", { title: "Synthetic large history", mode: "agent", projectPath: workspace });
  const { session: other } = await host.call("session.create", { title: "Independent session", mode: "agent", projectPath: workspace });
  const { session: legacy } = await host.call("session.create", { title: "No checkpoint history", mode: "agent", projectPath: workspace });
  await host.dispose();

  // Append valid canonical records while the test's Host is stopped. This avoids
  // hundreds of RPC copies and syncs just to construct an isolated fixture.
  await mkdir(join(dataDir, "sessions"), { recursive: true });
  const path = join(dataDir, "sessions", `${large.id}.jsonl`);
  const file = await open(path, "a");
  try {
    const oldRow = (index, text) => ({ type: "message", id: `old-${index}`, role: "assistant", blocks: [{ type: "text", text }], createdAt });
    const suffix = [
      { type: "compaction", id: "checkpoint", summary: "CHECKPOINT_MARKER earlier work completed", throughMessageId: `old-${oldRows - 1}`, retainedTail: [], tokensBefore: 100000, createdAt },
      { type: "message", id: "recent-user", role: "user", blocks: [{ type: "text", text: "RECENT_MARKER 中文🙂" }], createdAt },
      { type: "message", id: "recent-assistant", role: "assistant", blocks: [{ type: "text", text: "Recent answer" }], createdAt },
    ].map(record => `${JSON.stringify(record)}\n`).join("");
    const overhead = (await file.stat()).size + Buffer.byteLength(suffix)
      + Array.from({ length: oldRows }, (_, i) => Buffer.byteLength(`${JSON.stringify(oldRow(i, ""))}\n`)).reduce((a, b) => a + b);
    const bodyBytes = largeFixture ? 1024 * 1024 : Math.floor((reviewFixtureBytes - overhead) / oldRows);
    const remainder = largeFixture ? 0 : (reviewFixtureBytes - overhead) % oldRows;
    const body = "x".repeat(bodyBytes);
    for (let index = 0; index < oldRows; index++) {
      await file.write(`${JSON.stringify(oldRow(index, index < remainder ? `${body}x` : body))}\n`);
    }
    await file.write(suffix);
  } finally { await file.close(); }
  results.transcriptBytes = (await stat(path)).size;
  if (largeFixture) assert.ok(results.transcriptBytes > oldRows * 1024 * 1024);
  else assert.equal(results.transcriptBytes, reviewFixtureBytes);
  // Remember the expected rows so the Host restore replies can be checked
  // independently of provider context projection and token budgeting.
  const legacyPath = join(dataDir, "sessions", `${legacy.id}.jsonl`);
  const legacyRows = new Map();
  const appendLegacyRow = async (id, role, text) => {
    legacyRows.set(id, { role, text });
    await appendFile(legacyPath, `${JSON.stringify({ type: "message", id, role, blocks: [{ type: "text", text }], createdAt })}\n`);
  };
  const legacyBody = "x".repeat(1024 * 1024);
  for (let index = 0; index < 12; index++) {
    await appendLegacyRow(`legacy-old-${index}`, index % 2 ? "assistant" : "user", `LEGACY_OLD_${index} ${legacyBody}`);
  }
  for (let index = 0; index < 230; index++) {
    await appendLegacyRow(`legacy-${index}`, index % 2 ? "assistant" : "user", `LEGACY_${index} 中文🙂`);
  }
  assert.ok((await stat(legacyPath)).size > 8 * 1024 * 1024);
  await startHost();
  const started = performance.now();
  const [{ session: tail }, set] = await deadline(Promise.all([
    host.call("session.get", { id: large.id, messageLimit: tailLimit, contentLimit: 65_536 }),
    host.call("workspace.set", { path: workspace }),
  ]), "open large history and switch independent workspace");
  assert.deepEqual(tail.messages.slice(-2).map(row => row.id), ["recent-user", "recent-assistant"]);
  assert.equal(tail.hasMoreBefore, true);
  const { session: previous } = await host.call("session.get", { id: large.id, messageBefore: tail.messageStart, messageLimit: 2, contentLimit: 128 });
  assert.deepEqual(previous.messages.map(row => row.id), [`old-${tail.messageStart - 2}`, `old-${tail.messageStart - 1}`]);
  assert.equal(previous.messageEnd, tail.messageStart);
  results.openAndPageMs = Math.round(performance.now() - started);
  assert.ok(set);

  // The default fixture fits in a native string. The large fixture crosses
  // that ceiling and is read completely in bounded requests below.
  if (!largeFixture) {
    const [{ session: complete }] = await deadline(Promise.all([
      host.call("session.get", { id: large.id }),
      host.call("session.appendMessage", { sessionId: other.id, message: message("other-1", "Other session still works") }),
    ]), "full history and independent append", 60_000);
    assert.equal(complete.messages.length, oldRows + 2);
    assert.ok(complete.messages[0].content.length > 470_000);
    assert.equal(complete.messages.at(-1).id, "recent-assistant");
  } else {
    const ids = [];
    let before;
    do {
      const { session: page } = await host.call("session.get", { id: large.id, messageLimit: tailLimit, messageBefore: before });
      if (before !== undefined) assert.equal(page.messageEnd, before);
      for (const row of page.messages.slice().reverse()) {
        if (row.id.startsWith("old-")) assert.equal(row.content.length, 1024 * 1024);
        ids.push(row.id);
      }
      before = page.hasMoreBefore ? page.messageStart : undefined;
    } while (before !== undefined);
    assert.deepEqual(ids, ["recent-assistant", "recent-user", ...Array.from({ length: oldRows }, (_, i) => `old-${oldRows - 1 - i}`)]);
    await host.call("session.appendMessage", { sessionId: other.id, message: message("other-1", "Other session still works") });
  }
  const { session: independent } = await deadline(host.call("session.get", { id: other.id, messageLimit: 1 }), "subsequent same-connection read");
  assert.equal(independent.messages[0].id, "other-1");
  assert.equal(host.isAvailable(), true);
  results.isolation = "pass";
  const restored = await host.call("session.restoreContext", { id: large.id, excludeMessageIds: [] });
  assert.equal(restored.session.nextCursor, null);
  assert.ok(restored.session.readBytes < 2 * 1024 * 1024);
  assert.ok(restored.session.messages.length < 8);
  results.contextReadBytes = restored.session.readBytes;
  results.contextRows = restored.session.messages.length;

  // Simulate an interrupted append while the Host is stopped. The next prompt
  // terminates each partial record before cold restore reads the transcript.
  await host.dispose();
  await appendFile(path, '{"type":"compaction","id":"interrupted","summary":"partial');
  await appendFile(legacyPath, '{"type":"message","id":"interrupted","role":"assistant"');
  await startHost();

  server = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      requests.push(payload);
      const base = { id: "fixture", object: "chat.completion.chunk", created: 1, model: payload.model };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Fixture answer 中文🙂" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    } catch { res.writeHead(500); res.end("Fixture failed"); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const launchEntry = join(root, "packages/agent-runtime/dist/sidecar.js");
  const env = { ...process.env, OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", GOOGLE_API_KEY: "", OPENROUTER_API_KEY: "" };
  {
    for (const session of [large, legacy]) {
      const restoredIds = [];
      const requestStart = requests.length;
      sidecar = new AgentSidecar({ launch: { command: process.execPath, args: [launchEntry], env, cwd: root }, onStderr: () => {} });
      sidecar.setHost({
        async call(method, params) {
          const result = await host.call(method, params);
          if (method === "session.restoreContext") {
            hostReads.push(params);
            if (session.id === legacy.id) {
              assert.equal(result.session.compaction, null, "legacy restore has no checkpoint");
              for (const row of result.session.messages) {
                const expected = legacyRows.get(row.id);
                assert.ok(expected, `unexpected restored row ${row.id}`);
                assert.equal(row.role, expected.role);
                assert.ok(row.content === expected.text, `restored body differs for ${row.id}`);
                restoredIds.push(row.id);
              }
            }
          }
          return result;
        },
        onNotification: callback => host.onNotification(callback),
        onExit: callback => host.onExit(callback),
      });
      const prompt = `NEW_PROMPT_${session.id}`;
      const promptId = `prompt-${session.id}`;
      await host.call("session.appendMessage", { sessionId: session.id, message: message(promptId, prompt) });
      const sessionKind = session.id === large.id ? "checkpointed" : "legacy";
      const label = `${sessionKind} session ${session.id}`;
      let finish;
      let fail;
      const finished = new Promise(resolve => { finish = resolve; });
      const failure = new Promise((_, reject) => { fail = reject; });
      const events = [];
      sidecar.onNotification((method, envelope) => {
        if (method !== "agent.event" || envelope.sessionId !== session.id) return;
        const event = envelope.event;
        events.push(event);
        const activity = event.type === "status" ? event.status.activity : undefined;
        if (event.type === "error" || activity?.phase === "retrying") {
          const error = event.type === "error" ? event.error : activity.error;
          const kind = event.type === "error" ? "terminal error" : "retrying";
          fail(new Error(`${label} ${kind} after ${requests.length - requestStart} provider request(s): ${error?.code ?? "unknown"} ${error?.message ?? ""}`));
        } else if (event.type === "agent_end") {
          finish();
        }
      });
      const accepted = await deadline(Promise.race([failure, sidecar.call("agent.prompt", {
        sessionId: session.id, content: prompt, userMessageId: promptId,
        projectPath: workspace, thinkingLevel: "off",
        provider: {
          id: "fixture", name: "Fixture", modelId: "fixture-model", apiKey: "", authKind: "none",
          baseUrl, apiStyle: "openai-chat", supportsReasoning: false, supportedThinkingLevels: ["off"],
          // The loopback model accepts the full synthetic active context.
          // Its window keeps native compaction out of this restore assertion.
          modelConfig: { source: "generic", name: "Fixture", baseUrl, reasoning: false,
            input: ["text"], contextWindow: 16_000_000, maxTokens: 4_096,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        },
        commandShell: { id: process.platform === "win32" ? "windows-pwsh" : "bash", label: "Fixture shell", dialect: process.platform === "win32" ? "powershell" : "posix", available: true, isDefault: true },
      })]), `${label} cold restore prompt`, 60_000);
      assert.equal(accepted.accepted, true);
      await deadline(Promise.race([failure, finished]), `${label} fixture answer`, 60_000);
      assert.equal(requests.length - requestStart, 1, "resume should issue only the expected model request");
      assert.ok(!events.some(event => event.type === "compaction_end"), "the fixture should fit without native compaction");
      const sent = JSON.stringify(requests.at(-1)?.messages);
      assert.ok(sent.includes(prompt));
      assert.equal(sent.split(prompt).length - 1, 1, "new prompt sent once");
      if (session.id === large.id) {
        assert.ok(sent.includes("CHECKPOINT_MARKER"), "active summary must survive paginated restore");
        assert.ok(sent.includes("RECENT_MARKER"), "recent complete turn must survive restore");
        assert.ok(Buffer.byteLength(sent) < 2 * 1024 * 1024, "old compacted bodies must not be sent to the provider");
      } else {
        assert.deepEqual(restoredIds, [...legacyRows.keys()], "Host restored every legacy row in order across pages");
        results.legacyContextRows = restoredIds.length;
        assert.ok(sent.includes("LEGACY_OLD_0"), "earliest user marker must survive cold restore");
        assert.ok(sent.includes("LEGACY_OLD_1"));
        assert.ok(sent.includes("LEGACY_0"));
        assert.ok(sent.includes("LEGACY_229"));
      }
      assert.ok(events.some(event => event.type === "message_end" && event.message?.role === "assistant"));
      await sidecar.dispose(); sidecar = undefined;
    }
  }
  assert.ok(hostReads.length > 1);
  assert.ok(hostReads.every(read => Array.isArray(read.excludeMessageIds)), "all restore reads must use bounded active context");
  results.coldResume = "pass";
  results.noCheckpoint = "pass";
  results.restoreReads = hostReads.length;
  results.elapsedMs = Math.round(performance.now() - now);
  console.log("LARGE_SESSION " + JSON.stringify(results));
} finally {
  await sidecar?.dispose();
  await host?.dispose();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await rm(temp, { recursive: true, force: true });
}
