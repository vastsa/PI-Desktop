import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { DesktopAgentRuntime: AgentRuntime } = await import("@pi-desktop/agent-runtime");

const commandShell = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };

function provider(id, name) {
  return {
    id, name, vendorKey: "custom", modelId: "m1", apiKey: "k",
    baseUrl: "http://127.0.0.1:1/v1", apiStyle: "openai-chat",
    supportsReasoning: false, supportedThinkingLevels: ["off"],
  };
}

function buildRuntime({ hostCalls }) {
  return new AgentRuntime({
    host: {
      call: async (method) => {
        hostCalls.push(method);
        throw new Error(`Unexpected host call ${method}`);
      },
    },
    sessionId: "session-1",
    mode: "agent",
    provider: provider("parent-uuid", "Parent"),
    thinkingLevel: "off",
    onEvent: () => {},
    commandShell,
    subagentProviders: { "custom/m1": provider("uuid-a", "Custom A") },
    subagentModelKeys: ["custom/m1"],
  });
}

test("resume revalidates an override model from this turn's launch catalog without an alias host lookup (#2926)", async () => {
  const hostCalls = [];
  const runtime = buildRuntime({ hostCalls });
  const selection = { source: "override", key: "custom/m1", providerId: "uuid-a", modelId: "m1" };
  const provider = await runtime.revalidateDelegationModel(selection, { name: "fixer" });
  assert.equal(provider?.id, "uuid-a");
  assert.deepEqual(hostCalls, []);
});

test("resume still rejects an override selection recorded against a different account", async () => {
  const runtime = buildRuntime({ hostCalls: [] });
  const selection = { source: "override", key: "custom/m1", providerId: "uuid-b", modelId: "m1" };
  const provider = await runtime.revalidateDelegationModel(selection, { name: "fixer" });
  assert.equal(provider, undefined);
});

test("resume resolves an override key outside the launch catalog through the on-demand host grant", async () => {
  const hostCalls = [];
  const runtime = new AgentRuntime({
    host: {
      call: async (method, params) => {
        hostCalls.push(method);
        if (method === "provider.resolveSubagentModel") {
          return { ...provider("uuid-a", "Custom A"), modelId: params.key.split("/")[1] };
        }
        throw new Error(`Unexpected host call ${method}`);
      },
    },
    sessionId: "session-1",
    mode: "agent",
    provider: provider("parent-uuid", "Parent"),
    thinkingLevel: "off",
    onEvent: () => {},
    commandShell,
  });
  const selection = { source: "override", key: "custom/m2", providerId: "uuid-a", modelId: "m2" };
  const resolved = await runtime.revalidateDelegationModel(selection, { name: "fixer" });
  assert.equal(resolved?.modelId, "m2");
  assert.deepEqual(hostCalls, ["provider.resolveSubagentModel"]);
});
