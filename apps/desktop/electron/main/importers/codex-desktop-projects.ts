import { readFile } from "node:fs/promises";
import path from "node:path";
import { jsonObject, object, readCodexDatabase, string } from "./codex-source";
import type { ExternalSessionSummary } from "./types";

type DesktopProjectState = {
  projects?: unknown;
  assignments?: unknown;
  projectless?: unknown;
};

const keys = {
  projects: "local-projects",
  assignments: "thread-project-assignments",
  projectless: "projectless-thread-ids",
} as const;

function readState(get: (key: string) => unknown): DesktopProjectState {
  return {
    projects: get(keys.projects),
    assignments: get(keys.assignments),
    projectless: get(keys.projectless),
  };
}

async function desktopProjectStates(root: string) {
  const states = await readCodexDatabase(path.join(root, ".codex-global-state.sqlite"), (db) => {
    const read = db.prepare("SELECT scope, key, value FROM settings WHERE key IN (?, ?, ?)");
    const byScope = new Map<string, Map<string, unknown>>();
    for (const row of read.all(...Object.values(keys))) {
      if (typeof row.scope !== "string" || typeof row.key !== "string" || typeof row.value !== "string") continue;
      try {
        const value: unknown = JSON.parse(row.value);
        const scope = byScope.get(row.scope) ?? new Map<string, unknown>();
        scope.set(row.key, value);
        byScope.set(row.scope, scope);
      } catch {
        // A malformed preference does not invalidate the other scopes.
      }
    }
    return [...byScope.values()].map((scope) => readState((key) => scope.get(key)));
  });
  if (states?.length) return states;
  const legacy = await readFile(path.join(root, ".codex-global-state.json"), "utf8")
    .then(jsonObject, () => undefined);
  return legacy ? [readState((key) => legacy[key])] : [];
}

/** Desktop project membership can be newer than the working directory in a rollout. */
export async function applyCodexDesktopProjects(root: string, sessions: Map<string, ExternalSessionSummary>) {
  const visited = new Set<string>();
  const projectless = new Set<string>();
  for (const state of await desktopProjectStates(root)) {
    if (Array.isArray(state.projectless)) {
      for (const id of state.projectless) if (typeof id === "string") projectless.add(id);
    }
    const projects = object(state.projects);
    if (!projects) continue;
    for (const [id, value] of Object.entries(object(state.assignments) ?? {})) {
      const session = sessions.get(id);
      if (!session || visited.has(id)) continue;
      const assignment = object(value);
      const projectId = string(assignment?.projectId);
      if (assignment?.projectKind !== "local" || !projectId) continue;
      const project = object(projects[projectId]);
      if (!project) continue;
      const projectPath = Array.isArray(project.rootPaths)
        ? project.rootPaths.find((value): value is string => typeof value === "string" && path.isAbsolute(value))
        : undefined;
      session.projectLabel = string(project.name) ?? session.projectLabel;
      session.projectPath = projectPath ?? session.projectPath;
      visited.add(id);
    }
  }
  for (const id of projectless) {
    const session = sessions.get(id);
    if (!session || visited.has(id) || session.projectLabel) continue;
    session.projectPath = null;
  }
}
