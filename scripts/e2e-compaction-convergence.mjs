/**
 * Issue #3099 — compaction convergence through the production sidecar.
 *
 * A real sidecar bundle talks to a loopback Chat Completions gateway and an
 * in-memory Host fixture that persists checkpoints and restores sessions. No
 * credentials, user profile, or real provider are involved. Each scenario
 * spawns its own isolated sidecar process.
 *
 *   node scripts/e2e-compaction-convergence.mjs [--bundle <sidecar.js>] [--only <scenario>]
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { OfflineSidecar, fixtureRestoreContext, isolatedEnv } from "./e2e/hosted-search-sidecar.mjs";
import { spawn } from "node:child_process";
import { USER_CONSTRAINTS, accretingSummary, generationFiles, testLog, userPrompt } from "./e2e/compaction-session-fixture.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { values } = parseArgs({ options: { bundle: { type: "string" }, only: { type: "string" } } });
const bundle = values.bundle ? resolve(values.bundle) : join(root, "packages/agent-runtime/dist-bundle/sidecar.js");
const temporary = await mkdtemp(join(tmpdir(), "pi-compaction-convergence-"));
// Older than any request the scenarios make, so the restored checkpoint is not "newer" than their usage.
const createdAt = "2026-01-01T00:00:00.000Z";

// The reported session: 265 000 window, 128 000 max output, reasoning on.
// hardLimit 251 750, PI-Desktop automatic threshold 225 250, summary cap 8 192 tokens.
const WINDOW = 265_000;
const MAX_OUTPUT = 128_000;
const THRESHOLD = 225_250;
const SUMMARY_CAP = 8_192;
const HIGH_USAGE = 230_000;
const CHARS_PER_TOKEN = 3.5;
const CORRECTION = "previous attempt at this summary was rejected";
const PAUSED = "Automatic context compaction is paused";

/** Errors these scenarios provoke on purpose are recorded instead of failing the harness. */
class ConvergenceSidecar extends OfflineSidecar {
  constructor(...args) {
    super(...args);
    this.diagnostics = [];
    this.turnErrors = [];
  }

  async receive(line) {
    const frame = JSON.parse(line);
    if (frame.method === "agent.diagnostic") {
      this.diagnostics.push(frame.params);
      return;
    }
    const event = frame.method === "agent.event" ? frame.params.event : undefined;
    const error = event?.type === "error" ? event.error : event?.type === "message_end" ? event.message?.error : undefined;
    if (error?.code === "CONTEXT_COMPACTION_FAILED") {
      this.events.push(frame.params);
      if (event.type === "error") this.turnErrors.push(error);
      else this.messages.set(event.message.id, event.message);
      return;
    }
    await super.receive(line);
  }

  /**
   * A turn that fails before its provider request ends with `error`, not
   * `agent_end` (failCurrentPreflight), so either one settles the turn here.
   */
  async prompt(params, content) {
    const start = this.events.length;
    const turnId = `${params.sessionId}-turn-${Date.now()}-${++this.sequence}`;
    const userMessageId = `${turnId}-user`;
    const message = { id: userMessageId, role: "user", content, status: "complete", createdAt: new Date().toISOString() };
    await this.host("session.appendMessage", { sessionId: params.sessionId, turnId, message });
    this.messages.set(userMessageId, message);
    const result = await this.call("agent.prompt", { ...params, turnId, userMessageId, content });
    assert.equal(result.accepted, true);
    await this.waitFor(() => this.events.slice(start).some((envelope) =>
      envelope.turnId === turnId && (envelope.event.type === "agent_end" || envelope.event.type === "error")), `end ${turnId}`);
    await this.waitFor(async () => {
      const { status } = await this.call("agent.getStatus", { sessionId: params.sessionId });
      return status.isRunning === false;
    }, `idle ${turnId}`);
    this.check();
    return this.events.slice(start);
  }

  compactionEnds() {
    return this.events.map(({ event }) => event).filter((event) => event.type === "compaction_end");
  }

  failures() {
    return this.compactionEnds().filter((event) => !event.ok).map((event) => event.error?.message ?? "");
  }
}

