import { createServer, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEventEnvelope, UiMessage } from "@pi-desktop/shared";
import { DesktopAgentRuntime, type PluginToolDef } from "../runtime.js";
import { builtinModeDefinition } from "../mode-definitions.js";
import type { RuntimeProviderConfig } from "../provider-binding.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Item = { type?: string; role?: string; name?: string; call_id?: string; content?: unknown; output?: unknown };
type Request = { tools?: Array<{ name?: string }>; input: Item[] };
type Reply = { call: { id: string; name: string; args: Record<string, unknown> } } | { text: string };

function respond(res: ServerResponse, reply: Reply) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (data: { type: string; [key: string]: unknown }) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
  send({ type: "response.created", response: { id: "resp_fixture" } });
  const item = "call" in reply
    ? { id: `fc_${reply.call.id}`, type: "function_call", call_id: reply.call.id, name: reply.call.name, arguments: JSON.stringify(reply.call.args), status: "completed" }
    : { id: "msg_fixture", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply.text, annotations: [] }] };
  send({ type: "response.output_item.added", output_index: 0, item: "call" in reply ? { ...item, arguments: "", status: "in_progress" } : { ...item, content: [], status: "in_progress" } });
  send("call" in reply
    ? { type: "response.function_call_arguments.delta", output_index: 0, delta: JSON.stringify(reply.call.args) }
    : { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: reply.text });
  send({ type: "response.output_item.done", output_index: 0, item });
  send({ type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [item],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
  res.end();
}

async function fixtureModel(replies: Reply[]) {
  const requests: Request[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    requests.push(JSON.parse(raw) as Request);
    respond(res, replies.shift() ?? { text: "Done." });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture address missing");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const provider: RuntimeProviderConfig = {
    id: "account-fixture", name: "Fixture", baseUrl, modelId: "fixture-model", apiKey: "fixture-not-real", apiStyle: "responses",
    headers: { "x-fixture-secret": "must-not-reach-script" },
    supportsReasoning: false, supportedThinkingLevels: ["off"],
    modelConfig: { source: "generic", name: "Fixture", baseUrl, reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 2000 },
  };
  return { requests, provider };
}

const pluginTools: PluginToolDef[] = [{
  name: "plugin_alpha", description: "Synthetic deferred plugin probe", parameters: { type: "object", properties: {}, required: [] }, risk: "low",
}];

function runtimeFixture(
  provider: RuntimeProviderConfig,
  options: {
    codemodeEnabled: boolean;
    mode?: "ptc" | "agent" | "goal";
    baseMode?: "agent" | "ptc";
    modeDefinition?: import("@pi-desktop/shared").ModeDefinition;
    withControls?: boolean;
    jevApiKey?: string;
    fileBatches?: boolean;
    history?: UiMessage[];
    deny?: (toolName: string) => boolean;
    pluginFailure?: "TOOL_TURN_CANCELLED" | "TOOL_NOT_FOUND";
    holdUntilAbort?: string;
    unbound?: boolean;
  },
) {
  const aborts: string[] = [];
  const held = new Map<string, () => void>();
  let heldStarted!: () => void;
  const heldStartedPromise = new Promise<void>((resolve) => { heldStarted = resolve; });
  const events: AgentEventEnvelope[] = [];
  const executed: Array<{ toolName: string; toolCallId: string; yieldAfterInitialWait?: boolean; fileBatchTicket?: string }> = [];
  const runtime = new DesktopAgentRuntime({
    sessionId: "codemode-fixture", mode: options.mode ?? "agent", baseMode: options.baseMode, modeDefinition: options.modeDefinition, provider, thinkingLevel: "off", history: options.history ?? [],
    pluginTools: [
      { ...pluginTools[0], ptcBinding: options.unbound ? undefined : "plugin-generation" },
      { ...pluginTools[0], name: "mcp_notes_find", mcpServerId: "notes", ptcBinding: options.unbound ? undefined : "mcp-generation" },
    ],
    codemodeEnabled: options.codemodeEnabled,
    jevApiKey: options.jevApiKey,
    ...(options.withControls ? { pluginSkills: [{ id: "demo/notes", name: "Notes" }], computerUseEnabled: true } : {}),
    compactionSettings: { enabled: false, reserveTokens: 0, keepRecentTokens: 0 },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async <T>(method: string, params?: unknown): Promise<T> => {
      if (method === "tools.fileBatchCapabilities") return { version: 1, supported: options.fileBatches === true } as T;
      if (method === "tools.fileBatchRegister") return { ticket: `ticket:${(params as { toolCallId: string }).toolCallId}` } as T;
      if (["tools.fileBatchSeal", "tools.fileBatchAbandon", "tools.fileBatchClose"].includes(method)) return undefined as T;
      if (method === "session.appendMessage") return undefined as T;
      if (method === "project.instructions.resolve") return undefined as T;
      if (method === "tools.abort") {
        const call = params as { toolCallId: string };
        aborts.push(call.toolCallId);
        held.get(call.toolCallId)?.();
        return undefined as T;
      }
      if (method === "tools.execute") {
        const call = params as (typeof executed)[number];
        executed.push(call);
        if (options.pluginFailure && call.toolName === "plugin_alpha") {
          return { ok: false, errorCode: options.pluginFailure, content: { error: "Dispatch refused" } } as T;
        }
        if (options.deny?.(call.toolName)) return { ok: false, denied: true, content: "Permission denied by the user" } as T;
        if (options.holdUntilAbort === call.toolName) {
          heldStarted();
          await new Promise<void>((resolve) => held.set(call.toolCallId, resolve));
          if (aborts.includes(call.toolCallId)) return { ok: false, content: "Command aborted", errorCode: "TOOL_ABORTED" } as T;
        }
        return { ok: true, content: call.toolName === "Skill" ? "skill-start\n" + "rule\n".repeat(3200) + "skill-end" : "alpha\nbeta\ngamma" } as T;
      }
      throw new Error(`Unexpected host method: ${method}`);
    }, onNotification: () => () => {} },
    onEvent: (event) => { events.push(event); },
  });
  cleanups.push(() => runtime.dispose());
  return { runtime, events, executed, aborts, heldStarted: heldStartedPromise, release: () => held.forEach(resolve => resolve()) };
}

