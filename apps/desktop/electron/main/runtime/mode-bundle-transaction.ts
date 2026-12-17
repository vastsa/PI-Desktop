import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, mkdir, open, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isModeId, MODE_BUNDLE_FILE, MODE_DOCUMENT_FILE, MODE_LIMITS } from "@pi-desktop/shared";
import {
  bundleError, code, errorMessage, inspectModeDirectory, inspectModeFile, invalid, readModeBytes, statIfPresent,
  referencePath, sameEntry, sameVersion,
} from "./mode-bundle-files";

// Siblings of mode directories, never a journal supplied *by* a bundle.
export const MODE_JOURNAL_PREFIX = ".mode-bundle-txn-";
export const COPY_PREFIX = MODE_JOURNAL_PREFIX + "copy-";
const copyJournal = (destination: string) => join(dirname(destination), COPY_PREFIX + basename(destination));
const PREPARE = "prepare.json";
const PENDING = "pending.json";
const LINK_PROBE = "link-probe";
const SETTLED = "settled.json";
const MAX_LOG_BYTES = 512 * 1024;
const MAX_ENTRIES = 2 * MODE_LIMITS.bundleFiles;
const MAX_FILE_BYTES = MODE_LIMITS.bundleBytes;
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const caseKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
const journalPath = (modeDir: string) => join(dirname(modeDir), MODE_JOURNAL_PREFIX + hash(caseKey(basename(modeDir))));

type Identity = Pick<Stats, "dev" | "ino">;
type Image = Identity & { mode: number; mtimeMs: number; digest: string };
type Entry = { reference: string; parent: Identity; before: Image | null; after: Image | null; keep: boolean };
type Journal = { version: 1; directory: Identity; entries: Entry[] };
export type BundleChange = { reference: string; before: Stats | undefined; text?: string | Buffer; mode?: number; keep?: boolean };

export class ModeBundleRecoveryError extends Error {
  readonly errorCode = "MODE_BUNDLE_UNREADABLE";

  constructor(cause: unknown) {
    super(`Mode bundle recovery blocked: ${errorMessage(cause)}`, { cause });
  }
}

const identity = ({ dev, ino }: Identity): Identity => ({ dev, ino });
const image = (info: Stats, bytes: string | Buffer): Image => ({
  ...identity(info), mode: info.mode, mtimeMs: info.mtimeMs, digest: hash(bytes),
});

function isIdentity(value: unknown): value is Identity {
  return !!value && typeof value === "object" && "dev" in value && "ino" in value
    && typeof value.dev === "number" && Number.isFinite(value.dev) && typeof value.ino === "number" && Number.isFinite(value.ino);
}

function isImage(value: unknown): value is Image | null {
  return value === null || (isIdentity(value) && "mode" in value && typeof value.mode === "number"
    && "mtimeMs" in value && typeof value.mtimeMs === "number" && Number.isFinite(value.mtimeMs)
    && "digest" in value && typeof value.digest === "string" && /^[a-f0-9]{64}$/.test(value.digest));
}

function isEntry(value: unknown): value is Entry {
  return !!value && typeof value === "object" && "reference" in value && typeof value.reference === "string"
    && "parent" in value && isIdentity(value.parent) && "before" in value && isImage(value.before)
    && "after" in value && isImage(value.after) && "keep" in value && typeof value.keep === "boolean"
    && (!value.keep || value.after === null);
}

function validateReferences(modeDir: string, entries: readonly { reference: string }[]) {
  const paths = new Set<string>();
  for (const { reference } of entries) {
    referencePath(modeDir, reference);
    const key = reference.toLowerCase();
    if ([...paths].some((path) => path === key || path.startsWith(`${key}/`) || key.startsWith(`${path}/`))) {
      throw invalid(`${reference}: conflicts with another managed path`);
    }
    paths.add(key);
  }
  if (![MODE_BUNDLE_FILE, MODE_DOCUMENT_FILE].some((reference) => paths.has(reference))) {
    throw invalid("the bundle journal has no entry point");
  }
}

