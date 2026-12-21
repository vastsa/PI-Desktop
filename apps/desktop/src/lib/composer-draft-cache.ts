import type {
  ComposerDraftFileReference,
  ComposerDraftSnapshot,
  ComposerPluginPart,
} from "./composer-smart-stop";
import { normalizeProjectPath } from "./sidebar-session-groups.ts";

type CachedComposerDraft = ComposerDraftSnapshot & {
  /** Workspace that owned relative file references when the draft was captured. */
  workspacePath?: string;
};

/**
 * Renderer-memory composer drafts (D301).
 *
 * The cache is module-scoped rather than a Composer `useRef` so a remount —
 * empty-home ↔ docked, chat ↔ Settings/Plugins, or the window hiding and
 * showing — restores the same session slot instead of starting empty.
 * Nothing here is written to disk; a full renderer reload still starts blank,
 * matching the in-memory contract in the component spec.
 */
export const HOME_DRAFT_KEY = "__home__";

export type ComposerDraftFileInput = {
  size?: number;
  localReference?: string;
  lineRange?: import("@pi-desktop/shared").FileLineRange;
  sessionId?: string;
  path: string;
  name: string;
  kind?: ComposerDraftFileReference["kind"];
  mimeType?: string;
  token?: string;
  plugin?: ComposerPluginPart;
};

/** The draft-snapshot form of a live reference: its fields without session or id. */
export function draftFileReference({
  size,
  localReference,
  path,
  name,
  kind,
  mimeType,
  token,
  plugin,
  lineRange,
}: ComposerDraftFileInput): ComposerDraftFileReference {
  return {
    ...(size !== undefined ? { size } : {}),
    ...(localReference ? { localReference } : {}),
    path,
    name,
    kind,
    ...(mimeType ? { mimeType } : {}),
    ...(token ? { token } : {}),
    ...(plugin ? { plugin } : {}),
    ...(lineRange ? { lineRange } : {}),
  };
}

function samePluginPart(a?: ComposerPluginPart, b?: ComposerPluginPart): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind || a.pluginId !== b.pluginId) return false;
  switch (a.kind) {
    case "mark":
      return a.send === (b as typeof a).send;
    case "fold":
      return a.send === (b as typeof a).send && a.count === (b as typeof a).count;
    case "attachment":
      return a.id === (b as typeof a).id && a.size === (b as typeof a).size;
  }
}

export function sameFileLineRange(a: ComposerDraftFileInput["lineRange"], b: ComposerDraftFileInput["lineRange"]): boolean {
  return a === b || Boolean(a && b && a.start === b.start && a.end === b.end &&
    a.mtimeMs === b.mtimeMs && a.size === b.size && a.selectionSha256 === b.selectionSha256);
}

/** Whether two references are the same draft content, whatever their session or id. */
export function sameDraftFileReference(
  a: ComposerDraftFileInput,
  b: ComposerDraftFileInput,
): boolean {
  return (
    a.path === b.path &&
    a.name === b.name &&
    a.kind === b.kind &&
    a.mimeType === b.mimeType &&
    a.size === b.size &&
    a.localReference === b.localReference &&
    a.token === b.token &&
    sameFileLineRange(a.lineRange, b.lineRange) &&
    samePluginPart(a.plugin, b.plugin)
  );
}

const cache = new Map<string, CachedComposerDraft>();
// Draft text is serialized lazily, but its proposal owner is captured on edit.
const proposalOwners = new Map<string, string>();

export function draftProposalId(key: string): string | undefined {
  return proposalOwners.get(key);
}

export function bindRevisionDraft(key: string, text: string, proposalId?: string): void {
  if (!text.length) proposalOwners.delete(key);
  else if (proposalId && !proposalOwners.has(key)) proposalOwners.set(key, proposalId);
}

const revisions = new Map<string, number>();
let revisionCounter = 0;

export function draftKeyForSession(
  sessionId: string | null | undefined,
  workspacePath?: string | null,
): string {
  if (sessionId != null) return sessionId;
  const project = normalizeProjectPath(workspacePath);
  return project ? `${HOME_DRAFT_KEY}:${project}` : HOME_DRAFT_KEY;
}

export function isHomeDraftKey(key: string): boolean {
  return key === HOME_DRAFT_KEY || key.startsWith(`${HOME_DRAFT_KEY}:`);
}

/** Session id stored on file-reference rows for this cache key. */
export function draftOwnerSessionId(key: string): string {
  return isHomeDraftKey(key) ? "" : key;
}

