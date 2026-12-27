import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import {
  isSubagentAssignableTool, SUBAGENT_ASSIGNABLE_TOOLS, SUBAGENT_INHERIT_DENY_TOOLS,
  type SubagentDefinition, type SubagentExtensionLoading, type TrustedExtensionLoadReport, type TrustedExtensionSpec,
} from "@pi-desktop/shared";
import { Type } from "typebox";
import { SKILL_TOOL_NAME } from "./plugin-skills-prompt.js";
import type { PluginSkillDef } from "./plugin-skills.js";

const SKILL = SKILL_TOOL_NAME;
const SEARCH = "ToolSearch";
const MAX_CATALOG_TOOLS = 40;

type ToolCategory = "plugins" | "mcp";
type Rule = NonNullable<SubagentExtensionLoading[keyof SubagentExtensionLoading]>;
export type ExtensionToolOrigin = {
  name: string;
  pluginId?: string;
  mcpServerId?: string;
  /** Stable across wrapper rebuilds, not across replacement registrations. */
  registration?: object;
};

/** Trusted extensions may choose arbitrary tool names. Bind them to the
 * loaded plugin, never to a guessed prefix or the extension's file path. */
export function trustedToolOrigins(
  specs: readonly TrustedExtensionSpec[], reports: readonly TrustedExtensionLoadReport[],
): Map<string, ExtensionToolOrigin> {
  const owners = new Map(specs.map(spec => [spec.id, spec]));
  const result = new Map<string, ExtensionToolOrigin>();
  for (const report of reports) {
    const spec = owners.get(report.extensionId);
    if (report.state !== "loaded" || spec?.source !== "plugin" || !spec.pluginId) continue;
    for (const name of report.toolNames) {
      result.set(name, { name, pluginId: spec.pluginId, registration: spec });
    }
  }
  return result;
}

function admits(rule: Rule | undefined, id: string, inherited: boolean): boolean {
  if (!rule) return inherited;
  return rule.mode !== "off" && (!rule.include || rule.include.includes(id));
}

export function selectSubagentExtensions(options: {
  definition: SubagentDefinition;
  legacy: readonly string[];
  availableNames: readonly string[];
  nativeNames: ReadonlySet<string>;
  origins: readonly ExtensionToolOrigin[];
  skills: readonly PluginSkillDef[];
  parentDeferred: ReadonlySet<string>;
  parentActive: ReadonlySet<string>;
}) {
  const { definition, nativeNames } = options;
  const loading = definition.source === "user" ? definition.extensionLoading : undefined;
  const deferred = new Map<string, { id: string; initiallyActive: boolean }>();
  const selected = new Map<string, string>();
  if (!loading) return { names: [...options.legacy], skills: undefined, eagerSkills: false, deferred, selected };

  const legacy = new Set(options.legacy);
  const available = new Set(options.availableNames);
  const names = new Set<string>();
  const base = definition.inheritTools && !definition.tools.length ? SUBAGENT_ASSIGNABLE_TOOLS : definition.tools;
  for (const name of base) {
    if (isSubagentAssignableTool(name) && nativeNames.has(name) && available.has(name) && legacy.has(name)) names.add(name);
  }
  const skills: PluginSkillDef[] = [];
  if (nativeNames.has(SKILL) && available.has(SKILL)) {
    const seen = new Set<string>();
    for (const skill of options.skills) {
      if (!skill.id || seen.has(skill.id) || /^(mode|expert):/.test(skill.id)) continue;
      if (!admits(loading.skills, skill.id, legacy.has(SKILL))) continue;
      seen.add(skill.id);
      skills.push(skill);
    }
    if (skills.length) names.add(SKILL);
  }
  const origins = new Map(options.origins.map(origin => [origin.name, origin]));
  for (const name of available) {
    const source = origins.get(name);
    if (!source || nativeNames.has(name) || isSubagentAssignableTool(name) || name === SKILL ||
        SUBAGENT_INHERIT_DENY_TOOLS.includes(name) || Boolean(source.mcpServerId) === Boolean(source.pluginId)) continue;
    const category: ToolCategory = source.mcpServerId ? "mcp" : "plugins";
    const id = source.mcpServerId || source.pluginId;
    const rule = loading[category];
    if (!id || !admits(rule, id, legacy.has(name))) continue;
    names.add(name);
    selected.set(name, category + ":" + id);
    if (rule?.mode === "auto" || (rule?.mode === "follow" && options.parentDeferred.has(name))) {
      deferred.set(name, { id, initiallyActive: rule.mode === "follow" && options.parentActive.has(name) });
    }
  }
  return { names: [...names], skills, eagerSkills: loading.skills?.mode === "all", deferred, selected };
}