function decode(modeDir: string, bytes: Buffer): Journal {
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1
    || !("directory" in value) || !isIdentity(value.directory) || !("entries" in value)
    || !Array.isArray(value.entries) || value.entries.length > MAX_ENTRIES || !value.entries.every(isEntry)) {
    throw invalid("invalid mode bundle journal");
  }
  validateReferences(modeDir, value.entries);
  return { version: 1, directory: value.directory, entries: value.entries };
}

async function checkDirectory(path: string, expected: Identity): Promise<void> {
  const info = await inspectModeDirectory(path);
  if (!info || !sameEntry(info, expected)) throw invalid(`${basename(path)}: directory changed during bundle transaction`);
}

export async function syncDirectory(path: string): Promise<void> {
  // Node cannot open a directory handle for fsync on Windows. Atomic namespace
  // operations still survive process termination; power-loss durability is FS-specific.
  if (process.platform === "win32") return;
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0));
  try { await handle.sync(); } finally { await handle.close(); }
}

async function stage(path: string, text: string | Buffer, mode: number): Promise<Image> {
  const handle = await open(path, "wx", mode & 0o777);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally { await handle.close(); }
  const info = await inspectModeFile(path);
  if (!info) throw invalid("mode bundle journal file disappeared while staging");
  return image(info, text);
}

function matches(file: Awaited<ReturnType<typeof readModeBytes>>, expected: Image | null): boolean {
  return file && expected
    ? sameEntry(file.info, expected) && file.info.mode === expected.mode && file.info.mtimeMs === expected.mtimeMs
      && hash(file.bytes) === expected.digest
    : !file && !expected;
}

function filePaths(modeDir: string, journalDir: string, entry: Entry, index: number) {
  return {
    live: referencePath(modeDir, entry.reference),
    backup: join(journalDir, `old-${index}`),
    staged: join(journalDir, `new-${index}`),
  };
}

function conflict(entry: Entry): never {
  throw invalid(`${entry.reference}: changed outside the bundle transaction; its journal was retained`);
}

async function inspectState(modeDir: string, journalDir: string, journal: Journal, journalInfo: Identity, index: number) {
  const entry = journal.entries[index]!;
  const paths = filePaths(modeDir, journalDir, entry, index);
  await checkDirectory(modeDir, journal.directory);
  await checkDirectory(dirname(paths.live), entry.parent);
  await checkDirectory(journalDir, journalInfo);
  const [currentInfo, oldInfo, nextInfo] = await Promise.all([paths.live, paths.backup, paths.staged].map((path) => inspectModeFile(path, 2)));
  const peer = currentInfo && [oldInfo, nextInfo].find((candidate) => candidate && sameEntry(currentInfo, candidate));
  if ([currentInfo, oldInfo, nextInfo].some((info) => info?.nlink === 2
    && (!peer || peer.nlink !== 2 || currentInfo?.nlink !== 2 || !sameEntry(peer, info)))) conflict(entry);
  async function read(path: string, info: Stats | undefined) {
    const file = info && await readModeBytes(path, MAX_FILE_BYTES, info.nlink);
    if (info && (!file || !sameVersion(file.info, info))) conflict(entry);
    return file;
  }
  const current = await read(paths.live, currentInfo);
  const old = await read(paths.backup, oldInfo);
  const next = await read(paths.staged, nextInfo);
  const original = matches(current, entry.before);
  const replacement = matches(current, entry.after);
  if ((old && !matches(old, entry.before)) || (next && !matches(next, entry.after))) conflict(entry);
  if (entry.keep) {
    if (!original || current?.info.nlink === 2 || old || next) conflict(entry);
  } else {
    if ((current && !original && !replacement) || (entry.before && !original && !old)
      || (entry.after && !replacement && !next) || (current && replacement && entry.before && !old)) conflict(entry);
  }
  return { ...paths, entry, current, old, next, original, replacement };
}