function summaryText(label, approxTokens) {
  const line = `- [x] ${label}: verified the compaction boundary and the retained tail.\n`;
  const lines = Math.max(1, Math.ceil((approxTokens * CHARS_PER_TOKEN) / line.length));
  return [
    `## Goal\n${label}`,
    "## Constraints & Preferences\n- Keep the public API stable.",
    `## Progress\n### Done\n${line.repeat(lines)}### In Progress\n- [ ] Continue\n### Blocked\n(none)`,
    "## Key Decisions\n(none)",
    "## Next Steps\n1. Continue the task.",
    "## Critical Context\n(none)",
  ].join("\n\n");
}

function chunk(reply, serial) {
  if (reply.status) return null;
  const usage = { prompt_tokens: reply.usage ?? 200, completion_tokens: 20, total_tokens: (reply.usage ?? 200) + 20 };
  // `tool` is one Read path; `calls` is a batch of { name, args } in one response.
  const calls = reply.calls ?? (reply.tool ? [{ name: "Read", args: { path: reply.tool } }] : undefined);
  const delta = calls
    ? { role: "assistant", tool_calls: calls.map((call, index) => ({ index, id: `call-${serial}-${index}`, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) } })) }
    : { role: "assistant", content: reply.text };
  return `data: ${JSON.stringify({ id: `r-${serial}`, object: "chat.completion.chunk", model: "fixture",
    choices: [{ index: 0, delta, finish_reason: calls ? "tool_calls" : reply.finish ?? "stop" }], usage })}\n\ndata: [DONE]\n\n`;
}

function isSummary(body) {
  return JSON.stringify(body.messages).includes("context summarization assistant");
}

function promptOf(body) {
  return JSON.stringify(body.messages.at(-1)?.content ?? "");
}

/** The summary request's prompt text, unescaped. */
function rawPromptOf(body) {
  const content = body.messages.at(-1)?.content;
  return typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
}

function outputLimit(body) {
  return Number(body.max_completion_tokens ?? body.max_tokens);
}

function previousSummaryOf(body) {
  const prompt = rawPromptOf(body);
  const start = prompt.indexOf("<previous-summary>");
  return start < 0 ? undefined : prompt.slice(start, prompt.indexOf("</previous-summary>"));
}

