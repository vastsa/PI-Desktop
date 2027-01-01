/**
 * Multi-version Session Expert Registry (D1, D2, D7).
 *
 * Reads `manifest.contributes.experts` from currently loaded/enabled plugins:
 * - New sessions only see `latest` versions (cannot pick historical versions).
 * - Historical sessions resolve `boundVersion` against the installed plugin:
 *   1. Exact `boundVersion` present -> run exact version.
 *   2. Absent (smooth non-breaking upgrade) -> resolve to `latest` (upgraded).
 *   3. Plugin uninstalled/disabled or `expertId` removed -> `unavailable`.
 * - Zero package copying / zero backup pool.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  EXPERT_AVATAR_MAX_BYTES,
  isValidExpertAvatarPath,
  resolvePluginLocalizedString,
  type PluginExpertContrib,
  type PluginExpertPrivateToolContrib,
  type PluginExpertRoleGrant,
  type PluginExpertSubagentContrib,
  type PluginExpertVersionContrib,
} from "@pi-desktop/plugin-sdk";
import {
  normalizeExpertBaseModes,
  resolvePluginExpertVersion,
  type ExpertBaseModePolicy,
  type ExpertCatalogEntry,
  type ExpertResolutionStatus,
  type SessionExpertBinding,
} from "@pi-desktop/shared";
import type { LoadedPlugin, PluginRuntime } from "../plugin-runtime";

export type ResolvedExpertDefinition = {
  resolution: Extract<ExpertResolutionStatus, { status: "exact" | "upgraded" }>;
  plugin: LoadedPlugin;
  contrib: PluginExpertContrib;
  versionSpec: PluginExpertVersionContrib;
};

export type AssembledExpertSkill = {
  id: string;
  relativePath: string;
  name: string;
  description: string;
  filePath: string;
};

export type AssembledExpertRoleScope = {
  tools: string[];
  mcp: string[];
  skills: string[];
};

export type AssembledExpertResources = {
  pluginId: string;
  expertId: string;
  label: string;
  version: string;
  entry?: string;
  baseModes: ExpertBaseModePolicy;
  systemPrompt?: string;
  inheritGlobalSubagents: boolean;
  privateTools: Array<{
    name: string;
    fullName: string;
    description: string;
    risk: "low" | "medium" | "high";
    planSafeActions?: string[];
    schema: Record<string, unknown>;
    ptcBinding?: string;
  }>;
  privateMcpServers: NonNullable<PluginExpertVersionContrib["privateMcpServers"]>;
  skills: AssembledExpertSkill[];
  localSubagents: Array<{
    name: string;
    description: string;
    prompt: string;
    builtinTools?: string[];
    model?: string;
    thinkingLevel?: string;
    roleGrant: AssembledExpertRoleScope;
  }>;
  roles: Record<string, AssembledExpertRoleScope>;
  checks: NonNullable<PluginExpertVersionContrib["checks"]>;
};

const AVATAR_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

export const MAX_PROMPT_BYTES = 256 * 1024;
const AVATAR_CACHE_LIMIT = 128;
const avatarDataUrlCache = new Map<string, string | null>();

const SVG_FORBIDDEN_SUBSTRINGS = [
  "<script",
  ":script",
  "foreignobject",
  "<iframe",
  "<object",
  "<embed",
  "<animate",
  "<set",
  "javascript:",
  "vbscript:",
  "data:text/html",
] as const;

const SVG_EVENT_HANDLER_RE = /\bon[a-z]+\s*=/i;
const SVG_SCRIPT_ENTITY_RE = /(?:<\s*[^>\s]*&#|script[^<>]*&#|&#[x0-9a-f;]+[^<>]*script)/i;
const SVG_HREF_RE = /(?:^|[\s<])(?:[a-z0-9_-]+:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi;

function isSafeSvgAvatar(buf: Buffer): boolean {
  const svgText = buf.toString("utf8");
  const lower = svgText.toLowerCase();
  if (!lower.includes("<svg")) return false;
  for (const forbidden of SVG_FORBIDDEN_SUBSTRINGS) {
    if (lower.includes(forbidden)) return false;
  }
  if (SVG_EVENT_HANDLER_RE.test(svgText)) return false;
  if (SVG_SCRIPT_ENTITY_RE.test(svgText)) return false;
  SVG_HREF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SVG_HREF_RE.exec(svgText)) !== null) {
    const rawVal = match[1] ?? match[2] ?? match[3] ?? "";
    if (rawVal.includes("&#")) return false;
    const compact = rawVal.replace(/[\x00-\x20\x7f]/g, "").toLowerCase();
    if (
      compact.startsWith("http://") ||
      compact.startsWith("https://") ||
      compact.startsWith("//") ||
      compact.startsWith("javascript:") ||
      compact.startsWith("vbscript:") ||
      compact.startsWith("data:text/html")
    ) {
      return false;
    }
  }
  return true;
}

function hasValidAvatarBytes(ext: string, buf: Buffer): boolean {
  switch (ext) {
    case ".png":
      return (
        buf.length >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    case ".jpg":
    case ".jpeg":
      return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case ".gif": {
      if (buf.length < 6) return false;
      const head = buf.subarray(0, 6).toString("ascii");
      return head === "GIF87a" || head === "GIF89a";
    }
    case ".webp":
      return (
        buf.length >= 12 &&
        buf.subarray(0, 4).toString("ascii") === "RIFF" &&
        buf.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case ".svg":
      return isSafeSvgAvatar(buf);
    default:
      return false;
  }
}

function cacheSetLru(key: string, value: string | null): void {
  if (avatarDataUrlCache.has(key)) {
    avatarDataUrlCache.delete(key);
  } else if (avatarDataUrlCache.size >= AVATAR_CACHE_LIMIT) {
    const oldest = avatarDataUrlCache.keys().next().value;
    if (oldest !== undefined) avatarDataUrlCache.delete(oldest);
  }
  avatarDataUrlCache.set(key, value);
}

function resolveSafePluginPath(pluginRoot: string, relativePath: string): string {
  if (typeof relativePath !== "string" || !relativePath.trim() || relativePath.includes("\0")) {
    throw Object.assign(new Error(`Invalid Expert asset path: ${String(relativePath)}`), {
      errorCode: "INVALID_ARGUMENT",
    });
  }
  const root = resolve(pluginRoot);
  const target = resolve(root, relativePath);
  if (target === root || !target.startsWith(root + sep)) {
    throw Object.assign(new Error(`Expert asset path escapes plugin directory: ${relativePath}`), {
      errorCode: "INVALID_ARGUMENT",
    });
  }
  const realRoot = realpathSync(root);
  const realTarget = realpathSync(target);
  const rel = relative(realRoot, realTarget);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw Object.assign(new Error(`Expert asset path escapes plugin directory via symlink: ${relativePath}`), {
      errorCode: "INVALID_ARGUMENT",
    });
  }
  return realTarget;
}

export async function readBoundedUtf8File(filePath: string, maxBytes = MAX_PROMPT_BYTES): Promise<string> {
  const st = await stat(filePath);
  if (!st.isFile()) {
    throw Object.assign(new Error(`Expert asset is not a regular file: ${filePath}`), {
      errorCode: "INVALID_ARGUMENT",
    });
  }
  if (st.size > maxBytes) {
    throw Object.assign(new Error(`Expert asset exceeds ${maxBytes} byte limit`), {
      errorCode: "LIMIT_EXCEEDED",
    });
  }
  const buf = await readFile(filePath);
  if (buf.byteLength > maxBytes) {
    throw Object.assign(new Error(`Expert asset exceeds ${maxBytes} byte limit`), {
      errorCode: "LIMIT_EXCEEDED",
    });
  }
  return buf.toString("utf8");
}

/**
 * Load a plugin-packaged Expert avatar image into a safe `data:<mime>;base64,...`
 * URI. Rejects path traversal, symlinks escaping the plugin root, remote URLs,
 * unsupported extensions, oversized files (>256 KiB), magic-byte mismatches,
 * and active/external SVG content. Returns `undefined` on any error so the UI
 * falls back cleanly to the Expert monogram.
 */
