import { useEffect, useMemo, useState } from "react";
import { isActiveInProject, type SubagentExtensionLoading } from "@pi-desktop/shared";
import { api } from "../../lib/api";

export const SUBAGENT_EXTENSION_CATEGORIES = ["skills", "mcp", "plugins"] as const;
export const SUBAGENT_EXTENSION_MODES = ["follow", "auto", "all", "off"] as const;

export type ExtensionCategory = keyof SubagentExtensionLoading;
export type ExtensionRule = NonNullable<SubagentExtensionLoading[ExtensionCategory]>;
export type ExtensionCatalogEntry = { id: string; name: string; description?: string };
export type ExtensionCatalogResult = { items: ExtensionCatalogEntry[] } | { error: true };

export function setSubagentExtensionSelected(rule: ExtensionRule, ids: readonly string[], checked: boolean): ExtensionRule {
  const automatic = rule.include === undefined;
  const next = new Set(automatic ? rule.exclude : rule.include);
  for (const id of ids) {
    if (checked !== automatic) next.add(id);
    else next.delete(id);
  }
  if (!automatic) return { mode: rule.mode, include: [...next] };
  return next.size ? { mode: rule.mode, exclude: [...next] } : { mode: rule.mode };
}

type ExtensionDraft = {
  inheritTools: boolean;
  extensionLoading?: SubagentExtensionLoading;
  pendingPrivateSkills?: readonly ExtensionCatalogEntry[];
};

export function defaultSubagentExtensionMode(
  category: ExtensionCategory,
  inheritTools: boolean,
  editing: boolean,
): ExtensionRule["mode"] {
  if (!inheritTools) return "off";
  // Omitted legacy rules inherit the full tool catalog, while Skill reads
  // individual documents on demand. This is display-only for existing files.
  return editing ? (category === "skills" ? "auto" : "all") : "follow";
}

export function subagentExtensionLoadingForSave(
  draft: ExtensionDraft,
  editing: boolean,
): SubagentExtensionLoading | undefined {
  if (editing) {
    // A discarded preview must not switch a legacy role to the restricted grant.
    if (!draft.pendingPrivateSkills?.length || draft.extensionLoading?.skills) return draft.extensionLoading;
    return { ...draft.extensionLoading, skills: { mode: defaultSubagentExtensionMode("skills", draft.inheritTools, true) } };
  }
  const result = { ...draft.extensionLoading };
  for (const category of SUBAGENT_EXTENSION_CATEGORIES) {
    result[category] ??= { mode: defaultSubagentExtensionMode(category, draft.inheritTools, false) };
  }
  return result;
}

export function useSubagentExtensionCatalog(category: ExtensionCategory, projectPath: string | null, sessionId?: string) {
  const [revision, setRevision] = useState(0);
  const request = useMemo(() => ({ category, projectPath, sessionId, revision }), [category, projectPath, sessionId, revision]);
  const [settled, setSettled] = useState<{ request: typeof request; result: ExtensionCatalogResult }>();

  useEffect(() => {
    let active = true;
    const update = (result: ExtensionCatalogResult) => {
      if (active) setSettled({ request, result });
    };
    void loadSubagentExtensionCatalog(request.category, request.projectPath, request.sessionId)
      .then((items) => update({ items }), () => update({ error: true }));
    return () => { active = false; };
  }, [request]);

  return {
    result: settled?.request === request ? settled.result : undefined,
    retry: () => setRevision((current) => current + 1),
  };
}

type ScopedCatalogEntry = ExtensionCatalogEntry & { enabled: boolean };

/** Project documents shadow global names/IDs even when disabled. */
function enabledCatalog(global: ScopedCatalogEntry[], project: ScopedCatalogEntry[]): ExtensionCatalogEntry[] {
  const projectIds = new Set(project.map(({ id }) => id));
  const projectNames = new Set(project.map(({ name }) => name.toLowerCase()));
  return [...global.filter(({ id, name }) => !projectIds.has(id) && !projectNames.has(name.toLowerCase())), ...project]
    .filter(({ enabled }) => enabled);
}

/** The delegate runtime still enforces the parent session's authoritative,
 * potentially narrower capability set. */
export async function loadSubagentExtensionCatalog(
  category: ExtensionCategory,
  projectPath: string | null,
  sessionId?: string,
): Promise<ExtensionCatalogEntry[]> {
  let entries: ExtensionCatalogEntry[];
  const globalQuery = { level: "global" as const, projectPath: projectPath ?? undefined };
  const projectQuery = projectPath ? { level: "project" as const, projectPath } : undefined;
  switch (category) {
    case "skills": {
      // The scoped menu includes plugin-contributed and remote skills. Do not
      // pass a mode: its private skills are not part of this global editor.
      const { commands } = await api.composerCommands({ sessionId, skillsOnly: true });
      entries = (commands ?? []).flatMap(({ kind, skillId, title, description }) =>
        kind === "skill" && skillId ? [{ id: skillId, name: title || skillId, description }] : [],
      );
      break;
    }
    case "mcp": {
      const [global, project] = await Promise.all([
        api.listMcpServers({ ...globalQuery, catalogOnly: true }),
        projectQuery && !projectPath?.startsWith("remote-project:") ? api.listMcpServers({ ...projectQuery, catalogOnly: true }) : undefined,
      ]);
      const authRequired = new Set([...(global.statuses ?? []), ...(project?.statuses ?? [])]
        .filter((status) => status.authRequired)
        .map((status) => status.serverId));
      const toEntry = ({ id, label, description, enabled }: (typeof global.servers)[number]) => ({
        id, name: label, description, enabled: enabled && !authRequired.has(id),
      });
      entries = enabledCatalog((global.servers ?? []).map(toEntry), (project?.servers ?? []).map(toEntry));
      break;
    }
    case "plugins": {
      const { plugins } = await api.listPlugins();
      entries = (plugins ?? []).filter((plugin) => plugin.status === "ready" && isActiveInProject(plugin, projectPath));
      break;
    }
  }
  const byId = new Map<string, ExtensionCatalogEntry>();
  for (const { id, name, description } of entries) {
    if (id && !byId.has(id)) byId.set(id, { id, name: name || id, description });
  }
  return [...byId.values()].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}
