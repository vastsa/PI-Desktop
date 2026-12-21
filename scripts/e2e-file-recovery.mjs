// Issue #80: run the same offline write-recovery fixture against either Pi bundle.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { TurnEventPipeline } from "../packages/host-runtime/dist/turn-events.js";
import { loadInstructionChain } from "../packages/agent-runtime/dist/project-instructions.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { beginTurn, configureSession, createSession, endTurn } from "./e2e/session.mjs";
import { providerConfig, startProvider } from "./e2e/hosted-search-provider.mjs";
import { OfflineSidecar, isolatedEnv } from "./e2e/hosted-search-sidecar.mjs";

const { values } = parseArgs({ options: { bundle: { type: "string" }, report: { type: "string" } } });
const bundle = values.bundle ? resolve(values.bundle)
  : fileURLToPath(new URL("../packages/agent-runtime/dist-bundle/sidecar.js", import.meta.url));
const dir = await mkdtemp(join(tmpdir(), "pi-file-recovery-"));
const workspace = join(dir, "workspace");
const absentGlobal = join(dir, "no-global-instructions");
const callId = `call_${"c".repeat(32)}`;
const itemId = `fc_${"i".repeat(417)}`;
const longId = `${callId}|${itemId}`;
const deliveries = [];
const terminals = [];
const write = (id, path, content) => ({
  name: "Write", callId: id, itemId: `fc_${id}`, args: { path, content },
});
const approved = write(callId, "nested/approved.txt", "approved once\n");
approved.itemId = itemId;
const rejected = write("call_rejected", "sibling/rejected.txt", "must stay rejected\n");
const stopped = write("call_stopped", "sibling/stopped.txt", "must stay stopped\n");
const edit = (id) => ({
  name: "Edit", callId: id, itemId: `fc_${id}`,
  args: { path: "nested/approved.txt", tag: "ABCD", ops: "invalid operation" },
});
const toolInput = ({ input }) => input.filter(({ type }) => type === "function_call" || type === "function_call_output");
const instructions = ({ input }) => input.filter(({ role }) => role === "system" || role === "developer");
let responsePlan = [];
let provider, host, sidecar, pipeline;
let turnId;