export function loadSafeExpertAvatarDataUrl(
  pluginRoot: string,
  relativePath: string | undefined,
): string | undefined {
  if (!relativePath || !isValidExpertAvatarPath(relativePath)) return undefined;
  const trimmed = relativePath.trim();
  const ext = extname(trimmed).toLowerCase();
  const mime = AVATAR_MIME_BY_EXT[ext];
  if (!mime) return undefined;
  try {
    const filePath = resolveSafePluginPath(pluginRoot, trimmed);
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > EXPERT_AVATAR_MAX_BYTES) return undefined;
    const cacheKey = `${filePath}:${st.mtimeMs}:${st.size}`;
    if (avatarDataUrlCache.has(cacheKey)) {
      const cached = avatarDataUrlCache.get(cacheKey) ?? null;
      cacheSetLru(cacheKey, cached);
      return cached ?? undefined;
    }
    const buf = readFileSync(filePath);
    if (buf.byteLength <= 0 || buf.byteLength > EXPERT_AVATAR_MAX_BYTES || !hasValidAvatarBytes(ext, buf)) {
      cacheSetLru(cacheKey, null);
      return undefined;
    }
    const dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
    cacheSetLru(cacheKey, dataUrl);
    return dataUrl;
  } catch {
    return undefined;
  }
}