// Link creates only if the live name is absent; a late external file is not replaced.
// Sync the new name before consuming the slot, so a restart can recognize both names.
async function publish(from: string, to: string): Promise<void> {
  await link(from, to);
  await syncDirectory(dirname(to));
  await unlink(from);
  await syncDirectory(dirname(from));
}

async function settle(dir: string): Promise<void> {
  await rename(join(dir, PENDING), join(dir, SETTLED));
  await syncDirectory(dir);
}

// Bind the private namespace to this directory, not just a recognizable name.
const ownerMarker = (info: Identity) => `owner-${hash(JSON.stringify(identity(info)))}`;

async function clean(dir: string, info: Identity, journal?: Journal, copy = false): Promise<void> {
  await checkDirectory(dir, info);
  if (!journal) {
    // A process can stop between creating the capability-probe link and removing it.
    const probe = await inspectModeFile(join(dir, LINK_PROBE), 2);
    if (probe) {
      const source = await inspectModeFile(join(dir, PREPARE), 2);
      if (!source || source.nlink !== 2 || probe.nlink !== 2 || !sameEntry(source, probe)) {
        throw invalid("invalid mode bundle journal probe");
      }
      await unlink(join(dir, LINK_PROBE));
    }
  }
  const names = await readdir(dir);
  // Don't recursively remove arbitrary paths, even in the journal directory.
  for (const name of names) {
    if (name === SETTLED && journal) continue;
    if (copy && name === ownerMarker(info)) continue;
    const slot = /^(new|old)-(0|[1-9][0-9]*)$/.exec(name);
    const index = slot ? Number(slot[2]) : MAX_ENTRIES;
    const expected = journal?.entries[index]?.[slot?.[1] === "old" ? "before" : "after"];
    if (name !== PREPARE && (!slot || index >= MAX_ENTRIES || (journal ? !expected : slot[1] !== "new"))) {
      throw invalid("unexpected entry in the mode bundle journal");
    }
    await checkDirectory(dir, info);
    const path = join(dir, name);
    const file = await inspectModeFile(path);
    if (!file || (expected && !sameEntry(file, expected))) throw invalid("mode bundle journal entry changed");
    await unlink(path);
  }
  await syncDirectory(dir);
  if (journal) await unlink(join(dir, SETTLED));
  if (copy) await rmdir(join(dir, ownerMarker(info)));
  await syncDirectory(dir);
  await rmdir(dir);
  await syncDirectory(dirname(dir));
}

async function rollback(modeDir: string, dir: string, info: Identity, journal: Journal): Promise<void> {
  // Check all paths before changing any of them. On conflicts keep the user's
  // edits and our backups, and do not let the catalog use a mixed generation.
  for (let i = 0; i < journal.entries.length; i++) await inspectState(modeDir, dir, journal, info, i);
  for (let i = journal.entries.length - 1; i >= 0; i--) {
    const state = await inspectState(modeDir, dir, journal, info, i);
    if (state.entry.keep) continue;
    if (state.current && state.replacement) {
      if (state.next) await unlink(state.live);
      else await rename(state.live, state.staged);
      await syncDirectory(dir);
      await syncDirectory(dirname(state.live));
    }
    if (state.old) {
      if (state.original && state.current) {
        await syncDirectory(dirname(state.live));
        await unlink(state.backup);
        await syncDirectory(dir);
      } else {
        await publish(state.backup, state.live);
      }
    }
  }
  for (let i = 0; i < journal.entries.length; i++) {
    const state = await inspectState(modeDir, dir, journal, info, i);
    if (!state.original || state.old) conflict(state.entry);
  }
  await settle(dir);
}

