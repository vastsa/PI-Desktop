import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { normalizeProjectKey, type LanMeta, type LanOrganizationStore } from "@pi-desktop/host-runtime";

/**
 * Names, pins and archives of this Host's projects and conversations. Desktop
 * keeps them with its sidebar; a Host without one keeps them in a file of its
 * own. Reads and writes are synchronous, so an archive and a send that race
 * each other see one order.
 */
export function createFileOrganization(dataDir: string): LanOrganizationStore {
  const directory = join(dataDir, "aiuo-host");
  const path = join(directory, "organization.json");
  let meta: LanMeta | null = null;
  const load = (): LanMeta => {
    if (meta) return meta;
    try {
      const value = JSON.parse(readFileSync(path, "utf8")) as Partial<LanMeta> | null;
      meta = { projectMeta: { ...value?.projectMeta }, sessionMeta: { ...value?.sessionMeta } };
    } catch (error) {
      // A damaged file is reported, not replaced with an empty one.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      meta = { projectMeta: {}, sessionMeta: {} };
    }
    return meta;
  };
  return {
    read: () => structuredClone(load()),
    patch({ kind, key, patch }) {
      const next = structuredClone(load());
      const bucket: Record<string, object> = kind === "project" ? next.projectMeta : next.sessionMeta;
      const id = kind === "project" ? normalizeProjectKey(key) : key;
      bucket[id] = { ...bucket[id], ...patch };
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(temp, path);
      meta = next;
    },
  };
}