try {
  assert.equal(Buffer.byteLength(longId), 458);
  for (const directory of ["nested", "sibling"]) await mkdir(join(workspace, directory), { recursive: true });
  await writeFile(join(workspace, "AGENTS.md"), "ROOT_FORMAT: use spaces.");
  await writeFile(join(workspace, "nested/AGENTS.md"), "NESTED_FORMAT: use tabs.");
  await writeFile(join(workspace, "sibling/AGENTS.md"), "SIBLING_FORMAT: use spaces.");
  for (const path of ["nested/approved.txt", "sibling/rejected.txt", "sibling/stopped.txt"]) {
    await writeFile(join(workspace, path), "original\n");
  }
  provider = await startProvider(dir, () => responsePlan.shift() ?? { text: "Fixture completed." }, { requireSearch: false });
  host = new Host(resolveHostBinary(), join(dir, "host-data"), { env: await isolatedEnv(join(dir, "host")) });
  await host.start(PROTOCOL_VERSION);
  const session = await createSession(host, workspace, "File recovery fixture");
  await configureSession(host, session, "agent", "ask");
  for (const [toolCallId, message] of [
    ["", "toolCallId must not be empty"],
    ["x".repeat(64 * 1024 + 1), "toolCallId exceeds 64 KiB"],
  ]) {
    await assert.rejects(host.call("tools.fileBatchRegister", {
      sessionId: session.id, batchId: "invalid-id", ordinal: 0,
      toolCallId, toolName: "Read", args: { path: approved.args.path },
    }), { errorCode: "INVALID_PARAMS", message: `tools.fileBatchRegister: ${message}` });
  }
  const params = {
    sessionId: session.id, projectPath: workspace, scratchDir: dir, mode: "agent", thinkingLevel: "off",
    provider: providerConfig(provider.baseUrl, "file-recovery"),
    projectInstructions: await loadInstructionChain(workspace, undefined, absentGlobal),
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
  };
  const start = async (name) => {
    sidecar = await OfflineSidecar.start(bundle, join(dir, name), async (method, args) => {
      if (method === "project.instructions.resolve") return loadInstructionChain(workspace, args.path, absentGlobal);
      if (method === "tools.execute") deliveries.push({ id: args.toolCallId, name: args.toolName });
      return host.call(method, args);
    }, 20_000);
    sidecar.expectedErrorCodes.add("MUTATION_RETRY_BUDGET_EXHAUSTED");
    sidecar.expectedErrorCodes.add("TURN_ABORTED");
  };
  const prompt = async (content, during) => {
    turnId = await beginTurn(host, session.id);
    await host.call("session.appendMessage", {
      sessionId: session.id, turnId,
      message: { id: `${turnId}-user`, role: "user", content, status: "complete", createdAt: new Date().toISOString() },
    });
    const pending = sidecar.prompt(params, content, turnId);
    try {
      // As in RuntimeService.abort, an accepted Stop owns the durable status.
      let status = await during?.();
      const events = await pending;
      pipeline = new TurnEventPipeline({
        getHost: () => host,
        ownership: {
          activeTurnId: () => turnId,
          isStaleTerminalEvent: () => false,
          finishTurn: async (_sessionId, value, errorCode) => { status ??= { value, errorCode }; },
        },
        emit() {},
        log(level, message, data) {
          if (level === "warn") throw new Error(`${message}: ${JSON.stringify(data)}`);
        },
      });
      for (const event of events) pipeline.handle(event);
      await pipeline.dispose();
      pipeline = undefined;
      assert.ok(status, "sidecar turn did not settle");
      await endTurn(host, turnId, status.value);
      terminals.push(status);
      turnId = undefined;
    } finally {
      void pending.catch(() => undefined);
    }
  };
  const approval = async (tool) => {
    const id = `${tool.callId}|${tool.itemId}`;
    const request = () => host.matchingNotifications("permissions.request", ({ params }) => params.toolCallId === id)[0]?.params;
    await sidecar.waitFor(request, `permission for ${tool.callId}`);
    return request().requestId;
  };
  const decide = (requestId, decision) => host.call("permissions.resolve", { requestId, decision });

  await start("live");
  sidecar.allowProviderRetries = true;
  responsePlan = [{ tools: [approved, rejected] }, { retry: true }];
  await prompt("Write both fixture files.", async () => {
    // Both writes await Host decisions even though path rules have loaded.
    const [allow, deny] = await Promise.all([approval(approved), approval(rejected)]);
    assert.equal(await readFile(join(workspace, approved.args.path), "utf8"), "original\n");
    await decide(deny, "deny");
    await sidecar.waitFor(() => sidecar.events.some(({ event }) =>
      event.type === "tool_end" && event.toolCallId === `${rejected.callId}|${rejected.itemId}`), "rejected result first");
    await decide(allow, "allow-once");
  });
  assert.equal(provider.requests.length, 3);
  assert.deepEqual(sidecar.hostCalls.filter(({ method }) => method === "tools.fileBatchRegister")
    .map(({ params: call }) => call.toolCallId), [longId, `${rejected.callId}|${rejected.itemId}`]);
  const liveReplay = toolInput(provider.requests.at(-1));
  assert.deepEqual(toolInput(provider.requests[1]), liveReplay);
  assert.deepEqual(instructions(provider.requests[0]), instructions(provider.requests[2]));
  assert.deepEqual(liveReplay.filter(({ type }) => type === "function_call_output").map(({ call_id }) => call_id),
    [callId, rejected.callId]);
  for (const marker of ["NESTED_FORMAT", "SIBLING_FORMAT"]) {
    assert.equal(JSON.stringify(liveReplay).split(marker).length, 2);
  }
  await sidecar.stop();

  await start("restored");
  await prompt("Verify the recovered file results.");
  assert.deepEqual(toolInput(provider.requests.at(-1)), liveReplay);
  responsePlan = [{ tools: [stopped] }];
  await prompt("Attempt the pending write.", async () => {
    const requestId = await approval(stopped);
    assert.equal((await sidecar.call("agent.abort", { sessionId: session.id, turnId })).ok, true);
    await assert.rejects(decide(requestId, "allow-once"), { errorCode: "NOT_FOUND" });
    return { value: "aborted", errorCode: "TURN_ABORTED" };
  });

  const checkpoint = await sidecar.call("agent.compact", params);
  assert.equal(checkpoint.accepted, true);
  assert.ok((await host.call("session.get", { id: session.id })).session.compaction);
  await sidecar.stop();

  await configureSession(host, session, "agent", "auto");
  await start("compacted");
  responsePlan = [{ tools: [edit("call_fail_1"), edit("call_fail_2"), edit("call_fail_3")] },
    { tool: edit("call_fail_4") }, { tool: edit("call_fail_5") }];
  const before = provider.requests.length;
  await prompt("Try the fixture edits.");
  assert.equal(provider.requests.length - before, 3);
  assert.equal(responsePlan.length, 0);
  assert.deepEqual(terminals.map(({ value }) => value), ["completed", "completed", "aborted", "error"]);
  assert.equal(terminals.at(-1).errorCode, "MUTATION_RETRY_BUDGET_EXHAUSTED");
  assert.equal(deliveries.filter(({ id }) => id === longId).length, 1);
  assert.equal(deliveries.length, 8, "each requested write or edit is delivered exactly once");
  for (const [tool, content] of [[approved, "approved once\n"], [rejected, "original\n"], [stopped, "original\n"]]) {
    assert.equal(await readFile(join(workspace, tool.args.path), "utf8"), content);
  }
  provider.check();
  if (values.report) {
    await writeFile(resolve(values.report), JSON.stringify({ requests: provider.requests, deliveries, terminals, liveReplay }, null, 2));
  }
  console.log("PASS file recovery: Responses replay, Ask, retry, Stop, real Host, compaction and fresh Sidecars");
} finally {
  await sidecar?.stop();
  await pipeline?.dispose();
  if (turnId) await endTurn(host, turnId, "aborted");
  await host?.stop();
  await provider?.close();
  await rm(dir, { recursive: true, force: true });
}