/** One catalog per delegate, never the parent's ToolSearch closure. */
export function delegateToolActivation(
  tools: readonly AgentTool[],
  deferred: ReadonlyMap<string, { id?: string; initiallyActive: boolean }>,
  history: readonly AgentMessage[] = [],
) {
  const catalog = tools.filter(tool => deferred.has(tool.name));
  const eligible = new Set(catalog.map(tool => tool.name));
  const active = new Set(catalog.filter(tool => deferred.get(tool.name)?.initiallyActive).map(tool => tool.name));
  function activate(names: readonly unknown[]): string[] {
    const added: string[] = [];
    for (const name of names) {
      if (typeof name !== "string" || !eligible.has(name) || active.has(name)) continue;
      active.add(name);
      added.push(name);
    }
    return added;
  }
  for (const message of history) {
    if (message.role !== "toolResult" || message.isError || message.toolName !== SEARCH) continue;
    const details: unknown = message.details;
    if (details && typeof details === "object" && "addedToolNames" in details && Array.isArray(details.addedToolNames)) {
      activate(details.addedToolNames);
    }
  }
  const names = () => new Set(tools.filter(tool => !eligible.has(tool.name) || active.has(tool.name)).map(tool => tool.name));
  if (!catalog.length) return { names, search: undefined, guidance: undefined };
  const pending = catalog.filter(tool => !active.has(tool.name));
  const preview = pending.slice(0, MAX_CATALOG_TOOLS).map(tool =>
    `- ${tool.name}: ${tool.description.replace(/\s+/gu, " ").slice(0, 140)}`,
  );
  if (pending.length > preview.length) preview.push(`- ${pending.length - preview.length} more; search by source name or capability.`);
  const search: AgentTool = {
    name: SEARCH,
    label: "Tool Search",
    description: "Find and activate this delegate's on-demand tools. Activation takes effect on the next model turn and does not bypass approval.",
    parameters: Type.Object({ query: Type.String({ description: "Exact tool name, source id, or short capability description." }) }),
    executionMode: "sequential",
    execute: async (_id, params) => {
      const query = params && typeof params === "object" && "query" in params ? params.query : undefined;
      const phrase = typeof query === "string" ? query.trim().toLowerCase() : "";
      const terms = phrase.split(/[\s,;|/]+/u).filter(Boolean);
      const exact = catalog.find(tool => tool.name.toLowerCase() === phrase);
      const matches = exact ? [exact.name] : catalog.map(tool => {
        const id = deferred.get(tool.name)?.id?.toLowerCase() ?? "";
        const name = tool.name.toLowerCase();
        const description = tool.description.toLowerCase();
        const score = !phrase ? 0 : (id === phrase ? 2_000 : 0) + terms.reduce((total, term) =>
          total + (name.includes(term) ? 300 : 0) + (id.includes(term) ? 100 : 0) + (description.includes(term) ? 25 : 0), 0);
        return { name: tool.name, score };
      }).filter(item => item.score > 0)
        .sort((a, b) => Number(active.has(a.name)) - Number(active.has(b.name)) || b.score - a.score)
        .slice(0, 4).map(item => item.name);
      const addedToolNames = activate(matches);
      const text = addedToolNames.length ? `Activated on-demand tools: ${addedToolNames.join(", ")}. They are available on the next model turn.`
        : matches.length ? `These tools are already active: ${matches.join(", ")}.` : "No matching on-demand tool.";
      return { content: [{ type: "text", text }], details: { addedToolNames } };
    },
  };
  return { names: () => new Set([...names(), SEARCH]), search, guidance: `On-demand tools (use ToolSearch before calling an inactive tool):\n${preview.join("\n")}` };
}

export function restrictDelegateSkill(tool: AgentTool, skills: readonly PluginSkillDef[], stillAvailable: (id: string) => boolean): AgentTool {
  const ids = new Set(skills.map(skill => skill.id));
  return {
    ...tool,
    execute: async (callId, params, signal, update) => {
      const id = params && typeof params === "object" && "id" in params && typeof params.id === "string" ? params.id.trim() : "";
      if (!ids.has(id) || !stillAvailable(id)) throw new Error("Skill is not available to this delegate. Use an id from its Skills section.");
      const result = await tool.execute(callId, { id }, signal, update);
      signal?.throwIfAborted();
      if (!stillAvailable(id)) throw new Error("Skill is not available to this delegate.");
      // A failed host lookup can return the session-wide list; a restricted
      // delegate must not see unselected IDs in tool details or text.
      if ("isError" in result && result.isError === true) {
        return { ...result, content: [{ type: "text", text: `Skill '${id}' could not be loaded.` }], details: undefined };
      }
      return result;
    },
  };
}

export async function loadDelegateSkillGuidance(options: {
  skills: readonly PluginSkillDef[];
  load: (id: string) => ReturnType<AgentTool["execute"]>;
  signal: AbortSignal;
}): Promise<string | undefined> {
  if (!options.skills.length) return undefined;
  const sections: string[] = [];
  for (const skill of options.skills) {
    options.signal.throwIfAborted();
    const result = await options.load(skill.id);
    const text = result.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    sections.push([`## ${skill.id} — ${skill.name}`, skill.description, text || "Skill could not be loaded."].filter(Boolean).join("\n"));
  }
  return ["# Skills (preloaded)", ...sections].join("\n\n");
}
