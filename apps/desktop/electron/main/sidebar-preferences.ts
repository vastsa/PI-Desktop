import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const FILE = "sidebar-preferences.json";
const MAX_BYTES = 2 * 1024 * 1024;
const pendingArchiveOverrides = new Map<string, Map<string, { archived: boolean; autoArchived?: true; autoArchiveExemptThrough?: number }>>();

function serialize(value: unknown): string {
  const record = (item: unknown) => !!item && typeof item === "object" && !Array.isArray(item);
  const fields = value as { openProjectPaths?: unknown; sessionMeta?: unknown; projectMeta?: unknown; sessionView?: unknown } | null;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || !Array.isArray(fields?.openProjectPaths) || !record(fields?.sessionMeta)
    || !record(fields?.projectMeta) || !record(fields?.sessionView)) {
    throw new Error("Invalid sidebar preferences");
  }
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("Sidebar preferences exceed the size limit");
  return json;
}

export function readSidebarBackup(dataDir: string): unknown {
  let raw: string;
  try { raw = readFileSync(join(dataDir, FILE), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  // A damaged backup is not permission to replace it with an empty renderer cache.
  const value: unknown = JSON.parse(raw);
  serialize(value);
  return value;
}

export function writeSidebarBackup(
  dataDir: string,
  value: unknown,
  options: { explicitArchiveSessionIds?: readonly string[] } = {},
): void {
  serialize(value);
  const incoming = value as { sessionMeta: Record<string, unknown>; [key: string]: unknown };
  const overrides = pendingArchiveOverrides.get(dataDir);
  const explicitArchiveSessionIds = new Set(options.explicitArchiveSessionIds ?? []);
  const acknowledgedOverrideIds = new Set<string>();
  let sessionMeta = incoming.sessionMeta;
  if (overrides?.size) {
    sessionMeta = { ...sessionMeta };
    for (const [sessionId, override] of overrides) {
      // LAN organization writes carry an explicit user action. A queued plugin
      // update protects against stale renderer snapshots, but must not win over
      // a newer archive/restore action.
      if (explicitArchiveSessionIds.has(sessionId)) continue;
      const candidate = sessionMeta[sessionId];
      const candidateMeta = candidate && typeof candidate === "object" && !Array.isArray(candidate)
        ? candidate as Record<string, unknown>
        : {};
      if (candidateMeta.archived === override.archived) {
        acknowledgedOverrideIds.add(sessionId);
      } else {
        const merged: Record<string, unknown> = { ...candidateMeta, archived: override.archived };
        if (override.autoArchived) merged.autoArchived = true;
        else delete merged.autoArchived;
        if (typeof override.autoArchiveExemptThrough === "number") {
          merged.autoArchiveExemptThrough = override.autoArchiveExemptThrough;
        } else delete merged.autoArchiveExemptThrough;
        sessionMeta[sessionId] = merged;
      }
    }
  }
  const json = serialize({ ...incoming, sessionMeta });
  mkdirSync(dataDir, { recursive: true });
  const temporary = join(dataDir, `.sidebar-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(fd, json); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temporary, join(dataDir, FILE));
    if (process.platform !== "win32") {
      const directory = openSync(dataDir, "r");
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
    for (const sessionId of acknowledgedOverrideIds) overrides?.delete(sessionId);
    for (const sessionId of explicitArchiveSessionIds) overrides?.delete(sessionId);
    if (overrides && !overrides.size) pendingArchiveOverrides.delete(dataDir);
  } finally {
    try { unlinkSync(temporary); } catch { /* The completed rename already consumed it. */ }
  }
}

/** Commit a session archive flag before notifying renderers that it changed. */
export function setSessionArchivedInSidebarBackup(
  dataDir: string,
  sessionId: string,
  archived: boolean,
  updatedAt?: unknown,
): boolean {
  const current = readSidebarBackup(dataDir) as {
    sessionMeta?: Record<string, unknown>;
    [key: string]: unknown;
  } | null;
  const preferences = current ?? {
    openProjectPaths: [],
    projectSort: "manual",
    projectMeta: {},
    sessionView: { sort: "updated", archived: false },
    sessionMeta: {},
  };
  const previous = preferences.sessionMeta?.[sessionId];
  const previousMeta = previous && typeof previous === "object" && !Array.isArray(previous)
    ? previous as Record<string, unknown>
    : {};
  if ((previousMeta.archived === true) === archived) return false;
  const nextMeta: Record<string, unknown> = { ...previousMeta, archived };
  if (archived) {
    delete nextMeta.autoArchiveExemptThrough;
    delete nextMeta.autoArchived;
  } else {
    if (previousMeta.autoArchived === true) {
      const activity = typeof updatedAt === "string" ? Date.parse(updatedAt) : NaN;
      nextMeta.autoArchiveExemptThrough = Number.isFinite(activity) ? activity : Date.now();
    }
    delete nextMeta.autoArchived;
  }
  const overrides = pendingArchiveOverrides.get(dataDir) ?? new Map();
  const previousOverride = overrides.get(sessionId);
  overrides.delete(sessionId);
  try {
    writeSidebarBackup(dataDir, {
      ...preferences,
      sessionMeta: {
        ...preferences.sessionMeta,
        [sessionId]: nextMeta,
      },
    });
  } catch (error) {
    if (previousOverride) overrides.set(sessionId, previousOverride);
    if (overrides.size) pendingArchiveOverrides.set(dataDir, overrides);
    throw error;
  }
  overrides.set(sessionId, {
    archived,
    ...(typeof nextMeta.autoArchived === "boolean" ? { autoArchived: true as const } : {}),
    ...(typeof nextMeta.autoArchiveExemptThrough === "number"
      ? { autoArchiveExemptThrough: nextMeta.autoArchiveExemptThrough }
      : {}),
  });
  pendingArchiveOverrides.set(dataDir, overrides);
  return true;
}