const SCRIPT = `
const text = await tools.Read({ path: "notes.txt" });
let blocked = "";
try { await tools.plugin_alpha({}); } catch (error) { blocked = error.message; }
const listed = await models.list();
const summary = await models.complete({ prompt: "Summarize: " + text });
return { lines: text.split("\\n").length, blocked, listed, summary: summary.text };
`;

describe("codemode through the session runtime", () => {
  it.each(["agent", "ptc"] as const)("%s scripts pin plugin and MCP registrations without exposing them", async mode => {
    const model = await fixtureModel([
      { call: { id: "find-plugin", name: "ToolSearch", args: { query: "plugin_alpha" } } },
      { call: { id: "find-mcp", name: "ToolSearch", args: { query: "mcp_notes_find" } } },
      { call: { id: "script", name: "codemode", args: { code: "await tools.plugin_alpha({}); return await tools.mcp_notes_find({});" } } },
      { text: "Done" },
    ]);
    const fixture = runtimeFixture(model.provider, { codemodeEnabled: true, mode });
    await fixture.runtime.prompt("Use both", "use", "turn-use");
    expect(fixture.executed).toMatchObject([
      { toolName: "plugin_alpha", ptcBinding: "plugin-generation" },
      { toolName: "mcp_notes_find", ptcBinding: "mcp-generation" },
    ]);
    expect(JSON.stringify([model.requests, fixture.events])).not.toMatch(/(?:plugin|mcp)-generation/);
  });

  it.each([true, false])("keeps direct Agent calls independent of script bindings (unbound: %s)", async unbound => {
    const model = await fixtureModel([
      { call: { id: "find", name: "ToolSearch", args: { query: "plugin_alpha" } } },
      { call: { id: "nested", name: "codemode", args: { code: "return await tools.plugin_alpha({});" } } },
      { call: { id: "direct", name: "plugin_alpha", args: {} } },
      { text: "Done" },
    ]);
    const fixture = runtimeFixture(model.provider, { codemodeEnabled: true, unbound });
    await fixture.runtime.prompt("Check binding", "bind", "turn-bind");
    expect(fixture.executed).toHaveLength(unbound ? 1 : 2);
    expect(fixture.executed.at(-1)).toMatchObject({ toolName: "plugin_alpha", toolCallId: expect.stringMatching(/^direct/) });
    expect(fixture.executed.at(-1)).not.toHaveProperty("ptcBinding");
    if (unbound) expect(JSON.stringify(model.requests[2].input)).toContain("missing its script binding");
    else expect(fixture.executed[0]).toMatchObject({ ptcBinding: "plugin-generation" });
  });

  it("does not carry an Agent activation into the PTC SDK or change declarations on activation", async () => {
    const code = "return await tools.plugin_alpha({});";
    const model = await fixtureModel([
      { call: { id: "agent-search", name: "ToolSearch", args: { query: "plugin_alpha" } } },
      { text: "Ready" },
      { call: { id: "before-search", name: "codemode", args: { code } } },
      { call: { id: "ptc-search", name: "ToolSearch", args: { query: "plugin_alpha" } } },
      { call: { id: "after-search", name: "codemode", args: { code } } },
      { text: "Done" },
      { call: { id: "next-prompt", name: "codemode", args: { code } } },
      { text: "Done again" },
    ]);
    const fixture = runtimeFixture(model.provider, { codemodeEnabled: false });
    await fixture.runtime.prompt("Find the plugin", "lookup", "turn-lookup");
    expect(model.requests[1].tools?.map(tool => tool.name)).toContain("plugin_alpha");
    fixture.runtime.setMode("ptc");
    await fixture.runtime.prompt("Use the plugin", "script", "turn-script");
    await fixture.runtime.prompt("Repeat", "repeat", "turn-repeat");
    expect(JSON.stringify(model.requests[3].input)).toContain("tools.plugin_alpha does not exist");
    for (const request of model.requests.slice(2)) {
      expect(request.tools).toEqual(model.requests[2].tools);
      expect(request.tools?.map(tool => tool.name)).not.toContain("plugin_alpha");
    }
    expect(fixture.executed.map(call => call.toolCallId)).toEqual([
      expect.stringMatching(/^after-search.*\/1$/), expect.stringMatching(/^next-prompt.*\/1$/),
    ]);
  });

  it("exposes decoupled Bash controls without TaskWait or notifyOnExit across Agent and PTC", async () => {
    const modes = ["agent", "ptc", "agent"] as const;
    const model = await fixtureModel(modes.flatMap((mode, index) => [
      { call: { id: `inspect-${index}`, name: "codemode", args: { code: 'return await api("Bash");' } } },
      { text: `Checked ${mode}` },
    ]));
    const { runtime } = runtimeFixture(model.provider, { codemodeEnabled: true });
    runtime.setBackgroundJobContinuationEnabled(true);
    for (const [index, mode] of modes.entries()) {
      runtime.setMode(mode);
      await runtime.prompt("Check the Bash signature", `check-${index}`, `turn-${index}`);
      const request = model.requests.at(-1);
      const output = request?.input.filter(item => item.type === "function_call_output").at(-1)?.output;
      const toolNames = request?.tools?.map(tool => tool.name) ?? [];
      expect(toolNames).not.toContain("TaskWait");
      expect(toolNames).toContain("BashOutput");
      expect(toolNames).toContain("BashList");
      expect(toolNames).toContain("BashStop");
      expect(output).toContain("runInBackground?: boolean");
      expect(output).not.toContain("notifyOnExit?: boolean");
    }
  });

  it("does not turn the PTC sidecar flag into an Agent opt-in", async () => {
    const model = await fixtureModel([{ text: "Back" }]);
    const fixture = runtimeFixture(model.provider, { mode: "ptc", codemodeEnabled: true });
    fixture.runtime.setMode("agent");
    await fixture.runtime.prompt("Use Agent", "back", "turn-back");
    const names = model.requests[0].tools?.map(tool => tool.name);
    expect(names).toContain("Read");
    expect(names).not.toContain("codemode");
  });

  it.each([false, true])("honors optional scripts (%s) only in Agent-level user modes and stages", async enabled => {
    const model = await fixtureModel([{ text: "Simple" }, { text: "Staged" }, { text: "Contract" }, { text: "Goal" }]);
    const fixture = runtimeFixture(model.provider, { codemodeEnabled: enabled });
    const simple = { ...builtinModeDefinition("agent")!, id: "custom", source: "user" as const };
    fixture.runtime.setMode("custom", simple);
    await fixture.runtime.prompt("Use my mode", "simple", "turn-simple");
    const stage = { ...builtinModeDefinition("goal")!.stages[0], permission: "agent" as const, onEnter: [], onCompaction: [] };
    fixture.runtime.setMode("custom", { ...simple, permission: "contract", stages: [stage] });
    await fixture.runtime.prompt({ text: "Start", modeTurn: {
      runId: "run", stageId: stage.id, origin: "user", enteredStage: true, input: "Work", artifactPaths: {},
    } }, "stage", "turn-stage");
    fixture.runtime.setMode("custom", { ...simple, permission: "contract" });
    await fixture.runtime.prompt("Review", "review", "turn-review");
    fixture.runtime.setMode("goal", builtinModeDefinition("goal"));
    await fixture.runtime.prompt("Goal", "goal", "turn-goal");
    for (const request of model.requests.slice(0, 2)) {
      expect(request.tools?.map(tool => tool.name)).toContain("Write");
      expect(request.tools?.some(tool => tool.name === "codemode")).toBe(enabled);
    }
    for (const request of model.requests.slice(2)) expect(request.tools?.map(tool => tool.name)).not.toContain("codemode");
  });

  it.each(["agent", "plan", "ptc"] as const)("revokes an awaiting script before switching to %s", async target => {
    const model = await fixtureModel([
      { call: { id: "pending", name: "codemode", args: { code: `
        await tools.Read({ path: "notes.txt" });
        await models.complete({ prompt: "stale mode request" });
        await tools.Write({ path: "copy.txt", content: "stale" });
      ` } } },
      { text: "Interrupted" }, { text: "New mode" },
    ]);
    const fixture = runtimeFixture(model.provider, { mode: "ptc", codemodeEnabled: false, holdUntilAbort: "Read" });
    const pending = fixture.runtime.prompt("Copy", "copy", "turn-copy");
    await fixture.heldStarted;
    if (target === "ptc") fixture.runtime.setMode("agent");
    fixture.runtime.setMode(target);
    fixture.release();
    await pending;
    expect(JSON.stringify(model.requests.map(request => request.input.filter(item => item.role === "user")))).not.toContain("stale mode request");
    expect(fixture.executed.map(call => call.toolName)).toEqual(["Read"]);
    expect(fixture.events.find(row => row.event.type === "tool_end" && !row.nestedParentToolCallId)?.event).toMatchObject({ isError: true });
    await fixture.runtime.prompt("Continue", "next", "turn-next");
    const names = model.requests.at(-1)?.tools?.map(tool => tool.name);
    expect(names?.includes("codemode")).toBe(target === "ptc");
    expect(names?.includes("Read")).toBe(target !== "ptc");
  });

  it("routes PTC work only through scripts, keeps declarations stable and restores Agent on switch", async () => {
    const model = await fixtureModel([
      { call: { id: "direct", name: "Read", args: { path: "private.txt" } } },
      { call: { id: "activate", name: "ToolSearch", args: { query: "plugin_alpha" } } },
      { call: { id: "bypass", name: "plugin_alpha", args: {} } },
      { call: { id: "script", name: "codemode", args: { code: `
        const source = await tools.Read({ path: "notes.txt" });
        await tools.Write({ path: "copy.txt", content: source });
        await tools.Edit({ path: "copy.txt", old_string: "alpha", new_string: "changed" });
        await tools.Bash({ command: "pwd" });
        return (await tools.plugin_alpha({})).split("\\n").length;
      ` } } },
      { text: "Done" },
      { text: "Agent again" },
    ]);
    const fixture = runtimeFixture(model.provider, { codemodeEnabled: false });
    fixture.runtime.setMode("ptc");
    await fixture.runtime.prompt("Check and copy the file", "user-ptc", "turn-ptc");
    expect(model.requests).toHaveLength(5);
    const names = model.requests[0].tools?.map(tool => tool.name);
    expect(names).toEqual(expect.arrayContaining(["codemode", "ToolSearch", "asktool", "EnterPlanMode"]));
    for (const name of ["Read", "Glob", "Grep", "Write", "Edit", "Bash", "plugin_alpha"]) expect(names).not.toContain(name);
    for (const request of model.requests) expect(request.tools).toEqual(model.requests[0].tools);
    expect(fixture.executed.map(call => call.toolName)).toEqual(["Read", "Write", "Edit", "Bash", "plugin_alpha"]);
    expect(fixture.executed.every(call => call.toolCallId.startsWith("script"))).toBe(true);
    expect(JSON.stringify(model.requests.at(-1)?.input)).not.toContain("alpha\\nbeta");
    fixture.runtime.setMode("agent");
    await fixture.runtime.prompt("Back", "user-agent", "turn-agent");
    const restored = model.requests.at(-1)?.tools?.map(tool => tool.name);
    expect(restored).toContain("Read");
    expect(restored).not.toContain("codemode");
  });

  it.each(["agent", "ptc"] as const)("%s keeps Skill outside scripts and activates MCP for the next script", async mode => {
    const model = await fixtureModel([
      { call: { id: "skill", name: "Skill", args: { id: "demo/notes" } } },
      { call: { id: "before", name: "codemode", args: { code: `
        const blocked = [];
        for (const name of ["Skill", "mcp_notes_find"]) {
          try { await tools[name]({}); } catch (error) { blocked.push(error.message); }
        }
        return blocked;
      ` } } },
      { call: { id: "activate", name: "ToolSearch", args: { query: "mcp_notes_find" } } },
      { call: { id: "after", name: "codemode", args: { code: "return await tools.mcp_notes_find({});" } } },
      { text: "Done" },
    ]);
    const fixture = runtimeFixture(model.provider, { codemodeEnabled: mode === "agent", mode, withControls: true });
    await fixture.runtime.prompt("Use the notes skill", "notes", "turn-notes");
    const inputs = model.requests.map(request => JSON.stringify(request.input));
    expect(inputs[1]).toContain("skill-start");
    expect(inputs[1]).toContain("skill-end");
    expect(inputs[2]).toContain("tools.Skill does not exist");
    expect(inputs[2]).toContain("tools.mcp_notes_find does not exist");
    expect(fixture.executed.map(call => call.toolName)).toEqual(["Skill", "mcp_notes_find"]);
    if (mode === "ptc") {
      expect(model.requests[0].tools?.map(tool => tool.name)).toEqual(expect.arrayContaining(["Computer", "ScheduledTaskList", "Skill"]));
      for (const request of model.requests) expect(request.tools?.map(tool => tool.name)).not.toContain("mcp_notes_find");
    }
  });

  it.each(["contract", "agent"] as const)("does not route a legacy %s snapshot through builtin PTC", async permission => {
    const model = await fixtureModel([{ text: "Old" }, { text: "New" }]);
    const fixture = runtimeFixture(model.provider, { mode: "ptc", codemodeEnabled: true, withControls: true, jevApiKey: "test-only" });
    fixture.runtime.setMode("ptc", {
      ...builtinModeDefinition("plan")!, id: "ptc", source: "user", permission, prompt: "Original rules.", legacyPtc: true,
    });
    await fixture.runtime.prompt("Use my old mode", "old", "turn-old");
    const original = model.requests[0].tools?.map(tool => tool.name);
    expect(original).toContain("Read");
    for (const name of ["Computer", "ScheduledTaskList", "EnterPlanMode", "codemode"]) expect(original).not.toContain(name);
    expect(JSON.stringify(model.requests[0])).not.toContain("JevClassify");
    fixture.runtime.setMode("ptc");
    await fixture.runtime.prompt("Use builtin PTC", "new", "turn-new");
    const builtin = model.requests[1].tools?.map(tool => tool.name);
    expect(builtin).toEqual(expect.arrayContaining(["Computer", "ScheduledTaskList", "EnterPlanMode", "codemode"]));
    expect(builtin).not.toContain("Read");
  });

  it("keeps Jev credentials off the provider wire while offering classification inside PTC", async () => {
    const model = await fixtureModel([
      { call: { id: "search-jev", name: "ToolSearch", args: { query: "JevClassify" } } },
      { call: { id: "check-jev", name: "codemode", args: { code: "return 'classifier:' + typeof models.classify;" } } },
      { text: "Done" },
    ]);
    const jevApiKey = "fixture-jev-not-for-the-model";
    const fixture = runtimeFixture(model.provider, { mode: "ptc", codemodeEnabled: false, jevApiKey });
    await fixture.runtime.prompt("Check the classifier", "jev", "turn-jev");
    expect(JSON.stringify(model.requests[2].input)).toContain("classifier:function");
    for (const request of model.requests) expect(request.tools?.map(tool => tool.name)).not.toContain("JevClassify");
    expect(JSON.stringify(model.requests)).not.toContain(jevApiKey);
  });

  it("exposes explicit MCP selection to a PTC script without declaring the selected tool", async () => {
    const model = await fixtureModel([
      { call: { id: "selected", name: "codemode", args: { code: "return await tools.mcp_notes_find({});" } } },
      { text: "Done" },
    ]);
    const fixture = runtimeFixture(model.provider, { mode: "ptc", codemodeEnabled: false });
    await fixture.runtime.prompt({ text: "Find the notes", mcpServerIds: ["notes"], mcpToolNames: ["mcp_notes_find"] }, "notes", "turn-notes");
    expect(fixture.executed.map(call => call.toolName)).toEqual(["mcp_notes_find"]);
    for (const request of model.requests) expect(request.tools?.map(tool => tool.name)).not.toContain("mcp_notes_find");
  });

  it("is not offered unless enabled", async () => {
    const model = await fixtureModel([{ text: "Hello." }]);
    const f = runtimeFixture(model.provider, { codemodeEnabled: false });
    await f.runtime.prompt("hi", "user-1", "turn-1");
    expect(model.requests[0].tools?.some((tool) => tool.name === "codemode")).toBe(false);
  });

  it("runs nested calls through the Host pipeline, gates on ToolSearch, records lineage and usage", async () => {
    const model = await fixtureModel([
      { call: { id: "call_code", name: "codemode", args: { code: SCRIPT } } },
      { text: "Three short lines." },
      { text: "All done." },
    ]);
    const f = runtimeFixture(model.provider, { codemodeEnabled: true });
    await f.runtime.prompt("Summarize notes.txt", "user-1", "turn-1");

    expect(model.requests[0].tools?.some((tool) => tool.name === "codemode")).toBe(true);
    const start = f.events.find((envelope) => envelope.event.type === "tool_start" && envelope.event.toolName === "codemode");
    const callerId = start?.event.type === "tool_start" ? start.event.toolCallId : "";
    expect(callerId).toMatch(/^call_code/);
    // The nested Read went to Host under a child id; the inactive plugin never did.
    expect(f.executed).toMatchObject([{ toolName: "Read", toolCallId: `${callerId}/1` }]);

    const nested = f.events.filter((envelope) => envelope.nestedParentToolCallId === callerId);
    expect(nested.map((envelope) => envelope.event.type)).toEqual(
      expect.arrayContaining(["tool_start", "tool_end"]),
    );
    expect(nested.every((envelope) => envelope.parentToolCallId === undefined)).toBe(true);
    const codemodeEnd = f.events.find((envelope) => envelope.event.type === "tool_end" && envelope.event.toolCallId === callerId);
    expect(codemodeEnd?.nestedParentToolCallId).toBeUndefined();

    // Only the script result reaches the model; nested results do not.
    const followUp = model.requests.at(-1)!;
    const outputs = followUp.input.filter((item) => item.type === "function_call_output");
    expect(outputs.map((item) => item.call_id)).toEqual(["call_code"]);
    const output = JSON.stringify(outputs[0].output);
    expect(output).toContain("Script completed");
    expect(output).toContain('\\"lines\\":3');
    // An on-demand tool that was never activated is not even present in the sandbox.
    expect(output).toContain("tools.plugin_alpha does not exist");
    expect(output).toContain("Three short lines.");
    expect(output).not.toContain("must-not-reach-script");
    expect(output).not.toContain("fixture-not-real");
    expect(output).toContain('\\"providerId\\":\\"account-fixture\\"');

    // The sub-model completion is a separate physical operation on the session account.
    const usage = f.events.filter((envelope) => envelope.event.type === "usage")
      .map((envelope) => (envelope.event as { usage: { operationId?: string; providerId?: string; modelId?: string } }).usage);
    expect(usage.filter((entry) => entry.providerId === "account-fixture" && entry.modelId === "fixture-model").length)
      .toBeGreaterThanOrEqual(3);
    expect(new Set(usage.map((entry) => entry.operationId)).size).toBe(usage.length);
  });

  it.each(["agent", "ptc"] as const)("%s preserves Host admission tickets for nested file calls", async mode => {
    const model = await fixtureModel([
      { call: { id: "script", name: "codemode", args: { code: `
        const content = await tools.Read({ path: "source.txt" });
        await tools.Write({ path: "copy.txt", content });
      ` } } },
      { text: "Done" },
    ]);
    const fixture = runtimeFixture(model.provider, { mode, codemodeEnabled: mode === "agent", fileBatches: true });
    await fixture.runtime.prompt("Copy the file", "copy-user", "copy-turn");
    expect(fixture.executed.map(call => call.toolName)).toEqual(["Read", "Write"]);
    for (const call of fixture.executed) expect(call.fileBatchTicket).toBe(`ticket:${call.toolCallId}`);
  });

  it("quotes file text that looks like a Read window only for scripted writes", async () => {
    const marked = "[notes.txt#ABCD]\n1:first\n\n";
    const write = (content: string) => ({ path: "copy.txt", content });
    const model = await fixtureModel([
      { call: { id: "script", name: "codemode", args: { code: `
        await tools.Write(${JSON.stringify(write(marked))});
        await tools.Write(${JSON.stringify(write("1:plain\n"))});
      ` } } },
      { call: { id: "direct", name: "Write", args: write(marked) } },
      { text: "Done" },
    ]);
    const fixture = runtimeFixture(model.provider, { mode: "agent", codemodeEnabled: true });
    await fixture.runtime.prompt("Copy the file", "quote-user", "quote-turn");
    // The Host strips one header and one `N:` per line, which restores the text.
    expect(fixture.executed.map((call) => (call as { args?: { content?: string } }).args?.content)).toEqual([
      "[text#0000]\n1:[notes.txt#ABCD]\n2:1:first\n3:\n", "1:plain\n", marked,
    ]);
  });

  it.each(["agent", "ptc"] as const)("%s waits for foreground Bash before the next script step", async mode => {
    const model = await fixtureModel([
      { call: { id: "script", name: "codemode", args: { code: `
        await tools.Bash({ command: "generate-report" });
        return await tools.Read({ path: "report.txt" });
      ` } } },
      { text: "Done" },
      { call: { id: "direct", name: "Bash", args: { command: "generate-report" } } },
      { text: "Running" },
    ]);
    const fixture = runtimeFixture(model.provider, { mode, codemodeEnabled: mode === "agent" });
    await fixture.runtime.prompt("Read the report", "script-user", "script-turn");
    expect(fixture.executed.map(call => call.toolName)).toEqual(["Bash", "Read"]);
    expect(fixture.executed[0].yieldAfterInitialWait).not.toBe(true);
    fixture.runtime.setMode("agent");
    await fixture.runtime.prompt("Regenerate the report", "direct-user", "direct-turn");
    expect(fixture.executed.at(-1)).toMatchObject({ toolName: "Bash", yieldAfterInitialWait: true });
  });

  it.each(["agent", "ptc"] as const)("%s surfaces Host denials to the script after activation", async mode => {
    const model = await fixtureModel([
      { call: { id: "call_search", name: "ToolSearch", args: { query: "plugin_alpha" } } },
      { call: { id: "call_code", name: "codemode", args: { code: `
        const alpha = await tools.plugin_alpha({});
        let denied = "";
        try { await tools.Bash({ command: "echo hi" }); } catch (error) { denied = error.message; }
        return { alpha, denied };
      ` } } },
      { text: "Done." },
    ]);
    const f = runtimeFixture(model.provider, { mode, codemodeEnabled: mode === "agent", deny: (name) => name === "Bash" });
    await f.runtime.prompt("Use the plugin", "user-1", "turn-1");
    expect(f.executed.map((call) => call.toolName)).toEqual(["plugin_alpha", "Bash"]);
    const output = JSON.stringify(model.requests.at(-1)!.input.filter((item) => item.type === "function_call_output").at(-1)?.output);
    expect(output).toContain("alpha");
    expect(output).toContain("Permission denied by the user");
    const bashStart = f.events.find((envelope) => envelope.event.type === "tool_start" && envelope.event.toolName === "Bash");
    const bashId = bashStart?.event.type === "tool_start" ? bashStart.event.toolCallId : undefined;
    expect(bashStart?.nestedParentToolCallId).toBeTruthy();
    const bashEnd = f.events.find((envelope) => envelope.event.type === "tool_end" && envelope.event.toolCallId === bashId);
    expect(bashEnd?.event).toMatchObject({ isError: true });
  });

  it.each(["agent", "ptc"] as const)("%s stops a script on turn cancellation but allows recovery from a missing registration", async mode => {
    for (const pluginFailure of ["TOOL_TURN_CANCELLED", "TOOL_NOT_FOUND"] as const) {
      const model = await fixtureModel([
        { call: { id: "find", name: "ToolSearch", args: { query: "plugin_alpha" } } },
        { call: { id: "script", name: "codemode", args: { code: `
          try { await tools.plugin_alpha({}); }
          catch { await tools.Write({ path: "fallback.txt", content: "fallback" }); }
        ` } } },
        { text: "Done" },
      ]);
      const fixture = runtimeFixture(model.provider, { mode, codemodeEnabled: true, pluginFailure });
      await fixture.runtime.prompt("Use the plugin", "use-plugin", "turn-plugin");
      const cancelled = pluginFailure === "TOOL_TURN_CANCELLED";
      expect(fixture.executed.map(call => call.toolName)).toEqual(cancelled ? ["plugin_alpha"] : ["plugin_alpha", "Write"]);
      expect(model.requests).toHaveLength(cancelled ? 2 : 3);
      const ends = fixture.events.filter(row => row.event.type === "tool_end");
      const parent = ends.filter(row => !row.nestedParentToolCallId).at(-1);
      const details = cancelled
        ? { errorKind: "aborted", calls: [{ name: "plugin_alpha", status: "cancelled" }] }
        : { status: "completed", calls: [{ status: "error" }, { status: "ok" }] };
      expect(parent?.event).toMatchObject({ result: { details } });
      if (cancelled) {
        expect(ends.find(row => row.nestedParentToolCallId)?.event).toMatchObject({
          isError: true, result: { details: { errorKind: "aborted" } },
        });
        await fixture.runtime.prompt("Continue", "resume", "turn-resume");
        expect(model.requests).toHaveLength(3);
      }
    }
  });

  it.each(["agent", "ptc"] as const)("%s Stop aborts the script's in-flight Host call", async mode => {
    const model = await fixtureModel([
      { call: { id: "call_code", name: "codemode", args: { code: `await tools.Bash({ command: "sleep 100" }); return "unreachable";` } } },
      { text: "Stopped." },
    ]);
    const f = runtimeFixture(model.provider, { mode, codemodeEnabled: mode === "agent", holdUntilAbort: "Bash" });
    const pending = f.runtime.prompt("Run it", "user-1", "turn-1");
    await f.heldStarted;
    await f.runtime.abort();
    await pending.catch(() => undefined);
    const bash = f.executed.find((call) => call.toolName === "Bash");
    expect(bash?.toolCallId).toMatch(/\/1$/);
    expect(f.aborts).toContain(bash?.toolCallId);
    const codemodeEnd = f.events.find((envelope) => envelope.event.type === "tool_end" && !envelope.nestedParentToolCallId);
    expect(codemodeEnd?.event).toMatchObject({ isError: true });
  });

  it.each(["agent", "ptc"] as const)("%s keeps persisted nested rows out of the replayed model context", async mode => {
    const createdAt = "2026-11-20T00:00:00Z";
    const history: UiMessage[] = [
      { id: "u0", role: "user", content: "Earlier", createdAt, status: "complete" },
      { id: "a0", role: "assistant", content: "", createdAt, status: "complete" },
      { id: "call_old/1", role: "tool", toolName: "Read", toolCallId: "call_old/1", toolArgs: { path: "x" },
        toolResult: "nested result", content: "nested result", toolStatus: "success", createdAt, status: "complete",
        nestedParentToolCallId: "call_old" },
      { id: "call_old", role: "tool", toolName: "codemode", toolCallId: "call_old", toolArgs: { code: "return 1" },
        toolResult: "Script completed", content: "Script completed", toolStatus: "success", createdAt, status: "complete" },
    ];
    const model = await fixtureModel([{ text: "Ok." }]);
    const f = runtimeFixture(model.provider, { mode, codemodeEnabled: mode === "agent", history });
    await f.runtime.prompt("Continue", "user-2", "turn-2");
    const input = model.requests[0].input;
    expect(input.some((item) => item.call_id === "call_old")).toBe(true);
    expect(input.some((item) => item.call_id === "call_old/1")).toBe(false);
    expect(JSON.stringify(input)).not.toContain("nested result");
  });

  it("projects tools through PTC when Goal runs with baseMode ptc, and keeps direct tools for Goal with baseMode agent", async () => {
    const goalDef = builtinModeDefinition("goal");
    expect(goalDef).toBeDefined();
    const modeTurn: import("@pi-desktop/shared").ModeTurnContext = {
      runId: "goal-run-1",
      stageId: "work",
      origin: "user",
      enteredStage: true,
      input: "Verify Goal+PTC tool projection",
      artifactPaths: { goal: ".pi/goals/goal-run-1.md" },
    };
    const ptcModel = await fixtureModel([{ text: "Done." }]);
    const ptcFixture = runtimeFixture(ptcModel.provider, {
      mode: "goal",
      baseMode: "ptc",
      modeDefinition: goalDef,
      codemodeEnabled: false,
    });
    await ptcFixture.runtime.prompt({ text: "Run goal in PTC", modeTurn }, "u-goal-ptc", "t-goal-ptc");
    const ptcTools = (ptcModel.requests[0].tools ?? []).map((tool) => tool.name);
    expect(ptcTools).toContain("codemode");
    expect(ptcTools).not.toContain("Read");
    expect(ptcTools).not.toContain("plugin_alpha");

    const agentModel = await fixtureModel([{ text: "Done." }]);
    const agentFixture = runtimeFixture(agentModel.provider, {
      mode: "goal",
      baseMode: "agent",
      modeDefinition: goalDef,
      codemodeEnabled: false,
    });
    await agentFixture.runtime.prompt({ text: "Run goal in Agent", modeTurn }, "u-goal-agent", "t-goal-agent");
    const agentTools = (agentModel.requests[0].tools ?? []).map((tool) => tool.name);
    expect(agentTools).not.toContain("codemode");
    expect(agentTools).toContain("Read");
  });
});
