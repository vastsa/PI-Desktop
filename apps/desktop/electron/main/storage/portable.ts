import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { contains } from "./files";
import {
  PORTABLE_JOURNALS, PORTABLE_ORIGIN as ORIGIN, STORAGE_PREFERENCE_FILE, readStoragePreferences, writeStoragePreferences,
  type PortableOrigin, type PortablePointer, type StoragePreferences, type StorageRoots,
} from "./preferences";
import { sameStoragePath, sameStorageRoots } from "./startup-recovery";

const invalid = () => new Error("Invalid portable storage. Restore the complete portable folder before starting.");

type Location = { launcher: string; anchor: string; agentDir: string; agentsDir: string };
export type PortableStorage = Location & {
  file: string;
  preferences: StoragePreferences;
  origin: PortableOrigin;
};

function directory(path: string): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  if (!entry.isDirectory() || entry.isSymbolicLink() || !sameStoragePath(realpathSync.native(path), path)) throw invalid();
  return true;
}

function requireDirectory(path: string): void {
  if (!directory(path)) throw invalid();
  accessSync(path, constants.R_OK | constants.W_OK);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readRecord(path: string): Record<string, unknown> {
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.size > 64 * 1024) throw invalid();
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!record(value)) throw invalid();
  return value;
}

function readRoots(value: unknown): StorageRoots {
  if (!record(value) || Object.keys(value).length !== 2) throw invalid();
  if (typeof value.data !== "string" || typeof value.browser !== "string") throw invalid();
  return { data: value.data, browser: value.browser };
}

function decodePath(launcher: string, value: string): string {
  if (isAbsolute(value) && resolve(value) === value) return value;
  const parts = value.split("/");
  if (parts.some((part) => !part || /[\\:\0]|[. ]$/.test(part))) throw invalid();
  const result = resolve(launcher, ...parts);
  if (!contains(launcher, result)) throw invalid();
  return result;
}

function encodePath(launcher: string, path: string): string {
  return contains(launcher, path) ? relative(launcher, path).split(sep).join("/") : path;
}

function overlaps(left: string, right: string): boolean {
  return contains(left, right) || contains(right, left);
}

function validatePair(location: Location, roots: StorageRoots): void {
  if (basename(roots.data) !== "data" || basename(roots.browser) !== "browser") throw invalid();
  if (dirname(roots.data) !== dirname(roots.browser)) throw invalid();
  for (const root of [roots.data, roots.browser]) {
    if (overlaps(location.anchor, root) || overlaps(location.agentDir, root) || overlaps(location.agentsDir, root)
      || contains(root, location.launcher)) throw invalid();
    requireDirectory(root);
  }
}

// A portable pointer selects a pair, never maintenance work. Even the same
// profile at another path must not inherit a pending job or backup authority.
function journal(location: Location, id: string): string {
  const parent = join(location.anchor, PORTABLE_JOURNALS);
  directory(parent); // Reject junctions even when no journal exists yet.
  const launcher = process.platform === "win32" ? location.launcher.toLowerCase() : location.launcher;
  const key = createHash("sha256").update(launcher).update(id).digest("hex");
  const file = join(parent, `${key}.json`);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw invalid();
  return file;
}

function publish(location: Location, roots: StorageRoots, id: string, stagingDir = roots.data): PortableOrigin {
  const { launcher } = location;
  const origin: PortableOrigin = { version: 1, id, data: roots.data };
  const path = join(roots.data, ORIGIN);
  if (lstatSync(path, { throwIfNoEntry: false })) {
    if (!sameStoragePath(readOrigin(roots.data, id).data, roots.data)) throw invalid();
  } else writeStoragePreferences(path, origin, stagingDir);
  writeStoragePreferences(join(launcher, STORAGE_PREFERENCE_FILE), {
    version: 2, id, roots: { data: encodePath(launcher, roots.data), browser: encodePath(launcher, roots.browser) },
  });
  return origin;
}

// The launcher pointer has already committed. A local cleanup failure cannot
// roll it back or be reported as a failed copy against the old profile.
function retireJournal(retire: () => void): void {
  try { retire(); }
  catch { console.warn("Portable storage was published, but local journal cleanup failed."); }
}