// Copy stages an entire tree inside a private sibling journal. Never follow
// links, publish extra files or recursively unlink unexpected user additions.
async function checkCopyTree(root: string, expected?: ReadonlySet<string>) {
  const pending = [root];
  const dirs: string[] = [];
  const allowed = new Set<string>();
  for (const file of expected ?? []) {
    for (let dir = dirname(file); dir !== root; dir = dirname(dir)) allowed.add(dir);
  }
  while (pending.length) {
    const dir = pending.pop()!;
    if (dirs.length > MODE_LIMITS.bundleFiles * MODE_LIMITS.bundlePathChars || !await inspectModeDirectory(dir)) throw invalid("invalid copy directory");
    dirs.push(dir);
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isDirectory() && (!expected || allowed.has(path))) pending.push(path);
      else if (!item.isFile() || !expected?.has(path)) throw invalid("unexpected file in staged mode copy");
    }
  }
  if (!expected) for (const dir of dirs.reverse()) await rmdir(dir);
}

async function recover(modeDir: string, copy = false): Promise<void> {
  const dir = copy ? copyJournal(modeDir) : journalPath(modeDir);
  if (copy) modeDir = join(dir, "bundle");
  const info = await inspectModeDirectory(dir);
  if (!info) return;
  if (copy && !await inspectModeDirectory(join(dir, ownerMarker(info)))) {
    // Exited just after mkdir or just before rmdir. Never adopt nonempty directories.
    if ((await readdir(dir)).length) throw invalid("unrecognized mode copy journal");
    await rmdir(dir);
    return;
  }
  const pending = await readModeBytes(join(dir, PENDING), MAX_LOG_BYTES);
  const settled = await readModeBytes(join(dir, SETTLED), MAX_LOG_BYTES);
  if (pending && settled) throw invalid("multiple mode bundle journal states");
  const manifest = pending ?? settled;
  const journal = manifest && decode(modeDir, manifest.bytes);
  const staging = copy && await inspectModeDirectory(modeDir);
  if (pending && journal) {
    // A missing tree after rename means publication committed. The final
    // destination may have changed since then; never use it for rollback.
    if (copy && !staging) await settle(dir);
    else await rollback(modeDir, dir, info, journal);
  } else if (settled) await syncDirectory(dir);
  if (staging) {
    await checkDirectory(modeDir, journal?.directory ?? staging);
    await checkCopyTree(modeDir);
  }
  await clean(dir, info, journal, copy);
}

const tails = new Map<string, Promise<void>>();

/** Scope a catalog read (including format selection) or a mutation to one mode generation. */
export function withRecoveredMode<T>(directory: string, use: () => Promise<T>): Promise<T> {
  const modeDir = resolve(directory);
  const key = caseKey(journalPath(modeDir));
  const task = (tails.get(key) ?? Promise.resolve()).then(async () => {
    try {
      await recover(modeDir);
      if (isModeId(basename(modeDir))) await recover(modeDir, true);
    } catch (error) { throw new ModeBundleRecoveryError(error); }
    return use();
  });
  const tail = task.then(() => undefined, () => undefined);
  tails.set(key, tail);
  return task.finally(() => { if (tails.get(key) === tail) tails.delete(key); });
}

