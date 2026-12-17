/** Disk ownership and link checks for the mode catalog (issue #2544). */
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { link, mkdir, open, opendir, rename, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  MODE_BUNDLE_FILE,
  MODE_DOCUMENT_FILE,
  MODE_LIMITS,
  MODE_SKILLS_DIR,
  isComposedModeManifestVersion,
  isModeId,
  type ModeDefinition,
  type ModeBundleContents as ModeBundleDraft,
} from "@pi-desktop/shared";
import {
  parseModeBundle,
  parseStrictModeYaml,
  readModeBundleReferences,
  renameModeBundle,
  splitModeDocument,
  type ModeBundleReferencesResult,
  type UserModeBundle,
  type UserModeBundleFile,
} from "@pi-desktop/agent-runtime";
import { discoverModeSkills } from "./mode-skills";
import {
  bundleError, code, errorMessage, inspectModeDirectory, inspectModeFile, invalid,
  isInsideDirectory, readModeBytes, referencePath, resolveBundleReference,
  sameEntry, sameVersion, statIfPresent, type ModeBundleError,
} from "./mode-bundle-files";
import { ModeBundleRecoveryError, syncDirectory, transactModeBundle, withRecoveredMode, type BundleChange } from "./mode-bundle-transaction";

export { inspectModeDirectory, isInsideDirectory, resolveBundleReference, type ModeBundleError } from "./mode-bundle-files";

const TEMPLATE_DIR = "templates";
const MAX_PROMPT_FILE_BYTES = MODE_LIMITS.promptBytes * 2;

export function unreadableModeFile(reference: string, reason: string): ModeBundleError {
  return bundleError("MODE_BUNDLE_UNREADABLE", `${reference}: ${reason}`, { reference });
}

export function modeAlreadyExists(id: string): ModeBundleError {
  return bundleError("MODE_ALREADY_EXISTS", `Mode "${id}" already exists`, { id });
}