async function scenario(name, run, options = {}) {
  if (values.only && values.only !== name) return;
  const dir = join(temporary, name);
  await mkdir(dir, { recursive: true });
  const state = {
    turns: [], summaries: [], checkpoints: [], tools: [],
    history: options.history ?? [], compaction: options.compaction,
    turn: () => ({ text: "Done." }), summary: (index) => ({ text: summaryText(`summary ${index}`, 600) }),
    hold: undefined,
  };
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const part of request) raw += part;
    const body = JSON.parse(raw);
    const summary = isSummary(body);
    (summary ? state.summaries : state.turns).push(body);
    if (summary && state.hold) await state.hold;
    const reply = summary ? state.summary(state.summaries.length, body) : state.turn(state.turns.length, body);
    if (response.destroyed) return;
    if (reply.status) {
      response.writeHead(reply.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: reply.message, type: "invalid_request_error" } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(chunk(reply, state.turns.length + state.summaries.length));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const host = async (method, params) => {
    switch (method) {
      case "session.restoreContext": return fixtureRestoreContext({ messages: state.history, compaction: state.compaction }, params);
      case "session.appendMessage":
        if (!state.history.some((row) => row.id === params.message.id)) state.history.push(params.message);
        return { ok: true };
      case "session.appendCompaction":
        state.checkpoints.push(params.compaction);
        state.compaction = params.compaction;
        return { ok: true };
      case "tools.fileBatchCapabilities": return { version: 1, supported: false };
      case "backgroundJobs.capabilities": return { version: 1, supported: false };
      case "project.instructions.resolve": return { entries: [] };
      case "plans.abort": return { ok: true };
      case "tools.abort": return { ok: true };
      case "tools.execute":
        assert.ok(["Read", "Write"].includes(params.toolName), `unexpected tool ${params.toolName}`);
        state.tools.push(params.args.path);
        if (params.toolName === "Write") return { ok: true, content: `Wrote ${params.args.path}` };
        return { ok: true, content: state.fileContent?.(params.args.path) ?? `Contents of ${params.args.path}` };
      default: throw new Error(`Unsupported fake-host RPC: ${method}`);
    }
  };
  const reasoning = options.reasoning ?? true;
  const params = {
    sessionId: `convergence-${name}`, mode: "agent", thinkingLevel: reasoning ? "high" : "off", scratchDir: dir,
    pluginTools: [], pluginSkills: [], trustedExtensions: [],
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    provider: {
      id: "fixture", name: "Fixture", baseUrl, modelId: "fixture-model", apiKey: "fixture-only",
      apiStyle: "chat_completions", supportsReasoning: reasoning,
      supportedThinkingLevels: reasoning ? ["off", "low", "high"] : ["off"],
      modelConfig: {
        source: "generic", name: "Fixture model", baseUrl, reasoning, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: WINDOW, maxTokens: MAX_OUTPUT,
      },
    },
  };
  let sidecar;
  const start = async () => {
    const env = await isolatedEnv(dir);
    const child = spawn(process.execPath, [bundle], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
    sidecar = new ConvergenceSidecar(child, dir, host, 60_000);
    assert.equal((await sidecar.call("sidecar.health")).ok, true);
    return sidecar;
  };
  try {
    await start();
    const result = await run({ state, params, sidecar: () => sidecar, restart: async () => { await sidecar.stop(); return start(); } });
    sidecar.check();
    console.log(JSON.stringify({ scenario: name, passed: true, ...result }));
  } finally {
    await sidecar?.stop();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

/** Tool rounds reporting usage above the threshold, then a final answer. */
const toolRounds = (rounds) => (index) => index <= rounds
  ? { tool: `src/round-${index}.ts`, usage: HIGH_USAGE }
  : { text: "Done." };

try {
  // 0. Replay of the reported session with deterministic mock data: five
  // generations of a tool-heavy task, 120 KB delegate logs, a new batch of
  // files per generation, Chinese user constraints, and a model that copies
  // the whole previous summary forward. Before #3099 the summaries, the
  // post-compaction baseline, and the summary output allowance all grew.
  await scenario("issue-3099-replay", async ({ state, params, sidecar }) => {
    const GENERATIONS = 5;
    const ROUNDS = 4;
    let generation = 0;
    let round = 0;
    const roundsAtCheckpoint = [];
    state.fileContent = (path) => path.startsWith("logs/") ? testLog(generation, round) : `// ${path}`;
    state.turn = () => {
      round += 1;
      if (round > ROUNDS) return { text: `Generation ${generation} done.` };
      const files = generationFiles(generation);
      const slice = (list) => list.slice((round - 1) * list.length / ROUNDS, round * list.length / ROUNDS);
      return {
        // The context climbs over the rounds (each also carries a 120 KB log);
        // the last one crosses the threshold.
        usage: round < ROUNDS ? 30_000 + round * 25_000 : HIGH_USAGE,
        calls: [
          ...slice(files.edited).map((path) => ({ name: "Write", args: { path, content: `export const generation = ${generation};\n` } })),
          ...slice(files.read).map((path) => ({ name: "Read", args: { path } })),
          { name: "Read", args: { path: `logs/gen-${generation}-round-${round}.txt` } },
        ],
      };
    };
    state.summary = (_index, body) => ({ text: accretingSummary(rawPromptOf(body), generation) });
    for (generation = 1; generation <= GENERATIONS; generation += 1) {
      round = 0;
      await sidecar().prompt(params, userPrompt(generation));
      roundsAtCheckpoint.push(state.turns.length);
      assert.equal(state.checkpoints.length, generation, `generation ${generation} compacted once (turns ${state.turns.length})`);
    }

    const summaryTokens = state.checkpoints.map((checkpoint) => Math.round(checkpoint.summary.length / CHARS_PER_TOKEN));
    const baselines = state.checkpoints.map((checkpoint) => checkpoint.details.contextTokens);
    // The summary never exceeds its cap, so it cannot grow without bound.
    for (const size of summaryTokens) assert.ok(size <= SUMMARY_CAP, `summary ~${size} tokens: ${summaryTokens}`);
    // The baseline after compaction stays flat and far below the threshold.
    for (const baseline of baselines) assert.ok(baseline < THRESHOLD / 2, `baseline ${baseline}`);
    assert.ok(Math.max(...baselines) - Math.min(...baselines) < 12_000, `baselines drift: ${baselines}`);
    // Compaction comes at the same cadence every generation, not sooner and sooner.
    const intervals = roundsAtCheckpoint.slice(1).map((turns, i) => turns - roundsAtCheckpoint[i]);
    assert.ok(intervals.every((interval) => interval === ROUNDS + 1), `intervals ${intervals}`);
    // Every summary request asks for a bounded output, never the legacy 53 000.
    for (const body of state.summaries) {
      assert.ok(outputLimit(body) <= SUMMARY_CAP + 4_096, `output ceiling ${outputLimit(body)}`);
      assert.equal(body.reasoning_effort, "low");
    }
    // The accreting model needed exactly one correction, when its copy crossed the cap.
    const corrections = state.summaries.filter((body) => promptOf(body).includes(CORRECTION)).length;
    assert.ok(corrections >= 1 && state.summaries.length === GENERATIONS + corrections);
    // Each later request sees the previous body only — no appendix — and the
    // user's constraints survive every rewrite.
    for (const body of state.summaries.filter((b) => !promptOf(b).includes(CORRECTION)).slice(1)) {
      const previous = /<previous-summary>\n([\s\S]*?)\n<\/previous-summary>/.exec(rawPromptOf(body))?.[1] ?? "";
      assert.ok(!previous.includes("<modified-files>") && !previous.includes("<read-files>"));
      for (const constraint of USER_CONSTRAINTS) assert.ok(previous.includes(constraint), `lost constraint ${constraint}`);
    }
    // Structured details keep every path; the appendix in the text stays within its cap.
    const last = state.checkpoints.at(-1);
    assert.equal(last.details.modifiedFiles.length, 24 * GENERATIONS);
    assert.ok(last.details.readFiles.length >= 16 * GENERATIONS);
    // Reads rank last, so a full appendix may list modified files only.
    const appendix = last.summary.slice(Math.min(
      ...["\n\n<read-files>", "\n\n<modified-files>"].map((tag) => last.summary.indexOf(tag)).filter((i) => i >= 0),
    ));
    assert.ok(appendix.length / CHARS_PER_TOKEN <= 1_024, `appendix ~${Math.round(appendix.length / CHARS_PER_TOKEN)} tokens`);
    assert.match(appendix, /\[file list truncated: \d+ more paths omitted\]/);
    assert.ok(appendix.includes(`gen-${GENERATIONS}/module-00.ts`), "the newest edits are listed first");
    assert.equal(sidecar().turnErrors.length, 0);
    return { summaryTokens, baselines, intervals, corrections };
  });

  // 1. The reported failure: one long turn, a gateway whose summaries accrete.
  await scenario("long-turn-convergence", async ({ state, params, sidecar }) => {
    state.turn = toolRounds(3);
    state.summary = (index, body) => promptOf(body).includes(CORRECTION)
      ? { text: summaryText("corrected handoff", 500) }
      : { text: summaryText(`generation ${index}`, 3_000 * index) };
    await sidecar().prompt(params, "Work through all three rounds.");

    assert.equal(state.checkpoints.length, 3, "three compactions inside one turn");
    assert.deepEqual(state.tools, ["src/round-1.ts", "src/round-2.ts", "src/round-3.ts"]);
    assert.equal(state.summaries.length, 4, "the third generation needed one correction");
    assert.ok(promptOf(state.summaries[3]).includes(CORRECTION));
    for (const body of state.summaries) {
      assert.equal(body.reasoning_effort, "low");
      assert.ok(outputLimit(body) <= SUMMARY_CAP + 4_096, `output ceiling ${outputLimit(body)}`);
      assert.ok(outputLimit(body) < 53_000);
    }
    for (const body of state.summaries.slice(1)) {
      const previous = previousSummaryOf(body);
      assert.ok(previous, "later generations carry the previous body");
      assert.ok(!previous.includes("<read-files>"), "the old appendix is not fed back");
      assert.ok(promptOf(body).includes("Rewrite it from scratch"));
    }
    const sizes = state.checkpoints.map((checkpoint) => checkpoint.summary.length / CHARS_PER_TOKEN);
    for (const size of sizes) assert.ok(size <= SUMMARY_CAP, `summary ~${Math.round(size)} tokens`);
    for (const checkpoint of state.checkpoints) assert.ok(checkpoint.details.contextTokens < THRESHOLD);
    assert.deepEqual(state.checkpoints.map((checkpoint) => checkpoint.details.generation), [1, 2, 3]);
    assert.deepEqual(state.checkpoints.at(-1).details.readFiles, ["src/round-1.ts", "src/round-2.ts", "src/round-3.ts"]);
    assert.equal(sidecar().turnErrors.length, 0);
    return { checkpoints: 3, summaryTokens: sizes.map(Math.round) };
  });

  // 2. An existing bloated checkpoint from an older build is rewritten, bounded, on its next compaction.
  const appendix = `<read-files>\n${Array.from({ length: 500 }, (_, i) => `src/legacy/file-${i}.ts`).join("\n")}\n</read-files>`;
  const reminder = "[Expert \"Reviewer\" (1.0.0) active revision requirement from check \"tests\"]\nAdd tests.";
  const legacyHistory = [
    { id: "legacy-user", role: "user", content: "Earlier task", createdAt, status: "complete" },
    { id: "legacy-assistant", role: "assistant", content: "Earlier answer", createdAt, status: "complete" },
  ];
  const legacyBody = `${summaryText("legacy progress", 13_000)}\n\n${reminder}\n\n<modified-files>\nKEEP_COMPATIBILITY_FLAG_ENABLED_3106\n</modified-files>`;
  const withAppendix = `${legacyBody}\n\n${appendix}`;
  for (const recorded of [false, true]) {
    const name = recorded ? "recorded-expert-reminder" : "legacy-bloated-checkpoint";
    await scenario(name, async ({ state, params, sidecar }) => {
      state.turn = (index) => index === 1 ? { text: "Working.", usage: HIGH_USAGE } : { text: "Continued." };
      await sidecar().prompt(params, "Continue the legacy task.");
      await sidecar().prompt(params, "Next step.");

      assert.equal(state.checkpoints.length, 1);
      const previous = previousSummaryOf(state.summaries[0]);
      assert.equal(previous, `<previous-summary>\n${recorded ? legacyBody : withAppendix}\n`);
      assert.ok(state.checkpoints[0].summary.length < 20_000, "the new checkpoint is a fraction of the legacy one");
      return { newChars: state.checkpoints[0].summary.length };
    }, {
      history: legacyHistory,
      compaction: {
        id: "legacy", summary: recorded ? `${withAppendix}\n\n${reminder}` : withAppendix,
        throughMessageId: "legacy-assistant", firstKeptMessageId: "legacy-user", retainedTail: [],
        tokensBefore: 180_000, createdAt,
        details: { retainedTailMode: "completed_turn", generation: 5,
          ...(recorded ? { fileAppendixOffset: legacyBody.length, expertReminderOffset: withAppendix.length } : {}) },
      },
    });
  }

  // 3. A summary cut at the output limit is asked for once more; a second failure moves nothing.
  await scenario("truncated-summary-correction", async ({ state, params, sidecar }) => {
    state.turn = toolRounds(1);
    state.summary = (index) => index === 1 ? { text: "## Goal\nHalf a summ", finish: "length" } : { text: summaryText("corrected", 400) };
    await sidecar().prompt(params, "Go.");
    assert.equal(state.summaries.length, 2);
    assert.ok(promptOf(state.summaries[1]).includes("cut off at the output limit"));
    assert.equal(state.checkpoints.length, 1);
    assert.ok(!state.checkpoints[0].summary.includes("Half a summ"));
    return { summaryRequests: 2 };
  });

  await scenario("rejected-twice-keeps-boundary", async ({ state, params, sidecar }) => {
    state.turn = (index) => ({ text: `Answer ${index}.`, usage: HIGH_USAGE });
    state.summary = () => ({ text: summaryText("still too long", 20_000) });
    await sidecar().prompt(params, "First.");
    await sidecar().prompt(params, "Second.");
    assert.equal(state.summaries.length, 2, "exactly one correction, never a third request");
    assert.equal(state.checkpoints.length, 0);
    assert.equal(sidecar().turnErrors.length, 1);
    assert.ok(sidecar().diagnostics.some((d) => d.kind === "compaction_failure" && d.data.reason === "summary_rejected"));

    // The history behind the failed attempt is intact: the next compaction still covers "First.".
    state.summary = () => ({ text: summaryText("recovered", 400) });
    await sidecar().prompt(params, "Third.");
    assert.equal(state.checkpoints.length, 1);
    assert.ok(promptOf(state.summaries.at(-1)).includes("First."));
    return { summaryRequests: state.summaries.length };
  }, { reasoning: false });

  // 4. Rapid refill: three compactions in a row within a round of each other pause the fourth.
  await scenario("rapid-refill-pause", async ({ state, params, sidecar }) => {
    state.turn = toolRounds(5);
    await sidecar().prompt(params, "Keep reading.");
    assert.equal(state.checkpoints.length, 4);
    assert.equal(state.summaries.length, 4, "the paused compaction sends nothing");
    assert.equal(state.checkpoints.at(-1).details.rapidRefillStreak, 3);
    assert.ok(sidecar().failures().at(-1).includes(PAUSED));
    assert.ok(sidecar().diagnostics.some((d) => d.kind === "compaction_failure" && d.data.pause === "rapid_refill"));
    // A new prompt gets one attempt.
    state.turn = (index) => index === state.turns.length ? { text: "Resumed." } : { text: "Done." };
    await sidecar().prompt(params, "Continue.");
    assert.equal(state.checkpoints.length, 5);
    return { checkpoints: 5 };
  }, { reasoning: false });

  // 5. The streak lives in the checkpoint: a fresh process restored from it pauses at once.
  for (const [name, details, expected] of [
    ["rapid-refill-restart", { retainedTailMode: "completed_turn", generation: 4, rapidRefillStreak: 3 }, 1],
    ["legacy-checkpoint-no-streak", { retainedTailMode: "completed_turn", generation: 4 }, 2],
  ]) {
    await scenario(name, async ({ state, params, restart }) => {
      state.turn = toolRounds(2);
      const sidecar = await restart();
      await sidecar.prompt(params, "Resume after restart.");
      assert.equal(state.checkpoints.length, expected);
      if (expected === 1) assert.ok(sidecar.failures().at(-1).includes(PAUSED));
      else assert.equal(sidecar.turnErrors.length, 0);
      return { checkpoints: state.checkpoints.length };
    }, {
      reasoning: false,
      history: legacyHistory,
      compaction: {
        id: "persisted", summary: summaryText("persisted", 300), throughMessageId: "legacy-assistant",
        firstKeptMessageId: "legacy-user", retainedTail: [], tokensBefore: 180_000, details, createdAt,
      },
    });
  }

  // 6. Three automatic failures pause automatic compaction until a manual one succeeds.
  await scenario("failure-pause-manual-reset", async ({ state, params, sidecar }) => {
    let failing = true;
    state.turn = (index) => ({ text: `Answer ${index}.`, usage: HIGH_USAGE });
    state.summary = () => failing ? { status: 400, message: "summary rejected by provider" } : { text: summaryText("manual", 400) };
    for (let turn = 1; turn <= 5; turn += 1) await sidecar().prompt(params, `Turn ${turn}.`);
    assert.equal(state.summaries.length, 3, "the fourth automatic attempt is refused unsent");
    assert.ok(sidecar().failures().at(-1).includes("paused after 3 consecutive failures"));
    assert.equal(state.turns.length, 1);

    failing = false;
    await sidecar().call("agent.compact", params);
    assert.equal(state.checkpoints.length, 1);
    await sidecar().prompt(params, "Turn 6.");
    assert.equal(state.turns.length, 2, "requests flow again after the manual reset");
    return { summaryRequests: state.summaries.length };
  }, { reasoning: false });

  // 7. Stop during a summary: no correction, no checkpoint, and the session keeps working.
  await scenario("stop-during-summary", async ({ state, params, sidecar }) => {
    let release;
    state.hold = new Promise((done) => { release = done; });
    state.turn = toolRounds(1);
    const turn = sidecar().prompt(params, "Go.");
    await sidecar().waitFor(() => state.summaries.length === 1, "summary request");
    await sidecar().call("agent.abort", { sessionId: params.sessionId });
    await turn;
    release();
    assert.equal(state.summaries.length, 1);
    assert.equal(state.checkpoints.length, 0);
    assert.ok(sidecar().compactionEnds().some((event) => !event.ok && event.error?.code === "TURN_ABORTED"));
    state.hold = undefined;
    state.turn = () => ({ text: "Fine." });
    await sidecar().prompt(params, "Still there?");
    return { summaryRequests: 1 };
  }, { reasoning: false });
} finally {
  await rm(temporary, { recursive: true, force: true });
}