function expertContribsOf(loaded: LoadedPlugin): PluginExpertContrib[] {
  const raw = (loaded.manifest.contributes as { experts?: PluginExpertContrib[] } | undefined)?.experts;
  return Array.isArray(raw) ? raw : [];
}

function resolvePluginDisplayName(plugin: LoadedPlugin, locale: string | undefined): string {
  const i18n = plugin.manifest.i18n;
  return resolvePluginLocalizedString(
    {
      en: i18n?.en?.name?.trim() ?? "",
      "zh-CN": i18n?.["zh-CN"]?.name?.trim() ?? "",
    },
    locale,
    plugin.manifest.name,
  );
}

function expertDisplay(
  plugin: LoadedPlugin,
  contrib: PluginExpertContrib,
  locale: string | undefined,
) {
  // Select the contract locale first: partial Expert translations fall back
  // to the author's flat fields, not to a different translation.
  const key = resolvePluginLocalizedString({ en: "en", "zh-CN": "zh-CN" }, locale);
  const copy = contrib.i18n?.[key];
  const description = copy?.description?.trim() || contrib.description;
  return {
    pluginName: resolvePluginDisplayName(plugin, locale),
    label: copy?.label?.trim() || contrib.label || contrib.id,
    ...(description ? { description } : {}),
  };
}

/**
 * Stable private tool wire name scoped to the plugin + expert (never collides
 * with global tools, and always a valid JS identifier for QuickJS PTC `tools.*`).
 */
export function expertPrivateToolWireName(pluginId: string, expertId: string, toolName: string): string {
  const norm = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_");
  return `expert_${norm(pluginId)}_${norm(expertId)}_${norm(toolName)}`;
}

/** Instance-generation PTC binding token anchored to the active Expert version instance. */
export function expertToolPtcBinding(
  pluginId: string,
  expertId: string,
  version: string,
  generation: string,
  toolName: string,
): string {
  return `expert:${pluginId}:${expertId}:${version}:${generation}:${toolName}`;
}

export function expertSkillWireId(pluginId: string, expertId: string, relativePath: string): string {
  const clean = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return `expert:${pluginId}:${expertId}:${clean}`;
}

