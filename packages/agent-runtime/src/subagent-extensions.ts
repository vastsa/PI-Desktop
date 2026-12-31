import { randomUUID } from "node:crypto";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import {
  isSubagentAssignableTool, isSubagentExtensionSelected, resolveSubagentToolNames, SUBAGENT_ASSIGNABLE_TOOLS, SUBAGENT_INHERIT_DENY_TOOLS,
  SUBAGENT_SKILL_PREFIX,
  type SubagentDefinition, type SubagentExtensionLoading, type TrustedExtensionLoadReport, type TrustedExtensionSpec,
} from "@pi-desktop/shared";
import { Type } from "typebox";
import { delegationPolicyHash, selectDelegationTools } from "./delegation-policy.js";
import type { RuntimeExpertConfig } from "./expert-finish-gate.js";
import { expertRoleSkillGuidance, filterNonExpertToolNames } from "./expert-runtime-bridge.js";
import { pluginSkillsPrompt, SKILL_TOOL_NAME } from "./plugin-skills-prompt.js";
import type { PluginSkillDef } from "./plugin-skills.js";
import type { ProjectInstructions } from "./project-instructions.js";
import { projectInstructionsPrompt } from "./project-instructions-prompt.js";
import { composeSubagentSystemPrompt } from "./subagent.js";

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

/** Only the registry can bind a private skill to a user role. A bundled role
 * with the same name must not inherit that binding. */
export function ownedSubagentSkills(role: SubagentDefinition) {
  return role.source === "user" && !role.modeOwner && role.extensionLoading?.skills
    ? role.privateSkills?.filter(skill => skill.id.startsWith(SUBAGENT_SKILL_PREFIX)) ?? [] : [];
}

/** Build the same guarded executor for a private-only catalog without adding
 * Skill to the parent's prompt, ToolSearch or PTC controls. */
export function withDelegateSkillExecutor(
  tools: AgentTool[], skill: AgentTool | undefined, roles: readonly SubagentDefinition[],
): AgentTool[] {
  return skill && !tools.includes(skill) && roles.some(role => ownedSubagentSkills(role).length)
    ? [...tools, skill] : tools;
}

