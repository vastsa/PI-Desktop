import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SubagentDefinition } from "@pi-desktop/shared";
import { Type } from "typebox";
import { delegateToolActivation, restrictDelegateSkill, selectSubagentExtensions } from "./subagent-extensions.js";

const definition: SubagentDefinition = {
  name: "worker", description: "Worker", source: "user", tools: ["Read"], prompt: "Work.",
};
const availableNames = ["Read", "Skill", "mcp_server_a", "mcp_server_b", "mcp_server_c", "plugin_demo_a"];
const origins = [
  { name: "mcp_server_a", mcpServerId: "server" },
  { name: "mcp_server_b", mcpServerId: "server" },
  { name: "mcp_server_c", mcpServerId: "server.dot" },
  { name: "plugin_demo_a", pluginId: "demo.plugin" },
  { name: "plugin_demo_unavailable", pluginId: "demo.plugin" },
];
const skills = [{ id: "global-skill", name: "Global skill" }, { id: "demo.plugin/manual", name: "Manual" }];

function select(role: SubagentDefinition, legacy = role.tools) {
  return selectSubagentExtensions({
    definition: role, legacy, availableNames, nativeNames: new Set(["Read", "Skill"]), origins, skills,
    parentDeferred: new Set(["mcp_server_a", "mcp_server_c", "plugin_demo_a"]),
    parentActive: new Set(["mcp_server_a", "plugin_demo_a"]),
  });
}