/** A missing file has no problem; a present but unusable file never counts as missing. */
export async function readModeBundleFile(
  modeDir: string,
  reference: string,
  maxBytes: number,
): Promise<UserModeBundleFile> {
  const resolved = resolveBundleReference(modeDir, reference);
  if (!resolved.ok) return { path: reference, text: null, problem: resolved.error };
  const { path: filePath } = resolved;
  try {
    const file = await readModeBytes(filePath, maxBytes);
    return { path: reference, filePath, text: file?.bytes.toString("utf8") ?? null };
  } catch (error) {
    return { path: reference, filePath, text: null, problem: errorMessage(error) };
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype
    ? value as Record<string, unknown>
    : undefined;
}

function templateReferences(frontmatter: unknown): string[] {
  const value = recordOf(frontmatter)?.artifacts;
  if (value === undefined) return [];
  const artifacts = recordOf(value);
  if (!artifacts) throw invalid("artifacts: expected a map of artifact ids");
  const entries = Object.entries(artifacts);
  if (entries.length > MODE_LIMITS.artifacts) throw invalid(`artifacts: at most ${MODE_LIMITS.artifacts} entries`);
  const references = new Map<string, string>();
  for (const [id, artifact] of entries) {
    const fields = recordOf(artifact);
    if (!fields) throw invalid(`artifacts.${id}: expected a map`);
    const template = typeof fields.template === "string" ? fields.template.trim() : fields.template;
    if (template === undefined || template === null) continue;
    if (typeof template !== "string" || !template.startsWith(`${TEMPLATE_DIR}/`) || !template.endsWith(".md")) {
      throw invalid(`artifacts.${id}.template: expected a Markdown path under ${TEMPLATE_DIR}/`);
    }
    const key = template.toLowerCase();
    const existing = references.get(key);
    if (existing !== undefined && existing !== template) throw invalid(`artifacts.${id}.template: conflicts with "${existing}"`);
    references.set(key, template);
  }
  return [...references.values()];
}

function legacyFrontmatter(source: string): unknown {
  const split = splitModeDocument(source);
  if (!split.ok) throw invalid(split.error);
  if (split.frontmatter === undefined) return undefined;
  const yaml = parseStrictModeYaml(split.frontmatter);
  if (!yaml.ok) throw invalid(yaml.errors[0] ?? "invalid mode.md frontmatter");
  return yaml.value;
}

export async function readLegacyModeTemplates(modeDir: string, source: string, strict = false): Promise<Record<string, string>> {
  let references: string[];
  try {
    references = templateReferences(legacyFrontmatter(source));
  } catch (error) {
    if (!(error instanceof Error && "errorCode" in error)) throw error;
    // The definition parser diagnoses invalid frontmatter/template fields.
    return {};
  }
  return readTemplates(modeDir, references, strict);
}

/** Read only the templates the entry point names. */
async function readTemplates(modeDir: string, references: string[], strict = false): Promise<Record<string, string>> {
  const templates: Record<string, string> = {};
  for (const reference of references) {
    const file = await readModeBundleFile(modeDir, reference, MODE_LIMITS.fileBytes);
    if (file.text !== null) templates[reference] = file.text;
    else if (strict) throw unreadableModeFile(reference, file.problem ?? "not found in the mode directory");
  }
  return templates;
}

type BundleDocument = { reference: string; label: "promptFile" | "subagents"; maxBytes: number };

type BundlePaths = { documents: BundleDocument[]; templates: string[] };

function bundleDocuments({ promptFile, subagents }: Extract<ModeBundleReferencesResult, { ok: true }>["references"]): BundleDocument[] {
  return [
    ...(promptFile ? [{ reference: promptFile, label: "promptFile" as const, maxBytes: MAX_PROMPT_FILE_BYTES }] : []),
    ...subagents.map((reference): BundleDocument => ({ reference, label: "subagents", maxBytes: MODE_LIMITS.fileBytes })),
  ];
}

function documentPaths(parsed: ModeBundleReferencesResult): BundlePaths {
  if (!parsed.ok) {
    throw bundleError("MODE_DEFINITION_INVALID", parsed.errors[0] ?? "invalid mode.yaml", { errors: parsed.errors });
  }
  const documents = bundleDocuments(parsed.references);
  const templates = templateReferences(parsed.frontmatter);
  const claimed = [MODE_BUNDLE_FILE, MODE_DOCUMENT_FILE, MODE_SKILLS_DIR];
  for (const { reference, label } of [...documents, ...templates.map((reference) => ({ reference, label: "template" }))]) {
    const key = reference.toLowerCase();
    if (key === TEMPLATE_DIR || claimed.some((other) => other === key || other.startsWith(`${key}/`) || key.startsWith(`${other}/`))) {
      throw invalid(`${label}: "${reference}" conflicts with another bundle path`);
    }
    claimed.push(key);
  }
  return { documents, templates };
}

function draftDocuments(contents: ModeBundleDraft, documents: BundleDocument[]) {
  const subagents = new Set(documents.filter(({ label }) => label === "subagents").map(({ reference }) => reference));
  for (const reference of Object.keys(contents.agents)) {
    if (!subagents.has(reference)) throw invalid(`subagents: "${reference}" is not declared in mode.yaml`);
  }
  return documents.map(({ reference, label, maxBytes }) => {
    const text = label === "promptFile" ? contents.prompt : Object.hasOwn(contents.agents, reference) ? contents.agents[reference] : undefined;
    if (text === undefined) throw invalid(`${label}: no content for "${reference}"`);
    if (Buffer.byteLength(text) > maxBytes) throw invalid(`${label}: "${reference}" is larger than ${maxBytes} bytes`);
    return { reference, label, text };
  });
}

/** Read the manifest and referenced texts for the catalog or editor. */
export async function readUserModeBundle(
  modeDir: string,
  options: { source?: string; draft?: ModeBundleDraft; maxPromptBytes?: number; maxAgentBytes?: number; strict?: boolean } = {},
): Promise<UserModeBundle & { templates: Record<string, string> }> {
  const incoming = options.draft?.source ?? options.source;
  const manifest = incoming === undefined
    ? await readModeBundleFile(modeDir, MODE_BUNDLE_FILE, MODE_LIMITS.fileBytes)
    : { text: incoming, filePath: join(modeDir, MODE_BUNDLE_FILE), problem: undefined };
  const filePath = manifest.filePath ?? join(modeDir, MODE_BUNDLE_FILE);
  const { text: source, problem } = manifest;
  if (problem && options.strict) throw unreadableModeFile(MODE_BUNDLE_FILE, problem);
  const bundle: UserModeBundle & { templates: Record<string, string> } = {
    filePath, source, ...(problem ? { problem } : {}), subagents: [], templates: {},
  };
  if (source === null) return bundle;
  const parsed = readModeBundleReferences(source);
  if (!parsed.ok) return bundle;
  let paths: BundlePaths;
  try {
    paths = documentPaths(parsed);
  } catch (error) {
    if (options.draft || options.strict) throw error;
    bundle.prompt = { path: parsed.references.promptFile ?? MODE_BUNDLE_FILE, text: null, problem: errorMessage(error) };
    return bundle;
  }
  if (options.draft) {
    for (const { reference, label, text } of draftDocuments(options.draft, paths.documents)) {
      const file = { path: reference, text };
      if (label === "promptFile") bundle.prompt = file;
      else bundle.subagents.push(file);
    }
    bundle.templates = await readTemplates(modeDir, paths.templates, options.strict);
    return bundle;
  }
  for (const { reference, label, maxBytes } of paths.documents) {
    const file = await readModeBundleFile(
      modeDir, reference, (label === "promptFile" ? options.maxPromptBytes : options.maxAgentBytes) ?? maxBytes,
    );
    if (file.text === null && !file.problem) file.problem = "not found in the mode directory";
    if (file.text === null && options.strict) throw unreadableModeFile(reference, file.problem ?? "not found in the mode directory");
    if (label === "promptFile") bundle.prompt = file;
    else bundle.subagents.push(file);
  }
  bundle.templates = await readTemplates(modeDir, paths.templates, options.strict);
  return bundle;
}

export type ModeBundleContents = {
  source: string | null;
  problem?: string;
  prompt: string;
  agents: Record<string, string>;
};

export async function readModeBundle(
  modeDir: string,
  options: { maxPromptBytes?: number; maxAgentBytes?: number; strict?: boolean } = {},
): Promise<ModeBundleContents> {
  try {
    return await withRecoveredMode(modeDir, async () => {
      const bundle = await readUserModeBundle(modeDir, options);
      const agents = Object.fromEntries(bundle.subagents.flatMap((file) => file.text === null ? [] : [[file.path, file.text]]));
      return { source: bundle.source, ...(bundle.problem ? { problem: bundle.problem } : {}), prompt: bundle.prompt?.text ?? "", agents };
    });
  } catch (error) {
    if (options.strict || !(error instanceof ModeBundleRecoveryError)) throw error;
    return { source: null, problem: error.message, prompt: "", agents: {} };
  }
}

type FileTarget = { reference: string; path: string; before: Stats | undefined };

async function inspectTarget(modeDir: string, reference: string): Promise<FileTarget> {
  const path = referencePath(modeDir, reference);
  try {
    return { reference, path, before: await inspectModeFile(path) };
  } catch (error) {
    throw invalid(`${reference}: ${errorMessage(error)}`);
  }
}

async function assertUnchanged(target: FileTarget): Promise<void> {
  const current = await inspectModeFile(target.path);
  if (current && target.before && sameVersion(current, target.before)) return;
  if (current || target.before) throw invalid(`${target.reference}: changed since it was checked`);
}

async function syncPublishedDirectory(parent: string): Promise<void> {
  try {
    await syncDirectory(parent);
  } catch (error) {
    // Publication already succeeded. Keep the file in the copy rollback list.
    console.warn("Could not sync mode directory after publication", code(error));
  }
}

/** Stage both paths; link publishes a new name without replacing a late arrival. */
async function writeModeFile(target: FileTarget, content: string | Buffer, mode = 0o666): Promise<FileTarget> {
  await assertUnchanged(target);
  const parent = dirname(target.path);
  await mkdir(parent, { recursive: true });
  const parentInfo = await inspectModeDirectory(parent);
  if (!parentInfo) throw invalid(`${target.reference}: parent directory disappeared`);
  const stagedPath = join(parent, `.${randomUUID()}.tmp`);
  const handle = await open(stagedPath, "wx", (target.before?.mode ?? mode) & 0o777);
  let written: Stats | undefined;
  let renamed = false;
  let staged: Stats | undefined;
  try {
    try {
      written = await handle.stat();
      const currentParent = await inspectModeDirectory(parent);
      if (!currentParent || !sameEntry(parentInfo, currentParent)) throw invalid(`${target.reference}: parent directory changed`);
      await handle.writeFile(content);
      await handle.sync();
      written = await handle.stat();
    } finally {
      await handle.close();
    }
    const currentParent = await inspectModeDirectory(parent);
    if (!currentParent || !sameEntry(parentInfo, currentParent)) throw invalid(`${target.reference}: parent directory changed`);
    staged = await inspectModeFile(stagedPath);
    if (!staged || !sameEntry(staged, written) || staged.size !== written.size) throw invalid(`${target.reference}: staged file changed`);
    await assertUnchanged(target);
    if (target.before) {
      await rename(stagedPath, target.path);
      renamed = true;
    } else {
      await link(stagedPath, target.path);
    }
  } finally {
    if (!renamed && written) {
      const currentParent = await inspectModeDirectory(parent);
      if (currentParent && sameEntry(parentInfo, currentParent)) {
        const current = await statIfPresent(stagedPath);
        if (current && sameEntry(current, written)) await unlink(stagedPath);
      }
    }
  }
  // Linking and unlinking change ctime. Rollback needs the published version.
  const published = await inspectModeFile(target.path);
  if (!published || !sameEntry(published, staged) || published.size !== staged.size || published.mtimeMs !== staged.mtimeMs) {
    throw invalid(`${target.reference}: published file changed`);
  }
  await syncPublishedDirectory(parent);
  return { ...target, before: published };
}

/** Catalog-owned metadata, subject to the same path/link checks as documents. */
export async function writeModePreference(dir: string, filename: string, content: string): Promise<void> {
  await writeModeFile(await inspectTarget(dir, filename), content, 0o600);
}

async function unlinkChecked(target: FileTarget): Promise<void> {
  await assertUnchanged(target);
  if (target.before) await unlink(target.path);
}

async function readWriteTarget(modeDir: string, reference: string, maxBytes: number = MODE_LIMITS.fileBytes) {
  try {
    const path = referencePath(modeDir, reference);
    const file = await readModeBytes(path, maxBytes);
    return { target: { reference, path, before: file?.info }, bytes: file?.bytes };
  } catch (error) {
    throw unreadableModeFile(reference, errorMessage(error));
  }
}

/** No replacement on first save, including when a mode directory already holds user files. */
async function writeNewMode(modeDir: string, reference: string, source: string, files: BundleChange[]) {
  const id = basename(resolve(modeDir));
  if (await inspectModeDirectory(modeDir)) {
    if (await statIfPresent(join(modeDir, MODE_BUNDLE_FILE)) || await statIfPresent(join(modeDir, MODE_DOCUMENT_FILE))) {
      throw modeAlreadyExists(id);
    }
  }
  for (const file of files) {
    const target = await inspectTarget(modeDir, file.reference);
    if (target.before) throw invalid(`${file.reference}: would overwrite an unmanaged file`);
  }
  const otherEntry = reference === MODE_BUNDLE_FILE ? MODE_DOCUMENT_FILE : MODE_BUNDLE_FILE;
  await transactModeBundle(modeDir, [...files, { reference: otherEntry, before: undefined, keep: true },
    { reference, before: undefined, text: source }]);
}

/** Write referenced documents first, and replace only files the previous manifest owned. */
export async function writeModeBundle(
  modeDir: string,
  contents: { source: string; prompt: string; agents: Record<string, string> },
  allowExisting = true,
  expectedLegacySource?: string,
): Promise<void> {
  return withRecoveredMode(modeDir, () => saveModeBundle(modeDir, contents, allowExisting, expectedLegacySource));
}

async function saveModeBundle(
  modeDir: string,
  contents: ModeBundleDraft,
  allowExisting: boolean,
  expectedLegacySource?: string,
): Promise<void> {
  if (Buffer.byteLength(contents.source) > MODE_LIMITS.fileBytes) {
    throw invalid(`mode.yaml is larger than ${MODE_LIMITS.fileBytes} bytes`);
  }
  const incoming = readModeBundleReferences(contents.source);
  const { documents, templates } = documentPaths(incoming);
  if (expectedLegacySource !== undefined && (!allowExisting || !incoming.ok || Object.hasOwn(incoming.frontmatter, "version"))) {
    throw invalid("version: a built-in override must remain an existing unversioned bundle");
  }
  const composed = incoming.ok && isComposedModeManifestVersion(incoming.frontmatter.version);
  const incomingFiles = draftDocuments(contents, documents);

  if (!allowExisting) {
    await readTemplates(modeDir, templates, true);
    const files = incomingFiles.map(({ reference, text }) => ({ reference, before: undefined, text }));
    return writeNewMode(modeDir, MODE_BUNDLE_FILE, contents.source, files);
  }

  const { target: manifest, bytes: previous } = await readWriteTarget(modeDir, MODE_BUNDLE_FILE);
  if (expectedLegacySource !== undefined && previous?.toString("utf8") !== expectedLegacySource) {
    throw invalid("mode.yaml: the legacy override changed since it was checked");
  }
  // A builtin's dormant Markdown document is not owned by its YAML override.
  const legacy = expectedLegacySource === undefined ? await inspectTarget(modeDir, MODE_DOCUMENT_FILE) : undefined;
  const previousPaths = previous === undefined ? undefined : readModeBundleReferences(previous.toString("utf8"));
  if ((previousPaths?.ok && composed !== isComposedModeManifestVersion(previousPaths.frontmatter.version))
    || (composed && legacy?.before && !manifest.before)) {
    throw invalid("version: create a separate mode to change the definition format");
  }

  // Draft texts cannot stand in for a failed read of a file the saved mode owns.
  const ownedFiles = new Map<string, FileTarget>();
  let checkedTemplates = templates;
  if (previousPaths?.ok) {
    for (const { reference, maxBytes } of bundleDocuments(previousPaths.references)) {
      const { target } = await readWriteTarget(modeDir, reference, maxBytes);
      if (!target.before) throw unreadableModeFile(reference, "not found in the mode directory");
      ownedFiles.set(reference, target);
    }
    let previousTemplates: string[] = [];
    try {
      previousTemplates = templateReferences(previousPaths.frontmatter);
    } catch (error) {
      if (!(error instanceof Error && "errorCode" in error)) throw error;
      // Malformed template declarations cannot establish ownership.
    }
    checkedTemplates = [...new Set([...previousTemplates, ...templates])];
  }
  const kept = new Map<string, FileTarget>();
  for (const reference of checkedTemplates) {
    const { target } = await readWriteTarget(modeDir, reference);
    if (!target.before) throw unreadableModeFile(reference, "not found in the mode directory");
    kept.set(reference, target);
  }
  if (!composed && !manifest.before && legacy?.before) {
    const { bytes } = await readWriteTarget(modeDir, MODE_DOCUMENT_FILE);
    if (bytes !== undefined) {
      const legacyTemplates = await readLegacyModeTemplates(modeDir, bytes.toString("utf8"), true);
      for (const reference of Object.keys(legacyTemplates)) {
        if (kept.has(reference)) continue;
        const { target } = await readWriteTarget(modeDir, reference);
        if (!target.before) throw unreadableModeFile(reference, "not found in the mode directory");
        kept.set(reference, target);
      }
    }
  }

  const changes: BundleChange[] = [];
  for (const { reference, text } of incomingFiles) {
    const owned = ownedFiles.get(reference);
    const target = owned ?? await inspectTarget(modeDir, reference);
    if (target.before && !owned) throw invalid(`${reference}: would overwrite an unmanaged file`);
    changes.push({ ...target, text });
  }
  for (const owned of ownedFiles.values()) {
    if (!changes.some(({ reference }) => owned.reference === reference)) kept.set(owned.reference, owned);
  }
  for (const target of kept.values()) changes.push({ ...target, keep: true });
  changes.push({ ...manifest, text: contents.source });
  // Only the unversioned authoring path retires a neighboring Markdown entry.
  if (legacy) changes.push({ ...legacy, keep: composed });
  await transactModeBundle(modeDir, changes);
}

export async function writeLegacyMode(modeDir: string, source: string, allowExisting: boolean, expectedSource?: string): Promise<void> {
  return withRecoveredMode(modeDir, () => saveLegacyMode(modeDir, source, allowExisting, expectedSource));
}

async function saveLegacyMode(modeDir: string, source: string, allowExisting: boolean, expectedSource?: string): Promise<void> {
  if (!allowExisting) {
    if (expectedSource !== undefined) throw invalid("mode.md: the legacy override must already exist");
    await readLegacyModeTemplates(modeDir, source, true);
    return writeNewMode(modeDir, MODE_DOCUMENT_FILE, source, []);
  }
  const manifest = await inspectTarget(modeDir, MODE_BUNDLE_FILE);
  if (manifest.before) throw invalid("mode.yaml already defines this mode; edit the bundle instead");
  const { target, bytes } = await readWriteTarget(modeDir, MODE_DOCUMENT_FILE);
  if (expectedSource !== undefined && bytes?.toString("utf8") !== expectedSource) {
    throw invalid("mode.md: the legacy override changed since it was checked");
  }
  const templates = { ...(bytes === undefined ? {} : await readLegacyModeTemplates(modeDir, bytes.toString("utf8"), true)),
    ...await readLegacyModeTemplates(modeDir, source, true) };
  const changes: BundleChange[] = [{ ...manifest, keep: true }];
  for (const reference of Object.keys(templates)) {
    const { target: template } = await readWriteTarget(modeDir, reference);
    if (!template.before) throw unreadableModeFile(reference, "not found in the mode directory");
    changes.push({ ...template, keep: true });
  }
  await transactModeBundle(modeDir, [...changes, { ...target, text: source }]);
}

async function requiredFile(modeDir: string, reference: string, maxBytes: number): Promise<{ bytes: Buffer; info: Stats }> {
  const path = referencePath(modeDir, reference);
  try {
    const file = await readModeBytes(path, maxBytes);
    if (!file) throw invalid("not found in the mode directory");
    return file;
  } catch (error) {
    throw invalid(`${reference}: ${errorMessage(error)}`);
  }
}

/** Walk resources only under a discovered skill folder, in a bounded, link-free tree. */
async function addSkillFiles(modeDir: string, add: (reference: string) => Promise<void>): Promise<void> {
  const skillsDir = join(modeDir, MODE_SKILLS_DIR);
  if (!(await inspectModeDirectory(skillsDir))) return;
  let entries = 0;
  async function walk(reference: string): Promise<void> {
    const dir = referencePath(modeDir, reference);
    if (!(await inspectModeDirectory(dir))) throw invalid(`${reference}: skill directory disappeared`);
    for await (const entry of await opendir(dir)) {
      if (++entries > MODE_LIMITS.bundleFiles) throw invalid(`skill folders have more than ${MODE_LIMITS.bundleFiles} entries`);
      if (entry.name.startsWith(".")) continue;
      const child = `${reference}/${entry.name}`;
      if (entry.isDirectory()) await walk(child);
      else await add(child); // The same checked read rejects symlinks, hardlinks and special files.
    }
  }
  for (const skill of await discoverModeSkills(skillsDir)) {
    await add(skill.reference);
    if (skill.reference.split("/").length > 2) {
      await walk(skill.reference.slice(0, skill.reference.lastIndexOf("/")));
    }
  }
}

/** Copy references, declared templates and discovered skills, never merging with another directory. */
export async function copyModeBundle(fromDir: string, toDir: string, expectedLegacySource?: string): Promise<void> {
  fromDir = resolve(fromDir);
  toDir = resolve(toDir);
  const sourceKey = process.platform === "win32" ? fromDir.toLowerCase() : fromDir;
  const destinationKey = process.platform === "win32" ? toDir.toLowerCase() : toDir;
  if (!isModeId(basename(toDir)) || isInsideDirectory(sourceKey, destinationKey)) {
    throw invalid("the copy needs a different mode directory");
  }
  // Lock both paths in a consistent order while reading and publishing a copy.
  const [first, second] = sourceKey < destinationKey ? [fromDir, toDir] : [toDir, fromDir];
  return withRecoveredMode(first, () => withRecoveredMode(second, () => copyRecoveredModeBundle(fromDir, toDir, expectedLegacySource)));
}

async function copyRecoveredModeBundle(fromDir: string, toDir: string, expectedLegacySource?: string): Promise<void> {
  const copyId = basename(toDir);
  // Check the dormant entry too, but never read or copy its contents.
  const legacy = expectedLegacySource === undefined ? await inspectTarget(fromDir, MODE_DOCUMENT_FILE) : undefined;
  const manifest = await inspectTarget(fromDir, MODE_BUNDLE_FILE);
  if (!manifest.before) throw bundleError("MODE_NOT_FOUND", "the source mode has no mode.yaml bundle");
  const file = await requiredFile(fromDir, MODE_BUNDLE_FILE, MODE_LIMITS.fileBytes);
  if (!sameVersion(manifest.before, file.info)) throw invalid("mode.yaml changed while being checked");
  const source = file.bytes.toString("utf8");
  if (expectedLegacySource !== undefined && source !== expectedLegacySource) {
    throw invalid("mode.yaml: the legacy override changed since it was checked");
  }
  const { documents, templates } = documentPaths(readModeBundleReferences(source));
  const parent = dirname(toDir);
  if (!(await inspectModeDirectory(parent))) throw invalid("the destination parent directory does not exist");
  if (await statIfPresent(toDir)) throw bundleError("MODE_ALREADY_EXISTS", `the destination "${copyId}" already exists`);

  const renamed = renameModeBundle(source, copyId);
  const parsed = readModeBundleReferences(renamed);
  if (!parsed.ok || (isComposedModeManifestVersion(parsed.frontmatter.version)
    ? parsed.frontmatter.id !== copyId
    : parsed.frontmatter.name !== undefined && parsed.frontmatter.name !== copyId)) {
    throw invalid("mode.yaml: could not rename the copy");
  }
  const renamedBytes = Buffer.from(renamed);
  if (renamedBytes.length > MODE_LIMITS.fileBytes) throw invalid("the renamed manifest is too large");
  const plan = new Map<string, { bytes: Buffer; mode: number }>();
  let totalBytes = renamedBytes.length;
  async function add(reference: string, maxBytes = MODE_LIMITS.bundleBytes): Promise<void> {
    if (plan.has(reference)) return;
    if (plan.size + 1 >= MODE_LIMITS.bundleFiles) {
      throw invalid(`the mode has more than ${MODE_LIMITS.bundleFiles} files`);
    }
    const file = await requiredFile(fromDir, reference, Math.min(maxBytes, MODE_LIMITS.bundleBytes - totalBytes));
    totalBytes += file.bytes.length;
    plan.set(reference, { bytes: file.bytes, mode: file.info.mode });
  }
  for (const { reference, maxBytes } of documents) await add(reference, maxBytes);
  for (const reference of templates) await add(reference, MODE_LIMITS.fileBytes);

  function textOf(reference: string): string {
    const planned = plan.get(reference);
    if (!planned) throw invalid(`${reference}: not found in the copy plan`);
    return planned.bytes.toString("utf8");
  }
  const { promptFile, subagents } = parsed.references;
  const copied = parseModeBundle({
    references: parsed.references,
    frontmatter: parsed.frontmatter,
    prompt: promptFile ? { path: promptFile, text: textOf(promptFile) } : undefined,
    subagents: subagents.map((reference) => ({ path: reference, text: textOf(reference) })),
    templates: Object.fromEntries(templates.map((reference) => [reference, textOf(reference)])),
    source: "user",
    fallbackName: copyId,
  });
  if (!copied.ok) {
    throw bundleError("MODE_DEFINITION_INVALID", copied.errors[0] ?? "invalid mode bundle", { errors: copied.errors });
  }

  await addSkillFiles(fromDir, add);
  plan.set(MODE_BUNDLE_FILE, { bytes: renamedBytes, mode: file.info.mode });

  // Reserve the destination with an exclusive mkdir. Publish the manifest last;
  // on failure roll back only files that this copy created, not concurrent additions.
  await assertUnchanged(manifest);
  if (legacy) await assertUnchanged(legacy);
  if (!(await inspectModeDirectory(parent))) throw invalid("the destination parent directory disappeared");
  try {
    await mkdir(toDir);
  } catch (error) {
    if (code(error) === "EEXIST") throw bundleError("MODE_ALREADY_EXISTS", `the destination "${copyId}" already exists`);
    throw error;
  }
  const written: FileTarget[] = [];
  try {
    for (const [reference, { bytes, mode }] of plan) {
      const target = { reference, path: referencePath(toDir, reference), before: undefined };
      written.push(await writeModeFile(target, bytes, mode));
    }
  } catch (error) {
    try {
      for (const target of written.reverse()) {
        await unlinkChecked(target);
        await pruneEmptyParents(toDir, target.path);
      }
      await removeIfEmpty(toDir);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `mode copy failed: ${errorMessage(error)}; cleanup failed: ${errorMessage(cleanupError)}`);
    }
    throw error;
  }
}

