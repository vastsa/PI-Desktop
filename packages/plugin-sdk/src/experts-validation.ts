/**
 * Structural and security manifest validation for `contributes.experts`.
 * Kept in a dedicated module alongside `experts.ts` type/constant contracts.
 */
import { validateMcpServer } from "./mcp-config.js";
import {
  EXPERT_AVATAR_EXTENSION_PATTERN,
  EXPERT_BASE_MODES,
  EXPERT_CHECK_SURFACES,
  EXPERT_ID_PATTERN,
  EXPERT_IDENTIFIER_PATTERN,
  EXPERT_VERSION_PATTERN,
  MAX_CHECKS_PER_EXPERT_VERSION,
  MAX_EXPERTS_PER_PLUGIN,
  MAX_PRIVATE_MCP_PER_EXPERT_VERSION,
  MAX_PRIVATE_TOOLS_PER_EXPERT_VERSION,
  MAX_SUBAGENTS_PER_EXPERT_VERSION,
  MAX_VERSIONS_PER_EXPERT,
  type ExpertBaseMode,
  type PluginExpertContrib,
  type PluginExpertRoleGrant,
  type PluginExpertVersionContrib,
} from "./experts.js";

/** Prototype-pollution keys forbidden in all Expert identifier and record-key positions. */
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value.includes("\0")) return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("\\")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false;
  return !trimmed.split(/[\\/]/).some((segment) => segment === "..");
}

function isSafeIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    EXPERT_IDENTIFIER_PATTERN.test(value) &&
    !FORBIDDEN_KEYS.has(value)
  );
}

function normalizePrivateToolWireSuffix(toolName: string): string {
  return toolName.replace(/[^A-Za-z0-9_]/g, "_");
}

/**
 * Returns `true` when `value` is a safe plugin-relative path ending with a
 * supported Expert avatar image extension.
 */
export function isValidExpertAvatarPath(value: unknown): value is string {
  return isSafeRelativePath(value) && EXPERT_AVATAR_EXTENSION_PATTERN.test(value.trim());
}

function validateRoleGrant(
  roleName: string,
  grant: unknown,
  privateToolNames: Set<string>,
  privateMcpIds: Set<string>,
  skillSet: Set<string>,
  prefix: string,
): string | undefined {
  if (!grant || typeof grant !== "object" || Array.isArray(grant)) {
    return `${prefix}.roles.${roleName} must be an object`;
  }
  const g = grant as PluginExpertRoleGrant;
  if (g.tools !== undefined) {
    if (!Array.isArray(g.tools)) return `${prefix}.roles.${roleName}.tools must be an array`;
    for (const tool of g.tools) {
      if (typeof tool !== "string" || !privateToolNames.has(tool)) {
        return `${prefix}.roles.${roleName}.tools references undeclared private tool "${String(tool)}"`;
      }
    }
  }
  if (g.mcp !== undefined) {
    if (!Array.isArray(g.mcp)) return `${prefix}.roles.${roleName}.mcp must be an array`;
    for (const mcpId of g.mcp) {
      if (typeof mcpId !== "string" || !privateMcpIds.has(mcpId)) {
        return `${prefix}.roles.${roleName}.mcp references undeclared private MCP "${String(mcpId)}"`;
      }
    }
  }
  if (g.skills !== undefined) {
    if (!Array.isArray(g.skills)) return `${prefix}.roles.${roleName}.skills must be an array`;
    for (const skill of g.skills) {
      if (typeof skill !== "string" || !skillSet.has(skill)) {
        return `${prefix}.roles.${roleName}.skills references undeclared private skill "${String(skill)}"`;
      }
    }
  }
  return undefined;
}