// Reserve an identity locally before touching the medium. Never infer it from
// an origin supplied by the portable folder itself.
function enrollmentId(claim: string, roots: StorageRoots, fresh: boolean): string {
  if (lstatSync(claim, { throwIfNoEntry: false })) {
    const saved = parsePointer(readRecord(claim));
    if (!sameStorageRoots(saved.roots, roots)) throw invalid();
    return saved.id;
  }
  if (fresh && readdirSync(dirname(roots.data)).length) throw invalid();
  if (!fresh && lstatSync(join(roots.data, ORIGIN), { throwIfNoEntry: false })) throw invalid();
  const id = randomUUID();
  writeStoragePreferences(claim, { version: 2, id, roots });
  return id;
}

function ensureDirectory(path: string): void {
  if (!directory(path)) mkdirSync(path, { mode: 0o700 });
  requireDirectory(path);
}

function prepareFreshPair(location: Location, roots: StorageRoots): void {
  const paths = [roots.data, roots.browser, location.agentDir, location.agentsDir];
  const allowed = paths.map((path) => basename(path));
  if (readdirSync(dirname(roots.data)).some((name) => !allowed.includes(name))) throw invalid();
  for (const path of paths) {
    if (!directory(path)) continue;
    if (readdirSync(path).some((name) => path !== roots.data || name !== ORIGIN)) throw invalid();
  }
  ensureDirectory(roots.data);
  ensureDirectory(roots.browser);
  validatePair(location, roots);
}

type Enrollment = { kind: "fresh" | "v1"; preferences?: never } | { kind: "settings"; preferences: StoragePreferences };

function initialize(location: Location, roots: StorageRoots, source: Enrollment): PortableStorage {
  const fresh = source.kind === "fresh";
  if (!fresh) validatePair(location, roots);
  const claim = journal(location, `enroll:${source.kind}`);
  const id = enrollmentId(claim, roots, fresh);
  const file = journal(location, id);
  // A stale enrollment claim must not grant a new profile an old job.
  if (!source.preferences && lstatSync(file, { throwIfNoEntry: false })) throw invalid();
  if (fresh) prepareFreshPair(location, roots);
  ensureDirectory(location.agentDir);
  ensureDirectory(location.agentsDir);
  const { preferences } = source;
  // Only a completed local Settings migration may carry backup history.
  if (preferences) writeStoragePreferences(file, preferences);
  // Stage beside the launcher so a torn temporary write never makes an
  // otherwise empty data directory indistinguishable from foreign data.
  const origin = publish(location, roots, id, location.launcher);
  retireJournal(() => unlinkSync(claim));
  return { ...location, file, origin, preferences: preferences ?? { version: 1, roots, backups: [] } };
}

function unusedDefault(data: string, file: string): boolean {
  const entry = lstatSync(data, { throwIfNoEntry: false });
  // A persisted location with missing data needs the normal recovery prompt.
  if (!entry) return !lstatSync(file, { throwIfNoEntry: false });
  return entry.isDirectory() && !entry.isSymbolicLink() && readdirSync(data).length === 0;
}

function initializeDefault(location: Location, marker: string, defaults: StorageRoots): PortableStorage | undefined {
  const file = join(location.anchor, STORAGE_PREFERENCE_FILE);
  const local = readStoragePreferences(file, defaults);
  if (local.pending || local.failedMigration) return undefined;
  const roots = { data: join(marker, "data"), browser: join(marker, "browser") };
  if (sameStorageRoots(local.roots, roots)) return initialize(location, roots, { kind: "settings", preferences: local });
  if (!sameStorageRoots(local.roots, defaults) || overlaps(marker, defaults.data)) return undefined;
  if (!unusedDefault(defaults.data, file)) return undefined;
  return initialize(location, roots, { kind: "fresh" });
}

function adopt(location: Location, value: Record<string, unknown>): PortableStorage {
  // The user copied their existing Settings pointer here. Do not follow an
  // external path, copy a machine profile, or import any maintenance state.
  if (Object.keys(value).some((key) => !["version", "roots", "backups"].includes(key))) throw invalid();
  const roots = readRoots(value.roots);
  if (!Array.isArray(value.backups) || !isAbsolute(roots.data) || !isAbsolute(roots.browser)) throw invalid();
  if (!contains(location.launcher, roots.data) || !contains(location.launcher, roots.browser)) throw invalid();
  return initialize(location, { data: resolve(roots.data), browser: resolve(roots.browser) }, { kind: "v1" });
}

