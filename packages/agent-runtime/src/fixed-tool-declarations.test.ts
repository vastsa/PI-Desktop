import { describe, expect, it } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { type Api, type Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { getCurrentTools } from "@earendil-works/pi-ai";
import { withModelToolDeclarations } from "./model-request-context.js";
import { toolDeclarationPolicy, toolActivationSection, restoredToolActivation, TOOL_ACTIVATION_SECTION } from "./fixed-tool-declarations.js";
import { replaceSystemPrompt, systemTranscriptCheckpoint } from "./system-transcript.js";

const model = Object.values(DEEPSEEK_MODELS).find((model) => model.id === "deepseek-flash")!;
const tool = (name: string): AgentTool => ({ name, label: name, description: "Fixture tool", parameters: Type.Object({}),
  execute: async () => ({ content: [{ type: "text", text: "Done" }], details: {} }) });
const deferred = new Set(["Alpha", "Beta"]);
const policy = (tools = [tool("Alpha"), tool("Beta")], overrides: Partial<Model<Api>> = {}, prompt = "") =>
  toolDeclarationPolicy({ ...model, ...overrides } as Model<Api>, tools, deferred, prompt, "fixture-account");

describe("fixed tool declaration policy", () => {
  it("projects a reordered PTC control plane without changing the prior request", () => {
    const initial = withModelToolDeclarations({ messages: [] }, [tool("codemode"), tool("ToolSearch")]);
    const projected = withModelToolDeclarations(initial, [tool("ToolSearch"), tool("codemode")], undefined, true);
    expect(getCurrentTools(projected.messages).map(entry => entry.name)).toEqual(["ToolSearch", "codemode"]);
    expect(getCurrentTools(initial.messages).map(entry => entry.name)).toEqual(["codemode", "ToolSearch"]);
  });
  it("budgets only the PTC control plane but invalidates activation when a hidden schema changes", () => {
    const direct = new Set(["codemode", "ToolSearch"]);
    const hidden = Array.from({ length: 150 }, (_, index) => tool(`plugin_${index}`));
    const declarations = [...hidden, tool("codemode"), tool("ToolSearch")];
    const project = () => toolDeclarationPolicy(model, declarations, deferred, "", "fixture-account", direct);
    const first = project();
    expect(first.tools?.map(entry => entry.name)).toEqual(["ToolSearch", "codemode"]);
    declarations[0] = { ...hidden[0], parameters: Type.Object({ path: Type.String() }) };
    expect(project().key).not.toEqual(first.key);
    expect(project().tools).toEqual(first.tools);
  });
  it("has a deterministic declaration order and snapshot identity", () => {
    const first = policy();
    const second = policy([tool("Beta"), tool("Alpha")]);
    expect(second.key).toBe(first.key);
    expect(second.tools?.map((tool) => tool.name)).toEqual(["Alpha", "Beta"]);
    expect(policy([{ ...tool("Alpha"), parameters: Type.Object({ id: Type.String() }) }]).key).not.toBe(first.key);
  });
  it.each([
    { id: "deepseek-pro" }, { api: "openai-responses" }, { baseUrl: "https://relay.invalid" },
    { baseUrl: "https://api.deepseek.com/v1" }, { compat: { supportsMidConvoSystemMessages: false } },
  ] as Partial<Model<Api>>[])("does not enable unverified bindings: %j", (overrides) => {
    expect(policy(undefined, overrides).tools).toBeUndefined();
    expect(policy(undefined, overrides).fallback).toBeUndefined();
  });
  it("falls back without truncating catalogs beyond the provider's function limit", () => {
    expect(policy(Array.from({ length: 128 }, (_, index) => tool(`Tool${index}`))).tools).toHaveLength(128);
    expect(policy(Array.from({ length: 129 }, (_, index) => tool(`Tool${index}`)))).toMatchObject({ fallback: "tool-count" });
  });
  it("leaves room for retained conversation and output", () => {
    expect(policy([tool("Alpha")], { contextWindow: 32000, maxTokens: 4000 }, "x".repeat(80000)))
      .toMatchObject({ fallback: "context-budget" });
  });
  it("restores activation independently of full declarations, including compacted and transient prompts", () => {
    const current = policy();
    const messages = [{ role: "system" as const, content: "", timestamp: 1,
      toolsAdded: current.tools, sections: { runtime: "Rules", [TOOL_ACTIVATION_SECTION]: toolActivationSection(current.key, new Set(["Alpha"])) } }];
    const changed = replaceSystemPrompt(messages, "Temporary nudge");
    expect(restoredToolActivation(changed, current.key)?.active).toEqual(["Alpha"]);
    expect(restoredToolActivation([systemTranscriptCheckpoint(changed)!], current.key)?.active).toEqual(["Alpha"]);
    expect(restoredToolActivation(messages, "different-snapshot")?.active).toEqual([]);
    expect(restoredToolActivation([], current.key)).toBeUndefined();
  });
  it.each(["invalid JSON", '{"version":2}', null])("fails closed on invalid activation metadata: %s", (value) => {
    expect(restoredToolActivation([{ role: "system", content: "", timestamp: 1,
      sections: { [TOOL_ACTIVATION_SECTION]: value } }], policy().key)?.active).toEqual([]);
  });
});