function validateVersionContrib(
  expertId: string,
  versionKey: string,
  raw: unknown,
): string | undefined {
  const prefix = `contributes.experts["${expertId}"].versions["${versionKey}"]`;
  if (FORBIDDEN_KEYS.has(versionKey) || !EXPERT_VERSION_PATTERN.test(versionKey)) {
    return `${prefix} has invalid version key "${versionKey}"`;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return `${prefix} must be an object`;
  }
  const v = raw as PluginExpertVersionContrib;
  if (v.entry !== undefined && !isSafeRelativePath(v.entry)) {
    return `${prefix}.entry must be a safe relative path`;
  }
  if (v.promptFile !== undefined && !isSafeRelativePath(v.promptFile)) {
    return `${prefix}.promptFile must be a safe relative path`;
  }
  if (v.prompt !== undefined && typeof v.prompt !== "string") {
    return `${prefix}.prompt must be a string`;
  }
  if (v.baseModes !== undefined) {
    if (!v.baseModes || typeof v.baseModes !== "object" || Array.isArray(v.baseModes)) {
      return `${prefix}.baseModes must be an object`;
    }
    const allowed = v.baseModes.allowed;
    if (allowed !== undefined) {
      if (!Array.isArray(allowed) || allowed.length === 0) {
        return `${prefix}.baseModes.allowed must be a non-empty array`;
      }
      for (const mode of allowed) {
        if (!(EXPERT_BASE_MODES as readonly string[]).includes(mode)) {
          return `${prefix}.baseModes.allowed contains unsupported base mode "${String(mode)}"`;
        }
      }
    }
    if (v.baseModes.preferred !== undefined) {
      const effectiveAllowed: readonly ExpertBaseMode[] = allowed ?? EXPERT_BASE_MODES;
      if (!effectiveAllowed.includes(v.baseModes.preferred)) {
        return `${prefix}.baseModes.preferred must be included in baseModes.allowed`;
      }
    }
  }

  const privateToolNames = new Set<string>();
  const normalizedToolNames = new Map<string, string>();
  if (v.privateTools !== undefined) {
    if (!Array.isArray(v.privateTools)) return `${prefix}.privateTools must be an array`;
    if (v.privateTools.length > MAX_PRIVATE_TOOLS_PER_EXPERT_VERSION) {
      return `${prefix}.privateTools exceeds limit of ${MAX_PRIVATE_TOOLS_PER_EXPERT_VERSION}`;
    }
    for (const tool of v.privateTools) {
      if (!tool || typeof tool !== "object" || Array.isArray(tool) || typeof tool.name !== "string" || !tool.name.trim()) {
        return `${prefix}.privateTools entries require a non-empty name`;
      }
      if (!isSafeIdentifier(tool.name)) {
        return `${prefix}.privateTools["${tool.name}"] has invalid tool identifier`;
      }
      if (typeof tool.description !== "string" || !tool.description.trim()) {
        return `${prefix}.privateTools["${tool.name}"] requires a description`;
      }
      if (
        tool.risk !== undefined &&
        tool.risk !== "low" &&
        tool.risk !== "medium" &&
        tool.risk !== "high"
      ) {
        return `${prefix}.privateTools["${tool.name}"].risk must be "low", "medium", or "high"`;
      }
      if (tool.planSafeActions !== undefined) {
        if (!Array.isArray(tool.planSafeActions)) {
          return `${prefix}.privateTools["${tool.name}"].planSafeActions must be an array`;
        }
        for (const action of tool.planSafeActions) {
          if (typeof action !== "string" || !action.trim()) {
            return `${prefix}.privateTools["${tool.name}"].planSafeActions entries must be non-empty strings`;
          }
        }
      }
      if (
        tool.schema !== undefined &&
        (!tool.schema || typeof tool.schema !== "object" || Array.isArray(tool.schema))
      ) {
        return `${prefix}.privateTools["${tool.name}"].schema must be an object`;
      }
      if (privateToolNames.has(tool.name)) {
        return `${prefix}.privateTools contains duplicate tool "${tool.name}"`;
      }
      const wireSuffix = normalizePrivateToolWireSuffix(tool.name);
      const existing = normalizedToolNames.get(wireSuffix);
      if (existing !== undefined) {
        return `${prefix}.privateTools contains colliding wire tool name "${tool.name}" (collides with "${existing}")`;
      }
      privateToolNames.add(tool.name);
      normalizedToolNames.set(wireSuffix, tool.name);
    }
  }

  const privateMcpIds = new Set<string>();
  const normalizedMcpIds = new Map<string, string>();
  if (v.privateMcpServers !== undefined) {
    if (!Array.isArray(v.privateMcpServers)) return `${prefix}.privateMcpServers must be an array`;
    if (v.privateMcpServers.length > MAX_PRIVATE_MCP_PER_EXPERT_VERSION) {
      return `${prefix}.privateMcpServers exceeds limit of ${MAX_PRIVATE_MCP_PER_EXPERT_VERSION}`;
    }
    for (const mcp of v.privateMcpServers) {
      const result = validateMcpServer(mcp);
      if (!result.ok) {
        return `${prefix}.privateMcpServers: ${result.error}`;
      }
      const server = result.server;
      if (FORBIDDEN_KEYS.has(server.id)) {
        return `${prefix}.privateMcpServers["${server.id}"] uses a forbidden identifier`;
      }
      if (server.label !== undefined && (typeof server.label !== "string" || !server.label.trim())) {
        return `${prefix}.privateMcpServers["${server.id}"].label must be a non-empty string`;
      }
      if (server.transport === "stdio") {
        if (server.command?.includes("\0") || server.args?.some((arg) => arg.includes("\0"))) {
          return `${prefix}.privateMcpServers["${server.id}"] must not contain NUL bytes`;
        }
      } else if (server.url) {
        if (server.url.includes("\0")) {
          return `${prefix}.privateMcpServers["${server.id}"] must not contain NUL bytes`;
        }
        const parsed = new URL(server.url);
        if (parsed.username || parsed.password) {
          return `${prefix}.privateMcpServers["${server.id}"] url must not contain embedded credentials`;
        }
      }
      if (privateMcpIds.has(server.id)) {
        return `${prefix}.privateMcpServers contains duplicate id "${server.id}"`;
      }
      const normalizedId = normalizePrivateToolWireSuffix(server.id);
      const existingId = normalizedMcpIds.get(normalizedId);
      if (existingId !== undefined) {
        return `${prefix}.privateMcpServers contains colliding server id "${server.id}" (collides with "${existingId}")`;
      }
      privateMcpIds.add(server.id);
      normalizedMcpIds.set(normalizedId, server.id);
    }
  }

  const skillSet = new Set<string>();
  if (v.skills !== undefined) {
    if (!Array.isArray(v.skills)) return `${prefix}.skills must be an array`;
    for (const skill of v.skills) {
      if (!isSafeRelativePath(skill)) {
        return `${prefix}.skills entry "${String(skill)}" must be a safe relative path`;
      }
      skillSet.add(skill);
    }
  }

  const localSubagentNames = new Set<string>();
  if (v.subagents !== undefined) {
    if (!v.subagents || typeof v.subagents !== "object" || Array.isArray(v.subagents)) {
      return `${prefix}.subagents must be an object`;
    }
    if (
      v.subagents.inheritGlobal !== undefined &&
      typeof v.subagents.inheritGlobal !== "boolean"
    ) {
      return `${prefix}.subagents.inheritGlobal must be a boolean`;
    }
    const local = v.subagents.local ?? [];
    if (!Array.isArray(local)) return `${prefix}.subagents.local must be an array`;
    if (local.length > MAX_SUBAGENTS_PER_EXPERT_VERSION) {
      return `${prefix}.subagents.local exceeds limit of ${MAX_SUBAGENTS_PER_EXPERT_VERSION}`;
    }
    for (const role of local) {
      if (!role || typeof role !== "object" || Array.isArray(role) || typeof role.name !== "string" || !role.name.trim()) {
        return `${prefix}.subagents.local entries require a non-empty name`;
      }
      if (!isSafeIdentifier(role.name)) {
        return `${prefix}.subagents.local["${role.name}"] has invalid role identifier`;
      }
      if (role.name === "main") {
        return `${prefix}.subagents.local cannot use reserved role name "main"`;
      }
      if (typeof role.description !== "string" || !role.description.trim()) {
        return `${prefix}.subagents.local["${role.name}"] requires a non-empty description`;
      }
      if (localSubagentNames.has(role.name)) {
        return `${prefix}.subagents.local contains duplicate role "${role.name}"`;
      }
      if (role.prompt !== undefined && typeof role.prompt !== "string") {
        return `${prefix}.subagents.local["${role.name}"].prompt must be a string`;
      }
      if (role.promptFile !== undefined && !isSafeRelativePath(role.promptFile)) {
        return `${prefix}.subagents.local["${role.name}"].promptFile must be a safe relative path`;
      }
      if (role.builtinTools !== undefined) {
        if (!Array.isArray(role.builtinTools)) {
          return `${prefix}.subagents.local["${role.name}"].builtinTools must be an array`;
        }
        for (const builtinTool of role.builtinTools) {
          if (typeof builtinTool !== "string" || !builtinTool.trim()) {
            return `${prefix}.subagents.local["${role.name}"].builtinTools entries must be non-empty strings`;
          }
        }
      }
      if (role.model !== undefined && (typeof role.model !== "string" || !role.model.trim())) {
        return `${prefix}.subagents.local["${role.name}"].model must be a non-empty string`;
      }
      if (
        role.thinkingLevel !== undefined &&
        (typeof role.thinkingLevel !== "string" || !role.thinkingLevel.trim())
      ) {
        return `${prefix}.subagents.local["${role.name}"].thinkingLevel must be a non-empty string`;
      }
      const inlineGrantErr = validateRoleGrant(
        role.name,
        {
          ...(role.tools !== undefined ? { tools: role.tools } : {}),
          ...(role.mcp !== undefined ? { mcp: role.mcp } : {}),
          ...(role.skills !== undefined ? { skills: role.skills } : {}),
        },
        privateToolNames,
        privateMcpIds,
        skillSet,
        `${prefix}.subagents.local`,
      );
      if (inlineGrantErr) return inlineGrantErr;
      localSubagentNames.add(role.name);
    }
  }

  if (v.roles !== undefined) {
    if (!v.roles || typeof v.roles !== "object" || Array.isArray(v.roles)) {
      return `${prefix}.roles must be an object`;
    }
    for (const roleName of Object.keys(v.roles)) {
      if (!isSafeIdentifier(roleName)) {
        return `${prefix}.roles contains invalid role key "${roleName}"`;
      }
      if (roleName !== "main" && !localSubagentNames.has(roleName)) {
        return `${prefix}.roles references unknown role "${roleName}"`;
      }
      const grant = (v.roles as Record<string, unknown>)[roleName];
      const err = validateRoleGrant(
        roleName,
        grant,
        privateToolNames,
        privateMcpIds,
        skillSet,
        prefix,
      );
      if (err) return err;
    }
  }

  if (v.checks !== undefined) {
    if (!Array.isArray(v.checks)) return `${prefix}.checks must be an array`;
    if (v.checks.length > MAX_CHECKS_PER_EXPERT_VERSION) {
      return `${prefix}.checks exceeds limit of ${MAX_CHECKS_PER_EXPERT_VERSION}`;
    }
    const checkIds = new Set<string>();
    for (const check of v.checks) {
      if (!check || typeof check !== "object" || Array.isArray(check) || typeof check.id !== "string" || !check.id.trim()) {
        return `${prefix}.checks entries require a non-empty id`;
      }
      if (!isSafeIdentifier(check.id)) {
        return `${prefix}.checks["${check.id}"] has invalid check identifier`;
      }
      if (checkIds.has(check.id)) {
        return `${prefix}.checks contains duplicate id "${check.id}"`;
      }
      checkIds.add(check.id);
      if (!Array.isArray(check.appliesTo) || check.appliesTo.length === 0) {
        return `${prefix}.checks["${check.id}"].appliesTo must be a non-empty array`;
      }
      for (const surface of check.appliesTo) {
        if (!(EXPERT_CHECK_SURFACES as readonly string[]).includes(surface)) {
          return `${prefix}.checks["${check.id}"].appliesTo contains invalid surface "${String(surface)}"`;
        }
      }
      if (check.required !== undefined && typeof check.required !== "boolean") {
        return `${prefix}.checks["${check.id}"].required must be a boolean`;
      }
      if (
        check.timeoutMs !== undefined &&
        (typeof check.timeoutMs !== "number" ||
          !Number.isFinite(check.timeoutMs) ||
          check.timeoutMs <= 0)
      ) {
        return `${prefix}.checks["${check.id}"].timeoutMs must be a positive finite number`;
      }
    }
  }

  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateExpertTranslation(value: unknown, path: string): string | undefined {
  if (!isRecord(value)) return `${path} must be an object`;
  for (const [key, text] of Object.entries(value)) {
    if (key !== "label" && key !== "description") return `${path} has unknown field "${key}"`;
    if (typeof text !== "string") return `${path}.${key} must be a string`;
  }
  return undefined;
}

function validateExpertI18n(value: unknown, path: string): string | undefined {
  if (!isRecord(value)) return `${path} must be an object`;
  for (const [locale, entry] of Object.entries(value)) {
    if (!locale.trim() || FORBIDDEN_KEYS.has(locale)) return `${path} has invalid locale "${locale}"`;
    const error = validateExpertTranslation(entry, `${path}.${locale}`);
    if (error) return error;
  }
  return undefined;
}

function validateExpertDisplay(expert: PluginExpertContrib): string | undefined {
  if (typeof expert.label !== "string" || !expert.label.trim()) {
    return `expert "${expert.id}" requires a non-empty label`;
  }
  if (expert.avatar !== undefined && !isValidExpertAvatarPath(expert.avatar)) {
    return `expert "${expert.id}".avatar must be a safe relative image path (.png, .jpg, .jpeg, .webp, .gif, .svg)`;
  }
  if (expert.i18n !== undefined) return validateExpertI18n(expert.i18n, `expert "${expert.id}".i18n`);
  return undefined;
}

/**
 * Validates the structural and security invariants of a plugin manifest's
 * `contributes.experts` array. Returns an error string on failure or `undefined` when valid.
 */
export function validateExpertContributions(experts: unknown): string | undefined {
  if (experts === undefined) return undefined;
  if (!Array.isArray(experts)) return "contributes.experts must be an array";
  if (experts.length > MAX_EXPERTS_PER_PLUGIN) {
    return `contributes.experts is limited to ${MAX_EXPERTS_PER_PLUGIN} entries`;
  }
  const expertIds = new Set<string>();
  for (const item of experts) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return "contributes.experts entries must be objects";
    }
    const expert = item as PluginExpertContrib;
    if (
      typeof expert.id !== "string" ||
      FORBIDDEN_KEYS.has(expert.id) ||
      !EXPERT_ID_PATTERN.test(expert.id)
    ) {
      return `contributes.experts entry has invalid id "${String(expert.id)}"`;
    }
    if (expertIds.has(expert.id)) {
      return `duplicate expert id "${expert.id}" in contributes.experts`;
    }
    expertIds.add(expert.id);
    const displayError = validateExpertDisplay(expert);
    if (displayError) return displayError;
    if (
      !expert.versions ||
      typeof expert.versions !== "object" ||
      Array.isArray(expert.versions)
    ) {
      return `expert "${expert.id}" requires a versions map`;
    }
    const versionKeys = Object.keys(expert.versions);
    if (versionKeys.length === 0) {
      return `expert "${expert.id}" must declare at least one version`;
    }
    if (versionKeys.length > MAX_VERSIONS_PER_EXPERT) {
      return `expert "${expert.id}" exceeds limit of ${MAX_VERSIONS_PER_EXPERT} versions`;
    }
    if (typeof expert.latest !== "string" || !Object.hasOwn(expert.versions, expert.latest)) {
      return `expert "${expert.id}".latest ("${String(expert.latest)}") must reference a declared version`;
    }
    for (const [ver, spec] of Object.entries(expert.versions)) {
      const err = validateVersionContrib(expert.id, ver, spec);
      if (err) return err;
    }
  }
  return undefined;
}
