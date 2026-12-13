import type { RemoteWorkspace, UserSkillRecord } from "@pi-desktop/shared";

type SkillScope = { remote: RemoteWorkspace; records: Map<string, UserSkillRecord> };
const scopes = new WeakMap<Map<string, string | null>, Map<string, SkillScope>>();

/** Share the lifetime of the owning session registry, never a process-wide session id. */
export function sessionSkillScopes(projects: Map<string, string | null>) {
  let registry = scopes.get(projects);
  if (!registry) {
    registry = new Map();
    scopes.set(projects, registry);
  }
  return registry;
}
