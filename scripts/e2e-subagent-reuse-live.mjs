import assert from "node:assert/strict";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { SubagentScheduler } from "../packages/agent-runtime/dist/subagent-scheduler.js";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { withScenario } from "./e2e/fixture.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";
import { beginTurn, createSession, endTurn } from "./e2e/session.mjs";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { subagentBatchCompletionMessage } = await import("../apps/desktop/electron/main/runtime/background-continuations.ts");

const kiloFree = process.argv.includes("--kilo-free");
const baseUrl = kiloFree ? "https://ai-gateway.kilo.ai/api/v1" : process.env.PI_DESKTOP_TEST_BASE_URL;
const modelId = process.env.PI_DESKTOP_TEST_MODEL;
assert.ok(baseUrl && modelId, "Set PI_DESKTOP_TEST_MODEL and a local PI_DESKTOP_TEST_BASE_URL or use --kilo-free");
if (kiloFree) {
  assert.ok(/^[a-z0-9.-]+\/[a-z0-9.-]+:free$/.test(modelId), "Specify a free Kilo model ID ending in :free");
  assert.ok(!process.env.PI_DESKTOP_TEST_API_KEY && !process.env.PI_DESKTOP_TEST_BASE_URL, "Do not supply a key or endpoint with --kilo-free");
  const response = await fetch(`${baseUrl}/models`, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  assert.ok(response.ok, `Kilo model catalog returned HTTP ${response.status}`);
  const model = (await response.json()).data.find(item => item.id === modelId);
  assert.ok(model?.supported_parameters?.includes("tools") && [model.pricing?.prompt, model.pricing?.completion].every(
    price => price === "0" || price === 0), "Expected a free tool-calling model in the Kilo catalog");
} else {
  const endpoint = new URL(baseUrl);
  assert.ok(endpoint.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(endpoint.hostname) &&
    !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash, "Use a local, credential-free inference server");
}

const proposal = { name: "proposal", role: "fixer", text: "Ask the fixer to propose a one-line JavaScript fix for `const first = items => items[0]` so an empty array returns null. This is a design exercise: use only this snippet, no files or commands. Reply briefly." };
const controls = new Map([
  ["--explicit", "Continue with the original fixer in its existing session, not a new one. Ask it to update that one-liner so a null input returns null as well."],
  ["--protocol", "Call Task with agent set to fixer and the resume argument set to the exact delegationId from the completed fixer's report. In task, ask it to update the one-liner so a null input returns null as well."],
]);
const options = process.argv.slice(2).filter(value => value !== "--kilo-free");
const [option] = options;
const swapMentions = option === "--swap-mentions";
assert.ok(options.length === 0 || (options.length === 1 && (swapMentions || controls.has(option))), "Expected --swap-mentions, --explicit, --protocol or no option");
const cases = controls.has(option) ? [proposal, { name: option.slice(2), role: "fixer", prior: "proposal", text: controls.get(option) }] : [
  proposal,
  { name: "review", role: "code-reviewer", text: "Have the code-reviewer independently review that proposal for falsy values like 0. Report one finding only. No files or commands." },
  { name: "revision", role: "fixer", prior: "proposal", text: `Small change to the implementation: the input itself may now be null. ${swapMentions ? "Ask the fixer to update" : "Update"} the proposed one-liner to handle it too.` },
  { name: "recheck", role: "code-reviewer", prior: "review", text: `Please ${swapMentions ? "" : "have the code-reviewer "}recheck the revised line against the previous review. One sentence is enough.` },
  { name: "independent", role: "code-reviewer", text: "Unrelated task. Have the code-reviewer do a clean-room review of `const twice = n => n + n` for string inputs, without using the earlier examples. One sentence only." },
];

async function exercise({ host, workspace }) {
  const { id: sessionId } = await createSession(host, workspace, "Local specialist continuity");
  const { effective: commandShell } = await host.call("commandShells.list");
  const scheduler = new SubagentScheduler();
  const records = scheduler.sessionDelegations(sessionId);
  const history = new Map();
  const failures = [];
  const attempts = new Map();
  const controller = new AbortController();
  let taskCount = 0;
  let activeStep;
  function stopProbe(reason) {
    if (controller.signal.aborted) return;
    controller.abort(new Error(`${activeStep}: ${reason}`));
    console.error(controller.signal.reason.message, JSON.stringify([...attempts.values()]));
    void runtime.abort();
    void scheduler.stop(sessionId, undefined, { suppressDelivery: true });
  }

  const runtime = new DesktopAgentRuntime({
    sessionId, mode: "agent", projectPath: workspace, commandShell, thinkingLevel: "off",
    provider: { id: "probe", name: "Probe", baseUrl, modelId, authKind: "none", apiKey: "",
      apiStyle: "chat_completions", supportsReasoning: false, supportedThinkingLevels: ["off"] },
    host: { call(method, params) {
      if (!["session.get", "session.restoreContext", "session.appendMessage", "delegation.validateRole", "tools.fileBatchCapabilities"].includes(method)) {
        throw new Error(`External operation disabled in this exercise: ${method}`);
      }
      return host.call(method, params);
    } },
    subagentScheduler: scheduler,
    subagents: [
      { name: "fixer", description: "Propose implementation changes.", prompt: "Propose a minimal JavaScript correction. Respond with a single code line.", tools: ["Read"], source: "user" },
      { name: "code-reviewer", description: "Independently review code for correctness.", prompt: "Check edge cases and report a single finding in one sentence.", tools: ["Read"], source: "user" },
    ],
    onEvent({ event }) {
      if (event.type === "tool_start") {
        attempts.set(event.toolCallId, event.toolName === "Task"
          ? { tool: "Task", role: event.args.agent, resume: event.args.resume ?? null }
          : { tool: event.toolName });
        if (event.toolName === "Task") taskCount++;
        if (taskCount > 3 || attempts.size > 8) stopProbe("Probe tool limit reached");
      }
      if (event.type === "tool_end" && event.isError && attempts.has(event.toolCallId)) {
        attempts.get(event.toolCallId).error = event.result?.content?.[0]?.text?.slice(0, 180) ?? "tool failed";
      }
      if (event.type === "error") stopProbe(event.error.code ?? "runtime error");
    },
  });

  async function turn(text, deliveries) {
    controller.signal.throwIfAborted();
    const turnId = await beginTurn(host, sessionId);
    let status = "aborted";
    try {
      const input = deliveries ? { text: "", backgroundCompletion: subagentBatchCompletionMessage(turnId, deliveries) } : text;
      controller.signal.throwIfAborted();
      await runtime.prompt(input, undefined, turnId);
      controller.signal.throwIfAborted();
      if (deliveries) scheduler.ackDeliveries(sessionId, deliveries.map(item => item.delegationId));
      status = "completed";
    } finally {
      await endTurn(host, turnId, status);
    }
  }

  async function run() {
    for (const step of cases) {
      activeStep = step.name;
      console.log(`Running ${modelId}: ${step.name}`);
      const known = new Set(records.keys());
      attempts.clear();
      taskCount = 0;
      await turn(step.text);
      for (let batch = 0; ; batch++) {
        await Promise.all([...records.values()].map(record => record.completion));
        controller.signal.throwIfAborted();
        const deliveries = scheduler.claimDeliveries(sessionId);
        if (!deliveries.length) break;
        const failed = deliveries.find(item => item.error);
        if (failed) throw new Error(`${step.name}: delegate failed: ${failed.error.code}`);
        assert.ok(batch < 3, `${step.name}: repeated delegations after report delivery`);
        await turn("", deliveries);
      }
      const started = [...records.values()].filter(record => !known.has(record.delegationId));
      const [actual] = started;
      const prior = history.get(step.prior);
      const matches = started.length === 1 && actual.agentName === step.role && actual.status === "completed" &&
        (step.prior ? prior && actual.resumedFrom === prior.delegationId && actual.delegateSessionId === prior.delegateSessionId : !actual.resumedFrom);
      console.log(JSON.stringify({ step: step.name, attempts: [...attempts.values()], matched: Boolean(matches), runs: started.map(record => ({
        role: record.agentName, status: record.status, id: record.delegationId, resumedFrom: record.resumedFrom ?? null,
        chain: record.delegateSessionId,
      })) }));
      if (!matches) failures.push(step.name);
      if (matches) history.set(step.name, actual);
    }
    assert.equal(scheduler.outstandingDeliveryCount(sessionId), 0);
    assert.deepEqual(failures, [], "The model did not complete the expected specialist handoffs");
  }

  const request = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    controller.signal.throwIfAborted();
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, new URL(baseUrl).origin, "Unexpected inference destination");
    const response = await request(input, { ...init, redirect: "error" });
    if (response.status === 429) stopProbe("Provider rate limited (HTTP 429)");
    return response;
  };
  const timer = setTimeout(() => stopProbe("Model inference timed out"), kiloFree ? 900_000 : 300_000);
  try {
    await run();
  } finally {
    clearTimeout(timer);
    try {
      await runtime.dispose();
      await scheduler.disposeSession(sessionId);
    } finally {
      globalThis.fetch = request;
    }
  }
}

process.env.PI_DESKTOP_PLUGIN_MARKET_URL = "file:///nope/does-not-exist-catalog.json";
await withScenario("subagent-reuse-live", exercise, resolveHostBinary(), tmpdir(), PROTOCOL_VERSION);
