import type { SessionSummary } from "@pi-desktop/shared";
import { compareProjectGroups } from "./project-order";
import {
  normalizeProjectPath,
  resolveProjectIdentity,
  type HostProjectIdentity,
} from "./project-path";
import { lookupProjectMeta, type ProjectMeta } from "./sidebar-preferences";

/**
 * One sidebar project group. `key` is the group's stable identity key: the
 * Host project id (`host-project:<id>`) when Main confirmed an identity for
 * the spelling, else the case-preserved normalized spelling. Active state,
 * collapse preferences, and reorder state all use this same key, so an
 * alias-restored project keeps its active marker and its session grouping.
 */
export type ProjectEntry = {
  path: string;
  displayPath?: string;
  key: string;
  name: string;
  sessions: SessionSummary[];
  open: boolean;
  active: boolean;
  meta: ProjectMeta;
  /** Best-effort git branch from the project workspace, if known. */
  branch?: string;
};

/**
 * The sidebar entry key for one raw spelling: the Host project id when Main
 * confirmed an identity for it, else the case-preserved normalized spelling.
 * Entry merge, session grouping, and the active/selection comparison all go
 * through this function, so a project restored by an alias spelling stays
 * active and grouped with its canonical entry.
 */
export function projectEntryKey(
  identity: HostProjectIdentity | null | undefined,
  rawPath?: string | null,
): string | null {
  if (identity) return `host-project:${identity.id}`;
  return normalizeProjectPath(rawPath ?? null);
}

/** Raw sidebar spellings whose Host identity the renderer needs resolved. */
export function collectProjectIdentityInputs(
  openProjectPaths: readonly string[],
  workspacePath?: string | null,
  sessions?: readonly { projectPath?: string | null }[],
): string[] {
  const inputs = [...openProjectPaths];
  if (workspacePath) inputs.push(workspacePath);
  for (const session of sessions ?? []) {
    if (session.projectPath) inputs.push(session.projectPath);
  }
  return inputs;
}

/** Flatten Main's `{ raw: hit }` resolve result into identity records. */
export function parseHostProjectIdentities(
  resolved: Record<string, { id: number; path: string } | null> | undefined,
): HostProjectIdentity[] {
  const identities: HostProjectIdentity[] = [];
  for (const [raw, hit] of Object.entries(resolved ?? {})) {
    if (hit) identities.push({ raw, id: hit.id, path: hit.path });
  }
  return identities;
}

function projectName(path: string, fallback?: string) {
  if (fallback?.trim()) return fallback.trim();
  const clean = path.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

export type ProjectEntriesInput = {
  /** Persisted tab spellings (restored from preferences, raw). */
  openProjectPaths: readonly string[];
  /** Open project workspaces, matched to tabs by Host-confirmed identity. */
  openProjects: readonly { path: string; name?: string; branch?: string; remote?: { path?: string } }[];
  /** The active workspace, if any (its spelling may differ from tabs'). */
  workspace?: { path?: string | null; name?: string; branch?: string; remote?: { path?: string } } | null;
  /** Raw active-project spelling (store state), not the canonical path. */
  activeRawPath?: string | null;
  sessions: readonly SessionSummary[];
  projectMeta: Record<string, ProjectMeta>;
  showArchived: boolean;
  displayProjectSort: Parameters<typeof compareProjectGroups>[2];
  compareSessions: (a: SessionSummary, b: SessionSummary) => number;
  hostIdentities: readonly HostProjectIdentity[];
};

/**
 * Build the sidebar project groups from raw spellings plus Host-confirmed
 * project identities. Neither matching nor aliasing happens here: a spelling
 * consumes the identity Main confirmed for that exact spelling, and entries
 * merge on the Host project id — the same identity the session's
 * `projectPath` carries. An unconfirmed spelling keeps its own entry.
 */
export function buildProjectEntries(input: ProjectEntriesInput): ProjectEntry[] {
  const {
    openProjectPaths,
    openProjects,
    workspace,
    activeRawPath,
    sessions,
    projectMeta,
    showArchived,
    displayProjectSort,
    compareSessions,
    hostIdentities,
  } = input;
  const identityOf = (rawPath?: string | null) =>
    resolveProjectIdentity(rawPath, hostIdentities);
  const activeIdentity = identityOf(activeRawPath ?? workspace?.path);
  const activeKey = projectEntryKey(activeIdentity, activeRawPath ?? workspace?.path);

  const byKey = new Map<string, ProjectEntry>();
  const add = (rawPath: string, name?: string, branch?: string, open = false) => {
    const identity = identityOf(rawPath);
    const path = identity?.path ?? rawPath;
    const normalized = normalizeProjectPath(path);
    if (!normalized) return;
    const key = projectEntryKey(identity, rawPath)!;
    const existing = byKey.get(key);
    if (existing) {
      existing.open ||= open;
      if (name && existing.name === projectName(existing.path)) existing.name = name;
      if (branch && !existing.branch) existing.branch = branch;
      return;
    }
    const meta = lookupProjectMeta(projectMeta, path) ?? {};
    byKey.set(key, {
      path,
      displayPath:
        openProjects.find((project) => normalizeProjectPath(project.path) === normalizeProjectPath(path))?.remote?.path
        ?? (normalizeProjectPath(workspace?.path) === normalizeProjectPath(path) ? workspace?.remote?.path : undefined),
      key: normalized,
      name: projectName(path, meta.name ?? name),
      sessions: [],
      open,
      active: key === activeKey,
      meta,
      branch,
    });
  };
  for (const path of openProjectPaths) {
    const record = openProjects.find((project) => normalizeProjectPath(project.path) === normalizeProjectPath(path));
    add(path, record?.name, record?.branch, true);
  }
  if (workspace?.path) add(workspace.path, workspace.name, workspace.branch, true);
  for (const session of sessions) {
    // A closed project remains discoverable in Projects, but its historical
    // sessions must not recreate a sidebar tab that the user just closed.
    const identity = identityOf(session.projectPath);
    const key = projectEntryKey(identity, session.projectPath);
    if (!key) continue;
    const entry = byKey.get(key);
    if (entry) entry.sessions.push(session);
  }
  const result = [...byKey.values()].filter(
    (entry) => showArchived || !entry.meta.archived,
  );
  for (const entry of result) entry.sessions.sort(compareSessions);
  result.sort((a, b) =>
    compareProjectGroups(
      {
        key: a.key,
        name: a.name,
        sessions: a.sessions,
        archived: a.meta.archived,
        pinned: a.meta.pinned,
        manualOrder: a.meta.order,
      },
      {
        key: b.key,
        name: b.name,
        sessions: b.sessions,
        archived: b.meta.archived,
        pinned: b.meta.pinned,
        manualOrder: b.meta.order,
      },
      displayProjectSort,
    ),
  );
  return result;
}