function readOrigin(path: string, id: string): PortableOrigin {
  const value = readRecord(join(path, ORIGIN));
  if (value.version !== 1 || value.id !== id || Object.keys(value).length !== 3) throw invalid();
  const data = value.data;
  if (typeof data !== "string" || !isAbsolute(data) || resolve(data) !== data || basename(data) !== "data") throw invalid();
  return { version: 1, id, data };
}

function resume(location: Location, pointer: PortablePointer): PortableStorage {
  const { launcher } = location;
  const roots = { data: decodePath(launcher, pointer.roots.data), browser: decodePath(launcher, pointer.roots.browser) };
  const file = journal(location, pointer.id);
  // Require a local, committed Settings selection before probing external paths.
  const local = lstatSync(file, { throwIfNoEntry: false }) ? readStoragePreferences(file, roots) : undefined;
  if (!local && (!contains(launcher, roots.data) || !contains(launcher, roots.browser))) throw invalid();
  if (local && !sameStorageRoots(local.roots, roots)) throw invalid();
  validatePair(location, roots);
  requireDirectory(location.agentDir);
  requireDirectory(location.agentsDir);
  const origin = readOrigin(roots.data, pointer.id);
  const preferences: StoragePreferences = local ?? { version: 1, roots, backups: [] };
  return { ...location, file, origin, preferences };
}

/** No marker: retain the existing installation's profile and recovery flow. */
export function loadPortableStorage(dir: string, defaults: StorageRoots): PortableStorage | undefined {
  const launcher = realpathSync.native(dir);
  const marker = join(launcher, "portable-data");
  const pointer = join(launcher, STORAGE_PREFERENCE_FILE);
  const present = lstatSync(pointer, { throwIfNoEntry: false });
  if (!directory(marker)) {
    if (present && readRecord(pointer).version === 2) throw invalid();
    return undefined;
  }
  const location = {
    launcher, anchor: realpathSync.native(defaults.browser),
    agentDir: join(marker, "agent"), agentsDir: join(marker, "agents"),
  };
  if (overlaps(location.anchor, launcher)) throw invalid();
  requireDirectory(launcher);
  requireDirectory(marker);
  if (!present) return initializeDefault(location, marker, defaults);
  const value = readRecord(pointer);
  if (value.version === 1) return adopt(location, value);
  return resume(location, parsePointer(value));
}

function parsePointer(value: Record<string, unknown>): PortablePointer {
  if (value.version !== 2 || Object.keys(value).length !== 3) throw invalid();
  if (typeof value.id !== "string" || !/^[a-f0-9-]{36}$/.test(value.id)) throw invalid();
  return { version: 2, id: value.id, roots: readRoots(value.roots) };
}

/** A move changes the matching prefix, not the location we are allowed to open. */
export async function rebasePortableStorage(state: PortableStorage, relocate: (from: string, to: string) => Promise<void>): Promise<void> {
  const { data } = state.preferences.roots;
  if (sameStoragePath(state.origin.data, data)) return;
  if (overlaps(state.origin.data, data)) throw invalid();
  state.preferences = { version: 1, roots: state.preferences.roots, backups: [] };
  writeStoragePreferences(state.file, state.preferences);
  await relocate(state.origin.data, data);
  writeStoragePreferences(join(data, ORIGIN), { ...state.origin, data });
}

/** Prepare the new local journal first. The portable pointer is the commit point. */
export function commitPortableMigration(state: PortableStorage, next: StoragePreferences): void {
  validatePair(state, next.roots);
  const id = randomUUID();
  writeStoragePreferences(journal(state, id), next);
  publish(state, next.roots, id);
  retireJournal(() => writeStoragePreferences(state.file, {
    ...state.preferences, pending: undefined, failedMigration: undefined,
  }));
}

/** A Settings migration may have left both launchers using the same pair. */
export function otherProfileRoots(defaults: StorageRoots, preferences: StoragePreferences, portable?: PortableStorage): string[] {
  if (portable) {
    const installed = readStoragePreferences(join(defaults.browser, STORAGE_PREFERENCE_FILE), defaults);
    return [installed.roots.data, installed.roots.browser];
  }
  // An installation cannot prove that a movable launcher has retired its pair.
  const protectedRoots: string[] = [];
  for (const pair of preferences.backups) {
    if (lstatSync(join(pair.data, ORIGIN), { throwIfNoEntry: false })) protectedRoots.push(pair.data, pair.browser);
  }
  return protectedRoots;
}
