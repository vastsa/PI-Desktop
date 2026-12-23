import { readdir, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { join } from "node:path";
import { isDeniedFsPath, isFsPathInScope, matchFsGlob } from "@pi-desktop/plugin-sdk";

export type WorkspaceGlobOptions = {
  root: string;
  pattern: string;
  maxMatches: number;
  skipDirs: ReadonlySet<string>;
  scope: readonly string[];
  userSelectedRoot: boolean;
  isProtectedPath: (full: string) => boolean;
  /** Re-check load, workspace, invocation and permission state after each await. */
  ensureCurrent: () => void;
};

export type WorkspaceGlobResult = {
  matches: string[];
  directories: number;
  entries: number;
  skippedDirs: number;
  truncated: boolean;
  durationMs: number;
};

/**
 * Non-blocking workspace walk for `pi.fs.glob`, with the read-policy guards
 * applied to every candidate. Directory and metadata reads await so the main
 * process can keep answering plugin host heartbeats, and the broker re-checks
 * currentness after every await. Scan counters travel with the result so the
 * audit can explain a slow tree without probing the filesystem again.
 */
export async function walkWorkspaceGlob({
  root,
  pattern,
  maxMatches,
  skipDirs,
  scope,
  userSelectedRoot,
  isProtectedPath,
  ensureCurrent,
}: WorkspaceGlobOptions): Promise<WorkspaceGlobResult> {
  const startedAt = Date.now();
  const matches: string[] = [];
  let directories = 0;
  let entries = 0;
  let skippedDirs = 0;

  // Slow workspace I/O must not hold up the plugin host's heartbeat.
  const visit = async (dir: string, rel = ""): Promise<void> => {
    if (matches.length >= maxMatches) return;
    let names: string[] = [];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    directories += 1;
    ensureCurrent();
    for (const entry of names) {
      if (matches.length >= maxMatches) return;
      entries += 1;
      const full = join(dir, entry);
      const nextRel = rel ? `${rel}/${entry}` : entry;
      ensureCurrent();
      let st: Stats;
      try {
        st = await stat(full);
      } catch {
        continue;
      }
      ensureCurrent();
      if (st.isDirectory()) {
        // Skipped rather than filtered: walking a node_modules tree to discard
        // every hit is the slow way to return nothing.
        if (skipDirs.has(entry) || isProtectedPath(full)) {
          skippedDirs += 1;
          continue;
        }
        await visit(full, nextRel);
        continue;
      }
      if (!matchFsGlob(nextRel, pattern)) continue;
      if (isDeniedFsPath(nextRel)) continue;
      // A name is a read too: what the plugin may not open, it may not learn
      // the existence of.
      if (isProtectedPath(full)) continue;
      if (!userSelectedRoot && !isFsPathInScope(nextRel, scope)) continue;
      matches.push(nextRel);
    }
  };

  await visit(root);
  ensureCurrent();
  return {
    matches,
    directories,
    entries,
    skippedDirs,
    truncated: matches.length >= maxMatches,
    durationMs: Date.now() - startedAt,
  };
}