export function snapshotComposerDraft(
  text: string,
  fileReferences: readonly ComposerDraftFileInput[],
  key: string,
  workspacePath?: string,
): CachedComposerDraft {
  const owner = draftOwnerSessionId(key);
  const snapshot: CachedComposerDraft = {
    text,
    fileReferences: fileReferences
      .filter((fileReference) => (fileReference.sessionId ?? "") === owner)
      .map(draftFileReference),
  };
  if (workspacePath !== undefined) snapshot.workspacePath = workspacePath;
  return snapshot;
}

export function readComposerDraft(key: string): CachedComposerDraft | undefined {
  return cache.get(key);
}

/** Read a stable per-key version, assigning a unique baseline when first seen. */
export function readComposerDraftRevision(key: string): number {
  let revision = revisions.get(key);
  if (revision === undefined) {
    revision = ++revisionCounter;
    revisions.set(key, revision);
  }
  return revision;
}

/** Mark a real draft edit with a globally unique, monotonically increasing version. */
export function markComposerDraftEdited(key: string): number {
  const revision = ++revisionCounter;
  revisions.set(key, revision);
  return revision;
}

export function writeComposerDraft(
  key: string,
  snapshot: ComposerDraftSnapshot,
  workspacePath?: string,
): void {
  const existing = cache.get(key);
  const next: CachedComposerDraft = {
    ...snapshot,
    fileReferences: snapshot.fileReferences.map((reference) => ({ ...reference })),
  };
  if (workspacePath !== undefined) {
    next.workspacePath = workspacePath;
  } else if (existing?.workspacePath !== undefined && next.workspacePath === undefined) {
    next.workspacePath = existing.workspacePath;
  }
  cache.set(key, next);
}

export function captureComposerDraft(
  key: string,
  text: string,
  fileReferences: readonly ComposerDraftFileInput[],
  workspacePath?: string,
): CachedComposerDraft {
  const snapshot = snapshotComposerDraft(text, fileReferences, key, workspacePath);
  cache.set(key, snapshot);
  return snapshot;
}

export function deleteComposerDraft(key: string): void {
  cache.delete(key);
  proposalOwners.delete(key);
}

/**
 * Session that should receive the home draft after New Task / materialize.
 *
 * The Composer persists the outgoing home slot on every key change, which
 * would otherwise put the typed text back after the store has already moved it.
 * `flushScheduledHomeDraftAdopt` runs after that persist so the live snapshot
 * lands on the new session and the home slot stays empty.
 */
let scheduledHomeAdopt: { sessionId: string; homeKey: string } | null = null;

/**
 * Move typed home-composer content onto a session that was just created.
 *
 * New Task reveals the empty home before `session.create` returns, so any
 * keystrokes in that interval land in the home slot. They belong to the new
 * session, not to a later startup draft. A non-empty home snapshot wins over
 * an earlier copy of the same slot.
 */
export function adoptHomeDraftForSession(sessionId: string, homeKey = HOME_DRAFT_KEY): void {
  if (!sessionId) return;
  const home = cache.get(homeKey);
  cache.delete(homeKey);
  if (!home) return;
  if (!home.text && home.fileReferences.length === 0) return;
  writeComposerDraft(sessionId, home);
}

export function scheduleHomeDraftAdopt(sessionId: string, workspacePath?: string | null): void {
  if (!sessionId) return;
  const homeKey = draftKeyForSession(undefined, workspacePath);
  scheduledHomeAdopt = { sessionId, homeKey };
  adoptHomeDraftForSession(sessionId, homeKey);
}

export function flushScheduledHomeDraftAdopt(sessionId: string, homeKey = HOME_DRAFT_KEY): void {
  if (scheduledHomeAdopt?.sessionId !== sessionId || scheduledHomeAdopt.homeKey !== homeKey) return;
  scheduledHomeAdopt = null;
  adoptHomeDraftForSession(sessionId, homeKey);
}

export function pruneComposerDrafts(keep: Iterable<string>): void {
  const retain = new Set(keep);
  for (const key of cache.keys()) {
    if (!retain.has(key) && !isHomeDraftKey(key)) cache.delete(key);
  }
  for (const key of proposalOwners.keys()) {
    if (!retain.has(key)) proposalOwners.delete(key);
  }
  for (const key of revisions.keys()) {
    if (!retain.has(key) && !isHomeDraftKey(key)) revisions.delete(key);
  }
}

/** Test-only: drop every slot so cases cannot leak into one another. */
export function resetComposerDraftCache(): void {
  cache.clear();
  revisions.clear();
  proposalOwners.clear();
  scheduledHomeAdopt = null;
}
