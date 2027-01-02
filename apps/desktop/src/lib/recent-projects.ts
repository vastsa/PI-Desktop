import type { RemoteWorkspace } from "@pi-desktop/shared";

export type RecentProject = {
  remote?: RemoteWorkspace;
  path: string;
  name: string;
  branch?: string;
  openedAt: number;
  pinned?: boolean;
  color?: string;
};

const KEY = "pi.desktop.recentProjects";
const MAX = 24;

const COLORS = ["#6b6b6b", "#5d5d5d", "#4f4f4f", "#414141", "#383838", "#303030"];

function normalizedProjectPath(path: string): string {
  const normalized = path.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized || "/";
}

export function projectColor(path: string): string {
  let h = 0;
  for (let i = 0; i < path.length; i++) h = (h * 31 + path.charCodeAt(i)) >>> 0;
  return COLORS[h % COLORS.length];
}

export function loadRecentProjects(): RecentProject[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as RecentProject[];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((p) => p && typeof p.path === "string" && typeof p.name === "string")
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.openedAt - a.openedAt);
  } catch {
    return [];
  }
}

export function rememberProject(input: {
  remote?: RemoteWorkspace;
  path: string;
  name: string;
  branch?: string | null;
}): RecentProject[] {
  const list = loadRecentProjects().filter((p) => p.path !== input.path);
  const prev = loadRecentProjects().find((p) => p.path === input.path);
  list.unshift({
    ...(input.remote ? { remote: input.remote } : {}),
    path: input.path,
    name: input.name,
    branch: input.branch || undefined,
    openedAt: Date.now(),
    pinned: prev?.pinned,
    color: prev?.color || projectColor(input.path),
  });
  const next = list.slice(0, MAX);
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}

export function setProjectPinned(path: string, pinned: boolean): RecentProject[] {
  const next = loadRecentProjects().map((p) => (p.path === path ? { ...p, pinned } : p));
  next.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.openedAt - a.openedAt);
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}

export function renameRecentProject(path: string, name: string): RecentProject[] {
  const key = normalizedProjectPath(path);
  const next = loadRecentProjects().map((project) => {
    const projectKey = normalizedProjectPath(project.path);
    return projectKey === key ? { ...project, name } : project;
  });
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}

export function removeRecentProject(path: string): RecentProject[] {
  const key = normalizedProjectPath(path);
  const next = loadRecentProjects().filter(
    (project) => normalizedProjectPath(project.path) !== key,
  );
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}

/**
 * Rebind a recent-project entry when a project's primary folder changes and
 * the previous folder owns no standalone chats (#3257). Preserves pin state
 * and order without leaving a duplicate entry for the removed folder.
 */
export function replaceRecentProjectPath(
  previousPath: string,
  nextPath: string,
  name: string,
): RecentProject[] {
  const prevKey = normalizedProjectPath(previousPath);
  const nextKey = normalizedProjectPath(nextPath);
  if (prevKey === nextKey) return renameRecentProject(nextPath, name);
  const current = loadRecentProjects();
  const prev = current.find((project) => normalizedProjectPath(project.path) === prevKey);
  const existingNext = current.find((project) => normalizedProjectPath(project.path) === nextKey);
  const replacement: RecentProject = {
    ...(existingNext?.remote ? { remote: existingNext.remote } : {}),
    path: nextPath,
    name,
    openedAt: Math.max(prev?.openedAt ?? 0, existingNext?.openedAt ?? 0) || Date.now(),
    pinned: Boolean(prev?.pinned || existingNext?.pinned) || undefined,
    color: existingNext?.color || prev?.color || projectColor(nextPath),
  };
  let inserted = false;
  const next: RecentProject[] = [];
  for (const project of current) {
    const key = normalizedProjectPath(project.path);
    if (key === prevKey || key === nextKey) {
      if (!inserted) {
        next.push(replacement);
        inserted = true;
      }
      continue;
    }
    next.push(project);
  }
  if (!inserted) next.unshift(replacement);
  const bounded = next.slice(0, MAX);
  localStorage.setItem(KEY, JSON.stringify(bounded));
  return bounded;
}