function resolveRoleGrant(
  roleName: string,
  versionSpec: PluginExpertVersionContrib,
  subagentSpec?: PluginExpertSubagentContrib,
): AssembledExpertRoleScope {
  const declaredTools = new Set((versionSpec.privateTools ?? []).map((t) => t.name));
  const declaredMcp = new Set((versionSpec.privateMcpServers ?? []).map((m) => m.id));
  const declaredSkills = new Set(versionSpec.skills ?? []);

  const explicit: PluginExpertRoleGrant | undefined =
    versionSpec.roles && Object.hasOwn(versionSpec.roles, roleName)
      ? versionSpec.roles[roleName]
      : undefined;
  const hasAnyRolesMap = Boolean(versionSpec.roles && Object.keys(versionSpec.roles).length > 0);

  // For "main": if no `roles` block is declared at all, default to granting declared
  // private capabilities to "main" only; subagents ALWAYS require explicit grants!
  const defaultMain = roleName === "main" && !hasAnyRolesMap;

  const toolSet = new Set<string>();
  const mcpSet = new Set<string>();
  const skillSet = new Set<string>();

  for (const t of explicit?.tools ?? (defaultMain ? [...declaredTools] : [])) {
    if (declaredTools.has(t)) toolSet.add(t);
  }
  for (const m of explicit?.mcp ?? (defaultMain ? [...declaredMcp] : [])) {
    if (declaredMcp.has(m)) mcpSet.add(m);
  }
  for (const s of explicit?.skills ?? (defaultMain ? [...declaredSkills] : [])) {
    if (declaredSkills.has(s)) skillSet.add(s);
  }

  // Merge inline grants declared directly on a local subagent spec.
  if (subagentSpec) {
    for (const t of subagentSpec.tools ?? []) if (declaredTools.has(t)) toolSet.add(t);
    for (const m of subagentSpec.mcp ?? []) if (declaredMcp.has(m)) mcpSet.add(m);
    for (const s of subagentSpec.skills ?? []) if (declaredSkills.has(s)) skillSet.add(s);
  }

  return {
    tools: [...toolSet],
    mcp: [...mcpSet],
    skills: [...skillSet],
  };
}