/** Must run inside withRecoveredMode. The original file is the byte-preserving backup. */
export async function transactModeBundle(directory: string, changes: BundleChange[], operation: "edit" | "copy" = "edit"): Promise<void> {
  const destination = resolve(directory);
  const copy = operation === "copy";
  const dir = copy ? copyJournal(destination) : journalPath(destination);
  const modeDir = copy ? join(dir, "bundle") : destination;
  if (changes.length > MAX_ENTRIES) throw invalid("too many managed files in the mode bundle transaction");
  validateReferences(modeDir, changes);
  if (!copy && !(await inspectModeDirectory(modeDir))) {
    await mkdir(modeDir, { recursive: true });
    await syncDirectory(dirname(modeDir));
  }
  await mkdir(dir, { mode: 0o700 });
  try {
    const info = await inspectModeDirectory(dir);
    if (!info) throw invalid("the mode bundle journal directory disappeared");
    if (copy) {
      await mkdir(join(dir, ownerMarker(info)));
      await mkdir(modeDir);
      await syncDirectory(dir);
    }
    const modeInfo = await inspectModeDirectory(modeDir);
    if (!modeInfo) throw invalid("the mode directory disappeared");
    const journal: Journal = { version: 1, directory: identity(modeInfo), entries: [] };
    for (const [index, change] of changes.entries()) {
      const live = referencePath(modeDir, change.reference);
      const parentPath = dirname(live);
      const former = await readModeBytes(live, MAX_FILE_BYTES);
      if (former ? !change.before || !sameVersion(former.info, change.before) : change.before) {
        throw invalid(`${change.reference}: changed since it was checked`);
      }
      if (!(await inspectModeDirectory(parentPath)) && change.text !== undefined) {
        await mkdir(parentPath, { recursive: true });
        for (let ancestor = parentPath; ancestor !== modeDir; ancestor = dirname(ancestor)) {
          await syncDirectory(ancestor);
        }
        await syncDirectory(modeDir);
      }
      const parent = await inspectModeDirectory(parentPath);
      if (!parent || parent.dev !== info.dev) throw invalid(`${change.reference}: missing parent or different filesystem from the bundle journal`);
      await checkDirectory(dir, info);
      const after = change.text === undefined ? null : await stage(join(dir, `new-${index}`), change.text, change.before?.mode ?? change.mode ?? 0o666);
      journal.entries.push({ reference: change.reference, parent: identity(parent), keep: change.keep ?? false,
        before: former ? image(former.info, former.bytes) : null, after });
    }
    const encoded = JSON.stringify(journal);
    if (Buffer.byteLength(encoded) > MAX_LOG_BYTES) throw invalid("mode bundle journal is too large");
    await stage(join(dir, PREPARE), encoded, 0o600);
    // Rollback also uses an exclusive link to restore deleted files. Refuse
    // filesystems without hardlink support before relocating any originals.
    await link(join(dir, PREPARE), join(dir, LINK_PROBE));
    await unlink(join(dir, LINK_PROBE));
    for (let i = 0; i < changes.length; i++) {
      const state = await inspectState(modeDir, dir, journal, info, i);
      if (!state.original || state.old || (state.entry.after && !state.next)) conflict(state.entry);
    }
    await rename(join(dir, PREPARE), join(dir, PENDING));
    await syncDirectory(dir);
    await syncDirectory(dirname(dir));

    for (let i = 0; i < changes.length; i++) {
      const { entry, live, backup, staged, original, old, next } = await inspectState(modeDir, dir, journal, info, i);
      if (!original || old || (entry.after && !next)) conflict(entry);
      if (entry.keep) continue;
      if (entry.before) {
        await rename(live, backup);
        await syncDirectory(dir);
        await syncDirectory(dirname(live));
      }
      if (entry.after) {
        const state = await inspectState(modeDir, dir, journal, info, i);
        if (state.current || !state.next) conflict(entry);
        await publish(staged, live);
      }
    }
    for (let i = 0; i < changes.length; i++) {
      const { entry, original, replacement, next } = await inspectState(modeDir, dir, journal, info, i);
      if (entry.keep ? !original : !replacement || !!next) conflict(entry);
    }
    if (copy) {
      await checkDirectory(modeDir, modeInfo);
      await checkCopyTree(modeDir, new Set(changes.map(change => referencePath(modeDir, change.reference))));
      const exists = () => bundleError("MODE_ALREADY_EXISTS", `the destination "${basename(destination)}" already exists`);
      if (await statIfPresent(destination)) throw exists();
      try {
        await rename(modeDir, destination);
      } catch (error) {
        if (code(error) === "EEXIST" || code(error) === "ENOTEMPTY" || await statIfPresent(destination)) throw exists();
        throw error;
      }
      await syncDirectory(dirname(destination));
    }
    await settle(dir);
    await clean(dir, info, journal, copy);
  } catch (error) {
    try { await recover(destination, copy); } catch (recoveryError) {
      throw new ModeBundleRecoveryError(new AggregateError([error, recoveryError], `${errorMessage(error)}; ${errorMessage(recoveryError)}`));
    }
    throw error;
  }
}
