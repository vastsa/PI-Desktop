import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CODEMODE_LIMITS } from "../../packages/agent-runtime/dist/codemode/limits.js";
import { runInSandbox } from "../../packages/agent-runtime/dist/codemode/sandbox.js";

const samples = 20;
const observations = new Map();

function record(label, duration) {
  const series = observations.get(label) ?? [];
  series.push(duration);
  observations.set(label, series);
}

async function saturate(consume) {
  const release = Promise.withResolvers();
  const slots = Array.from({ length: CODEMODE_LIMITS.maxWorkers }, () => Promise.withResolvers());
  const holders = slots.map(slot => runInSandbox({
    code: "await tools.hold({});", globals: [], timeoutMs: CODEMODE_LIMITS.defaultTimeoutMs,
    tools: [{ name: "hold", description: "Occupy one worker", execute: async () => {
      slot.resolve();
      await release.promise;
      return "released";
    } }],
  }));
  try {
    await Promise.all(slots.map((slot, index) => Promise.race([slot.promise, holders[index].then(() => {
      throw new Error("Worker exited before reaching the admission barrier");
    })])));
    await consume(release.resolve);
  } finally {
    release.resolve();
    const finished = await Promise.all(holders);
    assert(finished.every(run => run.started && run.result.ok));
  }
}

async function queueBaseline() {
  const probe = () => runInSandbox({ code: "return 1;", tools: [], globals: [], timeoutMs: CODEMODE_LIMITS.defaultTimeoutMs });
  for (let index = 0; index < samples; index++) {
    await saturate(async release => {
      const start = performance.now();
      const next = probe();
      await delay(20);
      release();
      const run = await next;
      assert(run.started && run.result.ok);
      record("ptc/worker-queue", performance.now() - start);
    });
  }
  await saturate(async () => Promise.all(Array.from({ length: samples }, async () => {
    const start = performance.now();
    const run = await probe();
    assert.deepEqual(run, { started: false, reason: "timeout" });
    record("ptc/worker-timeout", performance.now() - start);
  })));
  const recovered = await probe();
  assert(recovered.started && recovered.result.ok);
}

export async function measurePtc({ prompt, workspace, tool, search, script, mcpName, session, restart, reconnect }) {
  const files = Array.from({ length: 8 }, (_, index) => `sample-${index}.txt`);
  await Promise.all(files.map(path => writeFile(join(workspace, path), "match\nother\nmatch\n")));
  const read = path => tool("Read", { path });
  const query = [tool("Glob", { pattern: "sample-*.txt" }), tool("Grep", { pattern: "match", glob: "sample-*.txt" })];
  for (let index = 0; index < samples; index++) {
    for (const mode of index % 2 ? ["ptc", "agent"] : ["agent", "ptc"]) {
      await restart();
      const pair = await session();
      const send = async (label, calls, options = {}) => {
        const groups = options.discovery ? [search(mcpName)] : [];
        const program = calls.length === 250
          ? `let bytes = 0; for (let index = 0; index < 25; index++) {
              const values = await Promise.all(Array.from({length: 10}, () => tools.Read({path: 'source.txt'})));
              bytes += values.map(value => value.content).join('').length;
            } return bytes;`
          : `const values = await Promise.all([${calls.map(call => `tools.${call.name}(${JSON.stringify(call.args)})`).join(",")}]); return values.map(value => JSON.stringify(value).length);`;
        if (mode === "ptc") groups.push(script(program));
        else for (let offset = 0; offset < calls.length; offset += 10) groups.push(calls.slice(offset, offset + 10));
        const result = await prompt(pair, mode, groups, options);
        const actual = result.results.filter(row => !["ToolSearch", "codemode"].includes(row.start?.toolName));
        if (!options.stopped) assert.equal(actual.length, calls.length, label);
        if (options.ask) assert.deepEqual(result.approvals, ["Write"]);
        if (options.expectError && !options.stopped) assert(actual.some(row => row.isError));
        if (options.discovery) assert.deepEqual(result.dispatched, [mcpName]);
        record(`${mode}/${label}`, result.elapsed + (options.handshake ?? 0));
      };
      await send("cold-read", [read("source.txt")]);
      await send("warm-read", [read("source.txt")]);
      await send("glob-grep", query);
      await send("aggregate", [...query, ...files.map(read)]);
      const before = performance.now();
      await reconnect();
      await send("mcp-first", [tool(mcpName)], { discovery: true, handshake: performance.now() - before });
      await send("mcp-next", [tool(mcpName)], { discovery: true });
      for (const decision of ["allow-once", "deny", "stop"]) {
        await send(`ask-${decision}`, [tool("Write", { path: `ask-${mode}-${index}-${decision}.txt`, content: "fixture" })], {
          ask: true, waitMs: 25, decide: () => decision, expectError: decision !== "allow-once", stopped: decision === "stop",
        });
      }
      await prompt(pair, mode === "ptc" ? "agent" : "ptc", []);
      await send("after-switch", [read("source.txt")]);
      await send("read-250", Array.from({ length: 250 }, () => read("source.txt")));
    }
    console.log(`paired sample ${index + 1}/${samples}`);
  }
  await queueBaseline();
  for (const [label, times] of observations) {
    assert.equal(times.length, samples);
    times.sort((first, second) => first - second);
    const percentile = value => times[Math.ceil(times.length * value) - 1].toFixed(1);
    console.log(`${label} n=${times.length} p50=${percentile(0.5)} p95=${percentile(0.95)} ms`);
  }
}