function parseSkillHeading(markdown: string, fallbackPath: string): { name: string; description: string } {
  const fallbackName = basename(fallbackPath, ".md") || fallbackPath;
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  let name = fallbackName;
  let description = "";
  if (fmMatch) {
    const nameMatch = fmMatch[1].match(/^name:\s*(.+)$/m);
    const descMatch = fmMatch[1].match(/^description:\s*(.+)$/m);
    if (nameMatch?.[1]) name = nameMatch[1].trim().replace(/^["']|["']$/g, "");
    if (descMatch?.[1]) description = descMatch[1].trim().replace(/^["']|["']$/g, "");
  }
  if (!description) {
    const body = fmMatch ? markdown.slice(fmMatch[0].length) : markdown;
    const firstLine = body
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find(Boolean);
    description = firstLine ? firstLine.slice(0, 160) : `Expert skill (${fallbackName})`;
  }
  return { name, description };
}

export type ExpertRegistryDeps = {
  plugins: Pick<PluginRuntime, "listLoaded" | "getLoaded">;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  /** Optional lookup of installed-but-disabled plugin ids so unavailability reason distinguishes uninstalled vs disabled. */
  isPluginInstalledDisabled?: (pluginId: string) => Promise<boolean>;
  getLocale?: () => string;
};

export function createExpertRegistry(deps: ExpertRegistryDeps) {
  function listLatestExperts(projectPath?: string | null): ExpertCatalogEntry[] {
    // Remote workspaces do not support Experts in v1 (D9).
    if (typeof projectPath === "string" && projectPath.trimStart().startsWith("remote-project:")) {
      return [];
    }
    const locale = deps.getLocale?.();
    const entries: ExpertCatalogEntry[] = [];
    for (const loaded of deps.plugins.listLoaded()) {
      if (loaded.disposing || !loaded.ready || !loaded.permissions.has("agent.expert")) continue;
      if (!deps.pluginActiveInProject(loaded.manifest.id, projectPath)) continue;
      for (const contrib of expertContribsOf(loaded)) {
        const latestSpec =
          contrib.versions && Object.hasOwn(contrib.versions, contrib.latest)
            ? contrib.versions[contrib.latest]
            : undefined;
        if (!latestSpec) continue;
        const avatarUrl = loadSafeExpertAvatarDataUrl(loaded.path, contrib.avatar);
        entries.push({
          pluginId: loaded.manifest.id,
          expertId: contrib.id,
          ...expertDisplay(loaded, contrib, locale),
          ...(avatarUrl ? { avatarUrl } : {}),
          latestVersion: contrib.latest,
          versions: Object.keys(contrib.versions),
          baseModes: normalizeExpertBaseModes(latestSpec.baseModes),
        });
      }
    }
    entries.sort((a, b) => a.label.localeCompare(b.label) || a.expertId.localeCompare(b.expertId));
    return entries;
  }

  async function resolveSessionExpert(
    binding: SessionExpertBinding,
    projectPath?: string | null,
    options?: { skipAvatar?: boolean },
  ): Promise<
    | { ok: true; resolved: ResolvedExpertDefinition }
    | { ok: false; status: Extract<ExpertResolutionStatus, { status: "unavailable" }> }
  > {
    const loaded = deps.plugins.getLoaded(binding.pluginId);
    if (!loaded || loaded.disposing || !loaded.ready) {
      const disabled = (await deps.isPluginInstalledDisabled?.(binding.pluginId).catch(() => false)) === true;
      return {
        ok: false,
        status: {
          status: "unavailable",
          pluginId: binding.pluginId,
          expertId: binding.expertId,
          boundVersion: binding.boundVersion,
          reason: disabled ? "plugin_disabled" : "plugin_uninstalled",
        },
      };
    }

    if (!loaded.permissions.has("agent.expert") || !deps.pluginActiveInProject(binding.pluginId, projectPath)) {
      return {
        ok: false,
        status: {
          status: "unavailable",
          pluginId: binding.pluginId,
          expertId: binding.expertId,
          boundVersion: binding.boundVersion,
          reason: "plugin_disabled",
        },
      };
    }

    const contrib = expertContribsOf(loaded).find((e) => e.id === binding.expertId);
    if (!contrib || !contrib.versions || !Object.hasOwn(contrib.versions, contrib.latest)) {
      return {
        ok: false,
        status: {
          status: "unavailable",
          pluginId: binding.pluginId,
          expertId: binding.expertId,
          boundVersion: binding.boundVersion,
          reason: "expert_removed",
        },
      };
    }

    const picked = resolvePluginExpertVersion(
      Object.keys(contrib.versions),
      contrib.latest,
      binding.boundVersion,
    );
    const versionSpec = Object.hasOwn(contrib.versions, picked.version)
      ? contrib.versions[picked.version]
      : undefined;
    if (!versionSpec) {
      return {
        ok: false,
        status: {
          status: "unavailable",
          pluginId: binding.pluginId,
          expertId: binding.expertId,
          boundVersion: binding.boundVersion,
          reason: "expert_removed",
        },
      };
    }

    const baseModes = normalizeExpertBaseModes(versionSpec.baseModes);
    const avatarUrl = options?.skipAvatar ? undefined : loadSafeExpertAvatarDataUrl(loaded.path, contrib.avatar);
    const meta = {
      ...expertDisplay(loaded, contrib, deps.getLocale?.()),
      ...(avatarUrl ? { avatarUrl } : {}),
    };
    const resolution: Extract<ExpertResolutionStatus, { status: "exact" | "upgraded" }> =
      picked.mode === "exact"
        ? {
            status: "exact",
            pluginId: binding.pluginId,
            ...meta,
            expertId: binding.expertId,
            version: picked.version,
            baseModes,
          }
        : {
            status: "upgraded",
            pluginId: binding.pluginId,
            ...meta,
            expertId: binding.expertId,
            fromVersion: picked.fromVersion,
            version: picked.version,
            baseModes,
          };

    return {
      ok: true,
      resolved: { resolution, plugin: loaded, contrib, versionSpec },
    };
  }

  async function assembleExpertResources(
    resolved: ResolvedExpertDefinition,
    generation: string,
    includePtcBindings = true,
  ): Promise<AssembledExpertResources> {
    const { plugin, versionSpec, resolution } = resolved;
    const pluginRoot = plugin.path;

    let systemPrompt = versionSpec.prompt?.trim() || "";
    if (versionSpec.promptFile) {
      const promptPath = resolveSafePluginPath(pluginRoot, versionSpec.promptFile);
      const fromFile = (await readBoundedUtf8File(promptPath, MAX_PROMPT_BYTES)).trim();
      systemPrompt = systemPrompt ? `${systemPrompt}\n\n${fromFile}` : fromFile;
    }

    const skills: AssembledExpertSkill[] = [];
    for (const rel of versionSpec.skills ?? []) {
      const filePath = resolveSafePluginPath(pluginRoot, rel);
      const markdown = await readBoundedUtf8File(filePath, MAX_PROMPT_BYTES);
      const { name, description } = parseSkillHeading(markdown, rel);
      skills.push({
        id: expertSkillWireId(resolution.pluginId, resolution.expertId, rel),
        relativePath: rel,
        name,
        description,
        filePath,
      });
    }

    const roles: Record<string, AssembledExpertRoleScope> = {
      main: resolveRoleGrant("main", versionSpec),
    };

    const localSubagents: AssembledExpertResources["localSubagents"] = [];
    for (const sub of versionSpec.subagents?.local ?? []) {
      let prompt = sub.prompt?.trim() || "";
      if (sub.promptFile) {
        const subPath = resolveSafePluginPath(pluginRoot, sub.promptFile);
        const fromFile = (await readBoundedUtf8File(subPath, MAX_PROMPT_BYTES)).trim();
        prompt = prompt ? `${prompt}\n\n${fromFile}` : fromFile;
      }
      const roleGrant = resolveRoleGrant(sub.name, versionSpec, sub);
      roles[sub.name] = roleGrant;
      localSubagents.push({
        name: sub.name,
        description: sub.description,
        prompt,
        ...(sub.builtinTools ? { builtinTools: sub.builtinTools } : {}),
        ...(sub.model ? { model: sub.model } : {}),
        ...(sub.thinkingLevel ? { thinkingLevel: sub.thinkingLevel } : {}),
        roleGrant,
      });
    }

    const privateTools = (versionSpec.privateTools ?? []).map((tool: PluginExpertPrivateToolContrib) => ({
      name: tool.name,
      fullName: expertPrivateToolWireName(resolution.pluginId, resolution.expertId, tool.name),
      description: tool.description,
      risk: tool.risk ?? "medium",
      ...(tool.planSafeActions ? { planSafeActions: tool.planSafeActions } : {}),
      schema: tool.schema ?? { type: "object", properties: {} },
      ...(includePtcBindings
        ? {
            ptcBinding: expertToolPtcBinding(
              resolution.pluginId,
              resolution.expertId,
              resolution.version,
              generation,
              tool.name,
            ),
          }
        : {}),
    }));

    return {
      pluginId: resolution.pluginId,
      expertId: resolution.expertId,
      label: resolved.contrib.label || resolved.contrib.id,
      version: resolution.version,
      ...(versionSpec.entry ? { entry: versionSpec.entry } : {}),
      baseModes: resolution.baseModes,
      ...(systemPrompt ? { systemPrompt } : {}),
      inheritGlobalSubagents: versionSpec.subagents?.inheritGlobal !== false,
      privateTools,
      privateMcpServers: versionSpec.privateMcpServers ?? [],
      skills,
      localSubagents,
      roles,
      checks: versionSpec.checks ?? [],
    };
  }

  return {
    listLatestExperts,
    resolveSessionExpert,
    assembleExpertResources,
  };
}

export type ExpertRegistry = ReturnType<typeof createExpertRegistry>;