/** Preflight every managed path before unlinking; remove a legacy shadow before mode.yaml. */
export async function removeModeFiles(modeDir: string): Promise<boolean> {
  return withRecoveredMode(modeDir, () => removeRecoveredModeFiles(modeDir));
}

async function removeRecoveredModeFiles(modeDir: string): Promise<boolean> {
  const manifest = await inspectTarget(modeDir, MODE_BUNDLE_FILE);
  const legacy = await inspectTarget(modeDir, MODE_DOCUMENT_FILE);
  const targets: FileTarget[] = [];
  if (manifest.before || legacy.before) {
    const entry = manifest.before ? manifest : legacy;
    const { bytes, info } = await requiredFile(modeDir, entry.reference, MODE_LIMITS.fileBytes);
    if (!entry.before || !sameVersion(entry.before, info)) throw invalid(`${entry.reference}: changed while being checked`);
    const source = bytes.toString("utf8");
    const paths = manifest.before
      ? documentPaths(readModeBundleReferences(source))
      : { documents: [], templates: templateReferences(legacyFrontmatter(source)) };
    const references = [...paths.documents.map(({ reference }) => reference), ...paths.templates];
    for (const reference of references) {
      const target = await inspectTarget(modeDir, reference);
      const info = target.before;
      if (!info) throw invalid(`${reference}: not found in the mode directory`);
      if (targets.some(({ before }) => before !== undefined && sameEntry(before, info))) {
        throw invalid(`${reference}: aliases another managed file`);
      }
      targets.push(target);
    }
    await transactModeBundle(modeDir, [legacy, manifest, ...targets]);
    for (const target of targets) await pruneEmptyParents(modeDir, target.path);
  }
  return removeIfEmpty(modeDir);
}

