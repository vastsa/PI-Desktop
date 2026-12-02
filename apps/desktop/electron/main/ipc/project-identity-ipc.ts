import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { IPC, type ProjectRecord } from "@pi-desktop/shared";

type IdentityRegistrar = {
  handle: (channel: string, fn: (...args: any[]) => Promise<any>) => void;
};

type IdentityHostGetter = () => { call: (method: string) => Promise<unknown> } | null;

/**
 * Resolve raw persisted spellings onto Host-confirmed project identities.
 * Alias confirmation is native filesystem resolution plus the projects
 * table, never renderer-side case folding: two spellings of the same local
 * directory realpath to identical strings (the on-disk casing on Windows),
 * while distinct case-sensitive directories stay apart, and only a Host
 * project row turns a resolution into an identity. A spelling that cannot
 * be resolved or matches no row stays unconfirmed (null) and keeps its own
 * sidebar entry.
 */
export function registerProjectIdentityIpc(
  registrar: IdentityRegistrar,
  getHost: IdentityHostGetter,
): void {
  registrar.handle(IPC.invoke.projectIdentities, async (input: { rawPaths?: unknown } = {}) => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const requested = [...new Set((Array.isArray(input.rawPaths) ? input.rawPaths : [])
      .filter((p): p is string => typeof p === "string" && isAbsolute(p)
        && p.length <= 4096 && !/[\u0000-\u001f]/.test(p)))];
    const { projects } = (await host.call("projects.list")) as { projects?: ProjectRecord[] };
    const byReal = new Map<string, ProjectRecord>();
    await Promise.all((projects ?? []).map(async (project) => {
      if (typeof project?.path !== "string") return;
      const real = await realpath(project.path).catch(() => null);
      if (real && !byReal.has(real)) byReal.set(real, project);
    }));
    const identities: Record<string, { id: number; path: string } | null> = {};
    await Promise.all(requested.map(async (raw) => {
      const real = await realpath(raw).catch(() => null);
      const hit = real ? byReal.get(real) : undefined;
      identities[raw] = hit ? { id: hit.id, path: hit.path } : null;
    }));
    return { identities };
  });
}
