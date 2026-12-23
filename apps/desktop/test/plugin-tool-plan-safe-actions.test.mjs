import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const hostEntry = fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url));

// Issue #2938: `agent.registerTool` in the plugin host process forwarded only
// name, description, risk and schema, so every `planSafeActions` declaration
// was lost across the process boundary and the broker registered plan-safe
// tools with an empty list — Plan and Goal then rejected calls with
// PERMISSION_DENIED. The fixture below registers tools from a real plugin
// child process and asserts what the broker actually stored.

const memorySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["recall", "save", "delete"] },
    content: { type: "string" },
  },
  required: ["action"],
};

const PLUGIN = `
  let failures = [];
  async function onLoad() {
    await pi.agent.registerTool({
      name: "memory",
      description: "Plan-safe memory tool",
      schema: ${JSON.stringify(memorySchema)},
      planSafeActions: ["recall"],
      execute: async (args) => ({ ran: args.action }),
    });
    await pi.agent.registerTool({
      name: "sealed",
      description: "Tool without a planSafeActions declaration",
      schema: { type: "object" },
      execute: async () => ({}),
    });
    try {
      await pi.agent.registerTool({
        name: "invalid",
        description: "Declaration outside the schema action enum must fail",
        schema: { type: "object", properties: { action: { type: "string", enum: ["recall"] } } },
        planSafeActions: ["save"],
        execute: async () => ({}),
      });
    } catch (error) {
      failures.push(error.code);
    }
  }
  module.exports = { onLoad, onPanelInvoke: async (channel) => (channel === "failures" ? failures : null) };
`;

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-plan-safe-actions-"));
  const id = "demo.plan-safe";
  const permissions = ["agent.tool.register"];
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id, name: id, version: "0.0.1", main: "main.js", permissions,
  }));
  writeFileSync(join(dir, "main.js"), PLUGIN);
  const runtime = new PluginRuntime({
    hostEntry,
    spawnProcess({ entry }) {
      const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      return {
        postMessage: (message) => { if (child.connected) child.send(message); },
        onMessage: (handler) => child.on("message", handler),
        onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
        kill: () => child.kill(),
      };
    },
  });
  t.after(async () => { await runtime.unload(id); rmSync(dir, { recursive: true, force: true }); });
  await runtime.loadFromPath(dir, permissions);
  return { id, runtime };
}

test("planSafeActions survive the plugin child process registration", { timeout: 5000 }, async (t) => {
  const { runtime } = await fixture(t);
  const tools = runtime.getTools();
  const memory = tools.find((tool) => tool.name === "memory");
  assert.ok(memory, "the memory tool must be registered");
  // The declared read-only action must reach the broker; on the broken bridge
  // the host normalized an absent field to an empty list.
  assert.deepEqual(memory.planSafeActions, ["recall"]);
  const sealed = tools.find((tool) => tool.name === "sealed");
  assert.ok(sealed, "the undeclared tool must be registered");
  assert.deepEqual(sealed.planSafeActions, []);
});

test("a planSafeActions entry outside the schema action enum fails registration", { timeout: 5000 }, async (t) => {
  const { id, runtime } = await fixture(t);
  assert.equal(runtime.getTools().find((tool) => tool.name === "invalid"), undefined);
  // The child reports the registration error it caught, proving the broker
  // rejected the descriptor rather than the child process crashing.
  assert.deepEqual(await runtime.invokePanelBridge(id, "failures"), ["INVALID_ARGUMENT"]);
});