function admits(rule: Rule | undefined, id: string, inherited: boolean): boolean {
  if (!rule) return inherited;
  return rule.mode !== "off" && isSubagentExtensionSelected(rule, id);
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
      if (!skill.id || seen.has(skill.id) || /^(mode|expert):/.test(skill.id) || skill.id.startsWith(SUBAGENT_SKILL_PREFIX)) continue;
      if (!admits(loading.skills, skill.id, legacy.has(SKILL))) continue;
      seen.add(skill.id);
      skills.push(skill);
    }
    for (const skill of ownedSubagentSkills(definition)) {
      if (seen.has(skill.id) || !admits(loading.skills, skill.id, false)) continue;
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

type ExtensionSelection = ReturnType<typeof selectSubagentExtensions>;

export function selectDelegateTools(options: {
  definition: SubagentDefinition;
  catalog: ReadonlyMap<string, AgentTool>;
  builtins: WeakSet<AgentTool>;
  catalogSkill?: AgentTool;
  origins: WeakMap<AgentTool, ExtensionToolOrigin>;
  expert?: RuntimeExpertConfig;
  allowed: (name: string) => boolean;
  skills: readonly PluginSkillDef[];
  parentDeferred: ReadonlySet<string>;
  parentActive: ReadonlySet<string>;
  writeScope?: string[];
  scopedWritesSupported: boolean;
}) {
  const { definition, builtins, allowed, expert } = options;
  // Do not publish a new Skill tool to the session for a private-only catalog.
  const catalog = options.catalogSkill && !options.catalog.has(SKILL) && ownedSubagentSkills(definition).length
    ? new Map(options.catalog).set(SKILL, options.catalogSkill) : options.catalog;
  const parentNames = filterNonExpertToolNames([...catalog.keys()], expert);
  const nativeNames = new Set<string>();
  const origins: ExtensionToolOrigin[] = [];
  if (definition.source === "user" && definition.extensionLoading) {
    for (const [name, tool] of catalog) {
      if (builtins.has(tool) || tool === options.catalogSkill) nativeNames.add(name);
      const source = options.origins.get(tool);
      if (source) origins.push(source);
    }
  }
  const extensions = selectSubagentExtensions({
    definition, availableNames: parentNames.filter(allowed),
    legacy: resolveSubagentToolNames(definition, parentNames).filter(allowed),
    nativeNames, origins, skills: options.skills, parentDeferred: options.parentDeferred, parentActive: options.parentActive,
  });
  // Hash admission, not transient activation inherited from the parent or
  // restored from a child tool result.
  const extensionPolicy = extensions.skills === undefined ? undefined : delegationPolicyHash([
    extensions.skills.map(skill => skill.id), [...extensions.selected], [...extensions.deferred.keys()],
  ]);
  return { ...selectDelegationTools({ ...options, catalog, names: extensions.names }), extensions, extensionPolicy };
}

export function delegateToolPolicy(
  selection: ReturnType<typeof selectDelegateTools>,
  builtins: WeakSet<AgentTool>,
  legacyTools: () => AgentTool[],
) {
  const { tools, extensions, extensionPolicy } = selection;
  // The custom picker does not offer expert-private tools or skills.
  const delegateTools = extensionPolicy === undefined ? legacyTools() : tools;
  const toolNames = delegateTools.map(tool => tool.name);
  // This is the persisted grant, including potential discovery, not the
  // first model request's active tools. Keep it stable across activation.
  if (delegateTools.some(tool => extensions.deferred.has(tool.name))) toolNames.push(SEARCH);
  const toolHash = delegationPolicyHash([
    ...delegateTools.map(tool => [tool.name, builtins.has(tool), tool.parameters]),
    ...(extensionPolicy ? [extensionPolicy] : []),
  ]);
  return { delegateTools, toolNames, toolHash };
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
  const pending = catalog.filter(tool => !active.has(tool.name));
  if (!pending.length) return { names, search: undefined, guidance: undefined };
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

function delegateGuidance(options: {
  baseToolNames: readonly string[];
  instructions: ProjectInstructions | null;
  legacySkills: () => readonly PluginSkillDef[];
  skillsGuidance: string | null | undefined;
  shellGuidance: () => string;
  scratchGuidance?: string;
}): string[] {
  const { skillsGuidance } = options;
  const tools = new Set(options.baseToolNames);
  const blocks: string[] = [];
  if (skillsGuidance !== undefined) {
    if (tools.has("Read")) blocks.push("Read an existing regular file using offset and limit; never pass a directory.");
    if (tools.has("Grep")) blocks.push("Scope Grep to a file or directory; limit results with headLimit.");
    if (tools.has("Glob")) blocks.push("Scope Glob to a directory and limit the number of matches.");
    if (tools.has("Edit")) blocks.push("Use Edit for a small unique replacement. Refresh stale anchors before retrying.");
    if (tools.has("Write")) blocks.push("Use Write for new files or intentional whole-file rewrites only.");
  } else {
    if (tools.has("Read") || tools.has("Grep") || tools.has("Glob")) {
      blocks.push(
        "Searching and reading: prefer Read, Grep, and Glob over shell text utilities. Read accepts only an existing regular text file, never a directory. If a file name is uncertain or a directory must be listed, use Glob when it is available; otherwise use a bounded available search or listing tool instead of guessing a file name or reading the directory. Scope every call — Grep takes a file-or-directory `path` plus `include`, `outputMode`, and `headLimit`; Glob takes a directory `path` and `limit`; Read takes `offset` and `limit` and always reports `totalLines`; use Grep to locate content in large files before reading a targeted range. Use `outputMode: \"filesWithMatches\"` or `\"count\"` when contents are not needed. Grep uses the system's `rg` when installed and an in-process searcher otherwise — call Grep rather than shelling out to `rg`. Your context is finite too: an unscoped search over the whole workspace costs the tokens you need to finish.",
      );
    }
    if (tools.has("Edit") || tools.has("Write")) {
      blocks.push(
        "Editing: use Edit for one small unique replacement and Write for a coherent whole-file rewrite. Treat a failed edit as stale content — Read the file once, regenerate the change, and if it fails again report the exact mismatch instead of looping. Never write a file the task did not ask you to change; another agent may be working in the same tree.",
      );
    }
  }
  if (tools.has("Bash")) blocks.push(options.shellGuidance());
  if (options.scratchGuidance && (tools.has("Bash") || tools.has("Write"))) blocks.push(options.scratchGuidance);
  const skillPrompt = skillsGuidance === undefined && tools.has(SKILL)
    ? pluginSkillsPrompt(options.legacySkills().filter(skill => !skill.id.startsWith("expert:"))) : skillsGuidance;
  if (skillPrompt) blocks.push(skillPrompt);
  const projectPrompt = projectInstructionsPrompt(options.instructions ?? undefined);
  if (projectPrompt) blocks.push(projectPrompt);
  return blocks;
}

/** Build the delegate-local tool declarations and prompt before the run starts. */
export function prepareDelegateRun(options: {
  definition: SubagentDefinition;
  baseTools: readonly AgentTool[];
  delegateTools: readonly AgentTool[];
  extensions: ExtensionSelection;
  expert?: RuntimeExpertConfig;
  initialMessages?: readonly AgentMessage[];
  writeScope?: string[];
  origins: WeakMap<AgentTool, ExtensionToolOrigin>;
  getCatalogTool: (name: string) => AgentTool | undefined;
  canUseTool: (name: string) => boolean;
  isSkillAvailable: (id: string) => boolean;
  currentInstructions: () => ProjectInstructions | undefined;
  legacySkills: () => readonly PluginSkillDef[];
  shellGuidance: () => string;
  scratchGuidance?: string;
  scopeTools: (tools: AgentTool[]) => AgentTool[];
  releaseToolCall: (id: string) => void;
}) {
  const { definition, delegateTools, extensions, writeScope } = options;
  const baseToolNames = options.baseTools.map(tool => tool.name);
  const skills = extensions.skills === undefined ? undefined : baseToolNames.includes(SKILL) ? extensions.skills : [];
  const roleSkillNote = skills === undefined ? expertRoleSkillGuidance(options.expert, definition.name) : undefined;
  let skillsGuidance = skills === undefined ? undefined : pluginSkillsPrompt(skills) ?? null;
  const activation = delegateToolActivation(delegateTools, extensions.deferred, options.initialMessages);
  const prompt = (instructions: ProjectInstructions | null = options.currentInstructions() ?? null) => composeSubagentSystemPrompt({
    definition,
    guidance: [
      ...(activation.guidance ? [activation.guidance] : []),
      ...delegateGuidance({ ...options, baseToolNames, instructions, skillsGuidance }),
      ...(roleSkillNote ? [roleSkillNote] : []),
    ],
    toolNames: activation.search ? [...activation.names()] : delegateTools.map(tool => tool.name),
    writeScope,
  });
  const restrictedTools = delegateTools.map(tool => {
    if (skills && tool.name === SKILL) return restrictDelegateSkill(tool, skills, options.isSkillAvailable);
    if (!extensions.selected.has(tool.name)) return tool;
    return { ...tool, execute: async (...args: Parameters<AgentTool["execute"]>) => {
      // An already spawned delegate cannot dispatch a replacement registration.
      const current = options.getCatalogTool(tool.name);
      const registration = options.origins.get(tool)?.registration;
      if (!options.canUseTool(tool.name) || !current || !registration || options.origins.get(current)?.registration !== registration) {
        throw new Error("Extension tool registration changed. Start a new delegation.");
      }
      if (extensions.deferred.has(tool.name) && !activation.names().has(tool.name)) {
        throw new Error("Activate the tool with ToolSearch before using it.");
      }
      return tool.execute(...args);
    } };
  });
  if (activation.search) restrictedTools.push(activation.search);
  const tools = options.scopeTools(restrictedTools);
  const eagerSkillTool = extensions.eagerSkills ? tools.find(tool => tool.name === SKILL) : undefined;
  const prepareSystemPrompt = eagerSkillTool && skills?.length ? async (signal: AbortSignal) => {
    skillsGuidance = await loadDelegateSkillGuidance({
      skills, signal,
      load: async id => {
        const callId = randomUUID();
        try { return await eagerSkillTool.execute(callId, { id }, signal); }
        finally { options.releaseToolCall(callId); }
      },
    }) ?? null;
    return prompt();
  } : undefined;
  return {
    prompt, tools,
    ...(activation.search ? { activeToolNames: activation.names } : {}),
    ...(prepareSystemPrompt ? { prepareSystemPrompt } : {}),
  };
}