describe("custom subagent extension policies", () => {
  it("only admits owned private skills through an explicit active category", () => {
    const skill = { id: "subagent:fixture", name: "Global skill" };
    const role: SubagentDefinition = { ...definition, privateSkills: [skill], extensionLoading: { skills: { mode: "auto", include: [skill.id] } } };
    expect(select(role).skills).toEqual([skill]);
    expect(select({ ...role, modeOwner: "other" }).skills).toEqual([]);
    expect(select({ ...role, extensionLoading: { skills: { mode: "off" } } }).skills).toEqual([]);
    expect(select({ ...role, extensionLoading: { skills: { mode: "all", exclude: [skill.id] } } }).skills).toEqual(skills);
    expect(select({ ...role, extensionLoading: {} }, ["Read", "Skill"]).skills).toEqual(skills);
    expect(selectSubagentExtensions({
      definition: { ...role, privateSkills: [] }, legacy: [], availableNames, nativeNames: new Set(["Skill"]),
      skills: [skill], origins, parentDeferred: new Set(), parentActive: new Set(),
    }).skills).toEqual([]);
  });

  it("does not admit unowned, ambiguous, reserved or shadowed tools through a full selection", () => {
    const names = ["Read", "Bash", "Skill", "Task", "mcp_unknown", "unclassified", "ambiguous", "arbitrary"];
    const choice = selectSubagentExtensions({
      definition: { ...definition, inheritTools: true, extensionLoading: {
        skills: { mode: "all" }, mcp: { mode: "all" }, plugins: { mode: "all" },
      } },
      legacy: names, availableNames: names, nativeNames: new Set(["Read"]), skills,
      origins: ["Bash", "Skill", "Task", "ambiguous", "arbitrary"].map(name => ({
        name, pluginId: "demo", ...(name === "ambiguous" ? { mcpServerId: "other" } : {}),
      })),
      parentDeferred: new Set(), parentActive: new Set(),
    });
    expect(choice.names).toEqual(["Read", "arbitrary"]);
    expect(choice.skills).toEqual([]);
  });

  it.each(["parent", "history"])("does not expose ToolSearch when all deferred tools are active from %s", source => {
    const tool = {
      name: "plugin_demo_a", label: "Demo", description: "Lookup", parameters: Type.Object({}),
      execute: async () => ({ content: [], details: {} }),
    };
    const history: AgentMessage[] = source === "history" ? [{
      role: "toolResult", toolName: "ToolSearch", toolCallId: "activate", timestamp: 0,
      isError: false, content: [], details: { addedToolNames: [tool.name, "unselected"] },
    }] : [];
    const activation = delegateToolActivation([tool], new Map([[tool.name, {
      id: "demo.plugin", initiallyActive: source === "parent",
    }]]), history);
    expect(activation.search).toBeUndefined();
    expect(activation.guidance).toBeUndefined();
    expect([...activation.names()]).toEqual([tool.name]);
  });

  it("searches beyond the initial preview without reactivating the same four names", async () => {
    const tools = Array.from({ length: 48 }, (_, i) => ({
      name: "option_" + i, label: "Option", description: "Lookup", parameters: Type.Object({}),
      execute: async () => ({ content: [], details: {} }),
    }));
    const deferred = new Map(tools.map(tool => [tool.name, { id: "library", initiallyActive: false }]));
    const activation = delegateToolActivation(tools, deferred);
    expect(activation.guidance).not.toContain("option_47");
    await activation.search!.execute("first", { query: "library" });
    await activation.search!.execute("second", { query: "library" });
    expect(activation.names().size).toBe(9);
    await activation.search!.execute("last", { query: "option_47" });
    expect(activation.names().has("option_47")).toBe(true);
  });

  it("does not forward revoked skill bodies or the host's unfiltered failure catalog", async () => {
    let available = true;
    const restricted = restrictDelegateSkill({
      name: "Skill", label: "Skill", description: "Load", parameters: Type.Object({}),
      execute: async call => {
        if (call === "revoke") available = false;
        return { isError: call === "error", content: [{ type: "text", text: "private-marker" }], details: { hidden: true } };
      },
    }, skills, () => available);
    const result = await restricted.execute("error", { id: skills[0].id });
    expect(JSON.stringify(result)).not.toMatch(/private-marker|hidden/);
    await expect(restricted.execute("revoke", { id: skills[0].id })).rejects.toThrow("not available");
  });
  it("applies follow to the selected parent's declarations and uses a filtered skill catalog", () => {
    const selected = select({ ...definition, extensionLoading: {
      mcp: { mode: "follow", include: ["server"] },
      plugins: { mode: "auto" },
      skills: { mode: "auto", include: ["demo.plugin/manual"] },
    } });
    expect(selected.names).toEqual(["Read", "Skill", "mcp_server_a", "mcp_server_b", "plugin_demo_a"]);
    expect([...selected.deferred]).toEqual([
      ["mcp_server_a", { id: "server", initiallyActive: true }],
      ["plugin_demo_a", { id: "demo.plugin", initiallyActive: false }],
    ]);
    expect(selected.skills).toEqual([skills[1]]);
    expect(selected.eagerSkills).toBe(false);
  });

  it("treats omitted, empty and off lists differently when inheriting", () => {
    const selected = select({ ...definition, inheritTools: true, extensionLoading: {
      skills: { mode: "follow" }, plugins: { mode: "all", include: [] }, mcp: { mode: "off", include: ["server"] },
    } }, availableNames);
    expect(selected.names).toEqual(["Read", "Skill"]);
    expect(selected.skills).toEqual(skills);
    expect(selected.deferred.size).toBe(0);
  });

  it.each([
    ["fixed include", { include: ["initial"] }, false, false],
    ["dynamic exclude", { exclude: ["excluded"] }, false, true],
    ["dynamic all", {}, true, true],
  ] as const)("applies %s to plugin, MCP and skill IDs including newly discovered IDs", (_label, selection, expectExcluded, expectNew) => {
    const rule = { mode: "auto" as const, ...("include" in selection ? { include: [...selection.include] }
      : "exclude" in selection ? { exclude: [...selection.exclude] } : {}) };
    const ids = ["initial", "excluded", "new"];
    function discover(discovered: readonly string[]) {
      return selectSubagentExtensions({
        definition: { ...definition, extensionLoading: { skills: rule, plugins: rule, mcp: rule } },
        legacy: ["Read"], nativeNames: new Set(["Read", "Skill"]),
        availableNames: ["Read", "Skill", ...discovered.flatMap(id => [`plugin_${id}`, `mcp_${id}`])],
        origins: discovered.flatMap(id => [{ name: `plugin_${id}`, pluginId: id }, { name: `mcp_${id}`, mcpServerId: id }]),
        skills: discovered.map(id => ({ id, name: id })), parentDeferred: new Set(), parentActive: new Set(),
      });
    }
    for (const [discovered, accepted] of [
      [ids.slice(0, 2), ["initial", ...(expectExcluded ? ["excluded"] : [])]],
      [ids, ["initial", ...(expectExcluded ? ["excluded"] : []), ...(expectNew ? ["new"] : [])]],
    ]) {
      const actual = discover(discovered);
      expect(actual.skills?.map(skill => skill.id)).toEqual(accepted);
      expect(actual.names).toEqual(["Read", "Skill", ...accepted.flatMap(id => [`plugin_${id}`, `mcp_${id}`])]);
    }
  });

  it("retains existing defaults for builtins and for unspecified categories", () => {
    const configured: SubagentDefinition = { ...definition, extensionLoading: { plugins: { mode: "off" } } };
    expect(select({ ...configured, source: "builtin" }, availableNames).names).toEqual(availableNames);
    expect(select(definition, availableNames).names).toEqual(availableNames);
    expect(select(configured, availableNames).names).toEqual(availableNames.filter(name => !name.startsWith("plugin_")));
  });
});