async function removeIfEmpty(path: string): Promise<boolean> {
  if (!(await inspectModeDirectory(path))) return true;
  try {
    await rmdir(path);
    return true;
  } catch (error) {
    if (code(error) === "ENOENT") return true;
    if (code(error) === "ENOTEMPTY" || code(error) === "EEXIST") return false;
    throw error;
  }
}

async function pruneEmptyParents(modeDir: string, filePath: string): Promise<void> {
  const root = resolve(modeDir);
  for (let current = dirname(resolve(filePath)); current !== root && isInsideDirectory(root, current); current = dirname(current)) {
    if (!(await removeIfEmpty(current))) return;
  }
}

/** The user owns the skills tree; return a safe path and create it only on demand. */
export async function modeSkillsDirectory(modeDir: string, create: boolean): Promise<string> {
  const target = join(modeDir, MODE_SKILLS_DIR);
  const parent = await inspectModeDirectory(modeDir);
  const info = parent ? await statIfPresent(target) : undefined;
  if (info?.isSymbolicLink()) {
    throw bundleError("MODE_SKILLS_LINKED", "the skills directory is a symbolic link; replace it with a real directory");
  }
  if (info && !info.isDirectory()) throw bundleError("MODE_SKILLS_NOT_DIRECTORY", "the skills path is not a directory");
  if (!info && create) {
    await mkdir(target, { recursive: true });
    if (!(await inspectModeDirectory(target))) throw invalid("the skills directory disappeared");
  }
  return target;
}

/** A `mode.yaml` for a new mode, so creation never starts from a stale shape. */
export function newModeBundleSource(input: {
  id: string;
  label?: string;
  description?: string;
  permission?: "agent" | "contract";
  promptFile: string;
  subagents?: string[];
  includeGlobalSubagents?: boolean;
}): string {
  const lines = [`name: ${input.id}`];
  if (input.label) lines.push(`label: ${input.label}`);
  if (input.description) lines.push(`description: ${input.description}`);
  if (input.permission) lines.push(`permission: ${input.permission}`);
  lines.push(`promptFile: ${input.promptFile}`);
  if (input.subagents?.length) {
    lines.push("subagents:");
    for (const reference of input.subagents) lines.push(`  - ${reference}`);
  }
  if (input.includeGlobalSubagents !== undefined) {
    lines.push(`includeGlobalSubagents: ${input.includeGlobalSubagents}`);
  }
  return `${lines.join("\n")}\n`;
}

/** The fields of a bundle a summary needs, without a parsed definition. */
export type ModeBundleSummary = Pick<ModeDefinition, "id" | "label" | "description" | "permission">;
