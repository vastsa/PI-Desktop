/**
 * Mode definition catalog (ADR mode-definitions, issue #2544).
 *
 * Electron main owns the user's global `~/.pi/modes` directory: it reads the
 * documents, hands them to the agent-runtime loader for strict validation, and
 * keeps the parsed catalog for the renderer and for the snapshots it attaches
 * to `session.configure`. Workspaces never provide modes.
 *
 * Two document formats coexist:
 *
 * - new format — `<dir>/mode.yaml`, which names the mode's prompt document and
 *   its private subagent documents by relative path and carries the mode's
 *   skill switches. A directory with one never reads, merges or falls back to
 *   `mode.md`, and an invalid bundle is reported by file and field instead of
 *   loading partially;
 * - legacy — `<dir>/mode.md`, one Markdown document whose frontmatter declares
 *   the workflow. Existing documents keep working unchanged.
 *
 * Creation writes the new format; legacy documents remain editable in place.
 */
import { readdir } from "node:fs/promises";
import { modeEnablement } from "./mode-enablement";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  builtinModeSource,
  loadModeDefinitions,
  parseUserModeDocument,
  readModeBundleReferences,
  type UserModeDocument,
} from "@pi-desktop/agent-runtime";
import {
  MODE_BUNDLE_FILE,
  modeAuthoringWarnings,
  MODE_DOCUMENT_FILE,
  MODE_LIMITS,
  type LegacyModeCompatibility,
  type BuiltinOverrideInfo,
  isAgentLikeMode,
  isModeId,
  type ModeBundleContents,
  type ModeCatalog,
  type ModeDefinition,
  type ModeDocumentReadResult,
  type ModeDocumentValidation,
  type ModeWriteOptions,
} from "@pi-desktop/shared";
import {
  copyModeBundle,
  inspectModeDirectory,
  modeAlreadyExists,
  modeSkillsDirectory,
  readLegacyModeTemplates,
  readModeBundle,
  readModeBundleFile,
  readUserModeBundle,
  removeModeFiles,
  unreadableModeFile,
  writeLegacyMode,
  writeModeBundle,
} from "./mode-bundle-storage";
import { COPY_PREFIX, MODE_JOURNAL_PREFIX, ModeBundleRecoveryError, withRecoveredMode } from "./mode-bundle-transaction";
import {
  isBuiltinId, isOverrideFingerprint, isVersionedBuiltinSource, resolveBuiltinOverride, saveBuiltinChoice,
  withBuiltinSelection, type LegacyBuiltinDocument,
} from "./mode-builtin-overrides";
import type { ModeSkillPolicy } from "./mode-skills";

export const MODE_DOCUMENT_NAME = MODE_DOCUMENT_FILE;
export { MODE_BUNDLE_FILE };

function isBuiltinDirectory(name: string): boolean {
  return isBuiltinId(name.toLowerCase().replace(/[. ]+$/, ""));
}
const MAX_USER_MODE_DIRECTORIES = 64;

export function modeDefinitionsDir(): string {
  return join(homedir(), ".pi", "modes");
}

function modeError(errorCode: string, message: string, data?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { errorCode, ...(data ? { data: { errorCode, ...data } } : {}) });
}

function assertValidDefinition(validation: ModeDocumentValidation): void {
  if (!validation.ok) {
    const { errors, warnings } = validation;
    throw modeError("MODE_DEFINITION_INVALID", errors[0] ?? "invalid mode definition", { errors, warnings });
  }
}

/** Report semantics that require a deliberate redesign rather than an in-place format rewrite. */
function legacyCompatibility(definition: ModeDefinition): { legacyCompatibility?: LegacyModeCompatibility[] } {
  if (definition.composition) return {};
  const issues: LegacyModeCompatibility[] = [];
  if (!definition.stages.length && definition.permission === "contract") issues.push({ path: "permission", issue: "permission" });
  for (const stage of definition.stages) {
    const path = "stages." + stage.id;
    if (stage.permission === "contract") issues.push({ path: path + ".permission", issue: "permission" });
    if (stage.loop) issues.push({ path: path + ".loop", issue: "loop" });
    stage.exit.forEach((gate, index) => {
      const at = path + ".exit[" + index + "]";
      if (gate.kind === "run" || gate.kind === "ask") issues.push({ path: at + "." + gate.kind, issue: gate.kind });
      if ((gate.kind === "run" || gate.kind === "require") && (gate.onFail.retries > 0 || gate.onFail.goto)) {
        issues.push({ path: at + ".onFail", issue: "retry" });
      }
    });
  }
  return { legacyCompatibility: issues };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** Read a YAML manifest first. An unusable manifest never falls back to mode.md. */
export async function readUserModeDocuments(dir: string = modeDefinitionsDir(), ignoreBuiltins = false): Promise<UserModeDocument[]> {
  if (!(await inspectModeDirectory(dir))) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  const documents: UserModeDocument[] = [];
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  // A crash before directory publication leaves no public entry to trigger
  // recovery. Serialize cleanup with reads and copies of that same destination.
  const present = new Set(entries.map(entry => entry.name));
  const copies = entries.filter(entry => entry.isDirectory() && entry.name.startsWith(COPY_PREFIX));
  for (const entry of copies.slice(0, MAX_USER_MODE_DIRECTORIES)) {
    const id = entry.name.slice(COPY_PREFIX.length);
    if (!isModeId(id) || present.has(id)) continue;
    try {
      await withRecoveredMode(join(dir, id), async () => {});
    } catch (error) {
      if (!(error instanceof ModeBundleRecoveryError)) throw error;
      documents.push({ dirName: id, filePath: join(dir, id, MODE_DOCUMENT_NAME), source: "", templates: {},
        bundle: { filePath: join(dir, id, MODE_BUNDLE_FILE), source: null, problem: error.message, subagents: [] } });
    }
  }
  const candidates = entries.filter(({ name }) => !name.startsWith(MODE_JOURNAL_PREFIX)
    && name !== ".availability" && (!ignoreBuiltins || name !== ".builtin-overrides"));
  for (const entry of candidates.slice(0, MAX_USER_MODE_DIRECTORIES)) {
    const dirName = entry.name;
    if (dirName.startsWith(".") || !entry.isDirectory() || (ignoreBuiltins && isBuiltinDirectory(dirName))) continue;
    const modeDir = join(dir, dirName);
    const filePath = join(modeDir, MODE_DOCUMENT_NAME);
    try {
      const document = await withRecoveredMode(modeDir, async () => {
        const { templates, ...bundle } = await readUserModeBundle(modeDir);
        if (bundle.source !== null || bundle.problem) return { dirName, filePath, source: "", templates, bundle };
        const legacy = await readModeBundleFile(modeDir, MODE_DOCUMENT_NAME, MODE_LIMITS.fileBytes);
        if (legacy.text === null && !legacy.problem) return undefined;
        return { dirName, filePath, source: legacy.text ?? "",
          templates: legacy.text === null ? {} : await readLegacyModeTemplates(modeDir, legacy.text) };
      });
      if (document) documents.push(document);
    } catch (error) {
      if (!(error instanceof ModeBundleRecoveryError)) throw error;
      // Block the entire folder, including Markdown fallback, not just one file.
      documents.push({ dirName, filePath, source: "", templates: {}, bundle: {
        filePath: join(modeDir, MODE_BUNDLE_FILE), source: null, problem: error.message, subagents: [],
      } });
    }
  }
  return documents;
}

type LoadedCatalog = {
  catalog: ModeCatalog;
  definitions: Map<string, ModeDefinition>;
};

export type ModeCatalogService = ReturnType<typeof createModeCatalogService>;

export function createModeCatalogService(options: {
  dir?: string;
  composedBuiltins?: boolean;
  onChanged?: (catalog: ModeCatalog) => void;
  logger?: { app: (...args: any[]) => void };
} = {}) {
  const dir = options.dir ?? modeDefinitionsDir();
  const switches = modeEnablement(dir);
  let pendingSwitch = Promise.resolve();
  let cache: Promise<LoadedCatalog> | null = null;
  let published: string | undefined;

  function resolveBuiltin(id: Parameters<typeof resolveBuiltinOverride>[1]) {
    return withRecoveredMode(join(dir, id), () => resolveBuiltinOverride(dir, id));
  }

  async function changeModeFiles<T>(use: () => Promise<T>): Promise<T> {
    try { return await use(); } finally { cache = null; }
  }

  async function load(): Promise<LoadedCatalog> {
    const userDocuments = await readUserModeDocuments(dir, options.composedBuiltins);
    const result = loadModeDefinitions({ userDocuments, composedBuiltins: options.composedBuiltins });
    const definitions = new Map(result.definitions.map((definition) => [definition.id, definition]));
    const diagnostics = [...result.diagnostics];
    const entries = await Promise.all(result.catalog.map(async (entry) => {
      if (!isManagedBuiltin(entry.id) || entry.source !== "builtin") return { entry };
      try {
        const recipe = await resolveBuiltin(entry.id);
        if (recipe.definition) definitions.set(entry.id, recipe.definition);
        else definitions.delete(entry.id);
        return {
          entry: { ...recipe.entry, ...(recipe.definition?.source === "builtin" ? { readOnly: true as const } : {}) },
          diagnostics: recipe.diagnostics,
          reserved: recipe.reserved,
        };
      } catch (error) {
        if (!(error instanceof ModeBundleRecoveryError)) throw error;
        definitions.delete(entry.id);
        const filePath = join(dir, entry.id, MODE_BUNDLE_FILE);
        return { entry: { ...entry, filePath, available: false },
          diagnostics: [{ modeId: entry.id, filePath, errors: [error.message], warnings: [] }] };
      }
    }));
    const modes = await Promise.all(entries.map(async ({ diagnostics: problems, entry }) => {
      if (problems) diagnostics.push(...problems);
      return {
        ...entry,
        enabled: !entry.reserved && isModeId(entry.id) && await switches.enabled(entry.id).catch((error: unknown) => {
          diagnostics.push({ modeId: entry.id, errors: ["MODE_PREFERENCE_INVALID"], warnings: [] });
          options.logger?.app("settings", "warn", "mode availability unreadable", { data: String(error) });
          return false;
        }),
      };
    }));
    for (const item of entries) {
      if (item.reserved) modes.push({ ...item.reserved, enabled: false });
    }
    return {
      catalog: { modes, diagnostics, directory: dir },
      definitions,
    };
  }

  function current(): Promise<LoadedCatalog> {
    if (cache) return cache;
    const loading = load().catch((error: unknown) => {
      if (cache === loading) cache = null;
      throw error;
    });
    cache = loading;
    return cache;
  }

  /** Re-read the directory. Listeners hear about it only when the catalog
   * actually changed, so a plain read does not fan out a redundant event. */
  async function refreshLoaded(): Promise<LoadedCatalog> {
    cache = null;
    const loading = current();
    const loaded = await loading;
    if (cache !== loading) return current(); // Do not publish a superseded scan.
    const snapshot = JSON.stringify(loaded.catalog);
    if (published !== snapshot) {
      published = snapshot;
      options.onChanged?.(loaded.catalog);
    }
    return loaded;
  }

  async function refresh(): Promise<ModeCatalog> {
    return (await refreshLoaded()).catalog;
  }

  /**
   * Directory that holds the user mode `id`. A mode's id comes from its
   * `name:` and may differ from its directory, so the catalog's recorded file
   * wins; an id the catalog does not know lives in `<dir>/<id>`.
   * `occupiedBy` names another mode whose document already sits there.
   * File operations pass `rescan` so they act on the disk as it is now.
   */
  async function locate(
    id: string,
    rescan = false,
  ): Promise<{ modeDir: string; known: boolean; occupiedBy?: string }> {
    const { catalog } = await (rescan ? refreshLoaded() : current());
    if (isBuiltinId(id)) {
      const conflict = catalog.modes.find(entry => entry.reserved && entry.filePath && dirname(entry.filePath) === join(dir, id));
      if (conflict) {
        const diagnostic = catalog.diagnostics.find(item => item.filePath === conflict.filePath);
        throw modeError("MODE_DEFINITION_INVALID", diagnostic?.errors[0] ?? `Reserved mode directory: ${id}`);
      }
      // A builtin's override always lives in the folder named after it.
      const builtin = catalog.modes.find((entry) => entry.id === id && entry.source === "builtin");
      return { modeDir: join(dir, id), known: builtin?.customized === true };
    }
    const entries = catalog.modes.filter((entry) => entry.id === id && entry.source === "user" && !entry.reserved && entry.filePath);
    const entry = entries.find((candidate) => candidate.available) ?? entries[0];
    if (entry?.filePath) {
      return { modeDir: dirname(entry.filePath), known: true };
    }
    const modeDir = join(dir, id);
    const filePath = join(modeDir, MODE_DOCUMENT_NAME);
    const bundlePath = join(modeDir, MODE_BUNDLE_FILE);
    const occupant = catalog.modes.find(
      (candidate) => candidate.filePath === filePath || candidate.filePath === bundlePath,
    );
    return {
      modeDir,
      known: false,
      ...(occupant ? { occupiedBy: occupant.id } : {}),
    };
  }

  function assertWritableId(id: string): void {
    if (!isModeId(id)) {
      throw modeError("MODE_ID_INVALID", "Mode ids use lowercase letters, digits and dashes and start with a letter");
    }
  }

  function isManagedBuiltin(id: string): id is Parameters<typeof resolveBuiltinOverride>[1] {
    return options.composedBuiltins === true && isBuiltinId(id);
  }

  function runUnderSelection<T>(id: string, use: () => Promise<T>): Promise<T> {
    return isManagedBuiltin(id) ? withBuiltinSelection(dir, id, use) : use();
  }

  const lockedMessage = "Built-in modes are read-only; choose a starter to create a custom mode";
  const formatMessage = "A built-in override must keep its existing legacy format";
  async function editableBuiltin(id: string, format?: LegacyBuiltinDocument["format"], createOnly = false) {
    if (!isManagedBuiltin(id)) return undefined;
    const { legacy } = await resolveBuiltin(id);
    if (!legacy) throw modeError("MODE_DEFINITION_INVALID", lockedMessage);
    if (createOnly) throw modeAlreadyExists(id);
    if (format && legacy.format !== format) throw modeError("MODE_DEFINITION_INVALID", formatMessage);
    return legacy;
  }

  async function assertEditable(id: string): Promise<void> {
    await editableBuiltin(id);
  }

  async function availableBuiltin(id: Parameters<typeof resolveBuiltinOverride>[1]) {
    const recipe = await resolveBuiltin(id);
    if (!recipe.definition) throw modeError("MODE_NOT_FOUND", `Mode "${id}" is not available`);
    return { ...recipe, definition: recipe.definition };
  }

  async function assertEnabled(id: string): Promise<void> {
    await switches.assertEnabled(id);
    if (isManagedBuiltin(id)) await availableBuiltin(id);
  }

  async function readBuiltin(id: string) {
    if (!isManagedBuiltin(id)) return undefined;
    const shipped = builtinModeSource(id, true);
    if (shipped === undefined) throw new Error(`Missing shipped source for "${id}"`);
    return { shipped, legacy: (await availableBuiltin(id)).legacy };
  }

  function bundleContents(legacy: LegacyBuiltinDocument): ModeBundleContents {
    const bundle = legacy.document.bundle;
    if (!bundle || bundle.source === null) throw modeError("MODE_NOT_FOUND", `Mode "${legacy.document.dirName}" has no ${MODE_BUNDLE_FILE}`);
    return {
      source: bundle.source, prompt: bundle.prompt?.text ?? "",
      agents: Object.fromEntries(bundle.subagents.map(({ path, text }) => [path, text ?? ""])),
    };
  }

  /** Explicit editor drafts choose the format; source-only callers retain disk-based validation. */
  async function validate(id: string, source: string, draft?: ModeBundleContents | "legacy"): Promise<ModeDocumentValidation> {
    if (!isModeId(id)) return { ok: false, errors: ["name: invalid mode id"], warnings: [] };
    if (Buffer.byteLength(typeof draft === "object" ? draft.source : source) > MODE_LIMITS.fileBytes) {
      return { ok: false, errors: [`file: larger than ${MODE_LIMITS.fileBytes} bytes`], warnings: [] };
    }
    let bundle = draft === "legacy" ? false : draft !== undefined || isModeBundleSource(source);
    if (isManagedBuiltin(id)) {
      const { legacy } = await resolveBuiltin(id);
      const manifest = typeof draft === "object" ? draft.source : source;
      if (!legacy) return { ok: false, errors: [lockedMessage], warnings: [] };
      if (draft === undefined && legacy.format === "bundle") bundle = true;
      if (bundle !== (legacy.format === "bundle") || (bundle && isVersionedBuiltinSource(manifest))) {
        return { ok: false, errors: [formatMessage], warnings: [] };
      }
    }
    const { modeDir, occupiedBy } = await locate(id);
    if (occupiedBy !== undefined) {
      return {
        ok: false,
        errors: [`name: the directory "${basename(modeDir)}" already holds the mode "${occupiedBy}"`],
        warnings: [],
      };
    }
    if (draft && draft !== "legacy") return validateBundle(id, modeDir, draft.source, draft);
    if (bundle) {
      return validateBundle(id, modeDir, source);
    }
    const templates = await withRecoveredMode(modeDir, () => readLegacyModeTemplates(modeDir, source, draft === "legacy"));
    const result = loadModeDefinitions({
      userDocuments: [{ dirName: basename(modeDir), filePath: join(modeDir, MODE_DOCUMENT_NAME), source, templates }],
    });
    const diagnostic = result.diagnostics.find((entry) => entry.modeId === id);
    const errors = diagnostic?.errors ?? [];
    const warnings = diagnostic?.warnings ?? [];
    // An override loads in place of the builtin, under the builtin's id.
    const loaded = result.definitions.find((definition) => definition.id === id && definition.source === "user");
    if (!loaded) return { ok: false, errors: errors.length ? errors : ["mode could not be loaded"], warnings };
    return { ok: errors.length === 0, errors, warnings, ...legacyCompatibility(loaded) };
  }

  /** Parse with the same loader as reload, supplying draft companions when present. */
  async function validateBundle(
    id: string,
    modeDir: string,
    source: string,
    draft?: ModeBundleContents,
  ): Promise<ModeDocumentValidation> {
    if (Buffer.byteLength(source) > MODE_LIMITS.fileBytes) {
      return { ok: false, errors: [`mode.yaml: larger than ${MODE_LIMITS.fileBytes} bytes`], warnings: [] };
    }
    let contents: Awaited<ReturnType<typeof readUserModeBundle>>;
    try {
      contents = await withRecoveredMode(modeDir, () => readUserModeBundle(modeDir, draft ? { draft, strict: true } : { source }));
    } catch (error) {
      if (!(error instanceof Error && "errorCode" in error && error.errorCode === "MODE_DEFINITION_INVALID")) throw error;
      return { ok: false, errors: [error.message], warnings: [] };
    }
    const { templates, ...bundle } = contents;
    const result = loadModeDefinitions({
      userDocuments: [{
        dirName: basename(modeDir),
        filePath: join(modeDir, MODE_DOCUMENT_NAME),
        source: "",
        templates,
        bundle,
      }],
    });
    const diagnostic = result.diagnostics.find((entry) => entry.modeId === id)
      ?? (draft ? result.diagnostics.find((entry) => entry.filePath === bundle.filePath) : undefined);
    const errors = diagnostic?.errors ?? [];
    const warnings = diagnostic?.warnings ?? [];
    const loaded = result.definitions.find((definition) => definition.id === id && definition.bundle !== undefined);
    if (!loaded) return { ok: false, errors: errors.length ? errors : [draft ? "id: must match the mode being edited" : "the bundle could not be loaded"], warnings };
    const simulation = draft && loaded.composition && errors.length === 0 ? {
      ...loaded, bundle: undefined, prompt: "",
      artifacts: loaded.artifacts.map(({ template: _template, ...artifact }) => artifact),
      stages: loaded.stages.map((stage) => ({ ...stage, prompt: "", onEnter: [], onCompaction: [] })),
    } : undefined;
    return { ok: errors.length === 0, errors, warnings, ...(simulation ? { simulation } : {}),
      ...modeAuthoringWarnings(loaded), ...legacyCompatibility(loaded) };
  }

  /** Read one bundle: the `mode.yaml` text and every document it names. */
  async function readBundle(id: string): Promise<ModeBundleContents> {
    assertWritableId(id);
    const builtin = await readBuiltin(id);
    if (builtin) return builtin.legacy ? bundleContents(builtin.legacy) : { source: builtin.shipped, prompt: "", agents: {} };
    const { modeDir } = await locate(id, true);
    const contents = await readModeBundle(modeDir, { strict: true });
    if (contents.source === null) {
      throw modeError("MODE_NOT_FOUND", `Mode "${id}" has no ${MODE_BUNDLE_FILE}`);
    }
    return { source: contents.source, prompt: contents.prompt, agents: contents.agents };
  }

  return {
    directory: dir,
    /** Rescans `~/.pi/modes`, so edits made outside the app show up. */
    catalog: (): Promise<ModeCatalog> => refresh(),
    refresh,
    isShippedBuiltin: async (id: string) => isManagedBuiltin(id) && (await resolveBuiltin(id)).definition?.source === "builtin",
    assertEditable,
    assertEnabled,
    assertAvailability: switches.assertEnabled,
    selectBuiltin(id: string, selection: BuiltinOverrideInfo["selection"], fingerprint: string): Promise<ModeCatalog> {
      return runUnderSelection(id, async () => {
        if (!isManagedBuiltin(id) || !isOverrideFingerprint(fingerprint) || (selection !== "legacy" && selection !== "builtin")) {
          throw modeError("INVALID_ARGUMENT", "Expected a built-in mode, selection and fingerprint");
        }
        const { entry: { override } } = await resolveBuiltin(id);
        if (!override || override.fingerprint !== fingerprint) {
          throw modeError("MODE_DEFINITION_INVALID", "The built-in override changed; refresh and choose again");
        }
        if (selection === "legacy" && override.status !== "valid") {
          throw modeError("MODE_DEFINITION_INVALID", "The legacy override is not valid");
        }
        await saveBuiltinChoice(dir, id, { selection, fingerprint });
        return refresh();
      });
    },
    setEnabled(id: string, enabled: boolean): Promise<ModeCatalog> {
      const write = pendingSwitch.then(async () => {
        assertWritableId(id);
        if (typeof enabled !== "boolean") throw modeError("INVALID_ARGUMENT", "enabled must be boolean");
        if (!(await current()).catalog.modes.some((entry) => entry.id === id && !entry.reserved)) {
          throw modeError("MODE_NOT_FOUND", `Unknown mode "${id}"`);
        }
        await switches.set(id, enabled);
        return refresh();
      });
      pendingSwitch = write.then(() => undefined, () => undefined);
      return write;
    },
    /** Parsed definition, or undefined for an unknown or unavailable id. */
    definition: async (id: string): Promise<ModeDefinition | undefined> =>
      isManagedBuiltin(id) ? (await resolveBuiltin(id)).definition : (await current()).definitions.get(id),
    async legacyPtcBundle(saved: ModeDefinition) {
      if (!saved.bundle || !Array.isArray(saved.bundle.disabledSkills)) return undefined;
      const matches = [];
      for (const document of await readUserModeDocuments(dir)) {
        if (!document.bundle?.source) continue;
        const references = readModeBundleReferences(document.bundle.source);
        if (!references.ok || references.frontmatter.builtinOverride !== undefined) continue;
        const parsed = parseUserModeDocument(document, { source: "user", fallbackName: document.dirName });
        if (!parsed.ok || parsed.definition.id !== "ptc" || !parsed.definition.bundle) continue;
        const bundle = parsed.definition.bundle;
        const expected = { ...parsed.definition, bundle: { ...bundle, disabledSkills: saved.bundle.disabledSkills } };
        if (!isDeepStrictEqual(JSON.parse(JSON.stringify(expected)), saved)) continue;
        matches.push({
          bundle: { ...bundle, disabledSkills: [...new Set([...bundle.disabledSkills, ...saved.bundle.disabledSkills])] },
          skillsDirectory: () => modeSkillsDirectory(join(dir, document.dirName), false),
        });
      }
      return matches.length === 1 ? matches[0] : undefined;
    },
    /**
     * Snapshot attached to `session.configure`. Agent and Plan keep their
     * builtin Host semantics and need none; every other mode must resolve.
     */
    async snapshotFor(mode: string): Promise<ModeDefinition | undefined> {
      await switches.assertEnabled(mode);
      const builtin = isManagedBuiltin(mode) ? await availableBuiltin(mode) : undefined;
      if (isAgentLikeMode(mode) || mode === "plan") return undefined;
      const definition = builtin?.definition ?? (await current()).definitions.get(mode);
      if (!definition) throw modeError("MODE_NOT_FOUND", `Mode "${mode}" is not available`);
      return definition;
    },
    /**
     * Document of a mode, for the settings editor. A bundle directory returns
     * its `mode.yaml`; a legacy directory returns `mode.md`; a builtin without
     * an override returns the shipped source.
     */
    async read(id: string): Promise<ModeDocumentReadResult> {
      const active = await readBuiltin(id);
      if (active?.legacy) {
        const { document } = active.legacy;
        return { id, source: document.bundle?.source ?? document.source, filePath: document.filePath, builtin: true };
      }
      if (active) return { id, source: active.shipped, builtin: true };
      const builtin = builtinModeSource(id);
      if (builtin === undefined && !isModeId(id)) throw modeError("MODE_ID_INVALID", "invalid mode id");
      const { modeDir } = await locate(id, true);
      const document = await withRecoveredMode(modeDir, async () => {
        for (const reference of [MODE_BUNDLE_FILE, MODE_DOCUMENT_NAME]) {
          const file = await readModeBundleFile(modeDir, reference, MODE_LIMITS.fileBytes);
          if (file.problem) throw unreadableModeFile(reference, file.problem);
          if (file.text !== null) {
            if (reference === MODE_DOCUMENT_NAME) await readLegacyModeTemplates(modeDir, file.text, true);
            return { id, source: file.text, filePath: join(modeDir, reference), builtin: builtin !== undefined };
          }
        }
        return undefined;
      });
      if (document) return document;
      if (builtin !== undefined) return { id, source: builtin, builtin: true };
      throw modeError("MODE_NOT_FOUND", `Mode "${id}" does not exist`);
    },
    validate,
    readBundle,
    /**
     * Write a document.
     *
     * A YAML source is written as a bundle through `writeBundle`, so a caller
     * that only edits `mode.yaml` cannot accidentally erase the documents it
     * references. A Markdown source keeps the legacy behaviour exactly.
     */
    async write(id: string, source: string, format?: "legacy", writeOptions: ModeWriteOptions = {}): Promise<ModeCatalog> {
      assertWritableId(id);
      return runUnderSelection(id, async () => {
        const legacy = await editableBuiltin(id, undefined, writeOptions.createOnly);
        const bundle = format === undefined && (legacy?.format === "bundle" || isModeBundleSource(source));
        if (legacy && bundle !== (legacy.format === "bundle")) throw modeError("MODE_DEFINITION_INVALID", formatMessage);
        if (bundle) {
          const current = legacy ? bundleContents(legacy) : writeOptions.createOnly ? undefined : await readBundle(id).catch((error: unknown) => {
            if (error instanceof Error && "errorCode" in error && error.errorCode === "MODE_NOT_FOUND") return undefined;
            throw error;
          });
          return saveBundle(id, { source, prompt: current?.prompt ?? "", agents: current?.agents ?? {} }, writeOptions, legacy);
        }
        const { modeDir, known, occupiedBy } = await locate(id, true);
        if (writeOptions.createOnly && (known || occupiedBy !== undefined || isBuiltinId(id))) throw modeAlreadyExists(id);
        assertValidDefinition(await validate(id, source, format));
        await changeModeFiles(() => writeLegacyMode(modeDir, source, known && !writeOptions.createOnly, legacy?.document.source));
        options.logger?.app("settings", "info", "mode definition saved", { data: { id } });
        return refresh();
      });
    },
    writeBundle(id: string, contents: ModeBundleContents, writeOptions: ModeWriteOptions = {}): Promise<ModeCatalog> {
      return runUnderSelection(id, async () => saveBundle(id, contents, writeOptions, await editableBuiltin(id, "bundle", writeOptions.createOnly)));
    },
    editBundle(id: string, edit: (source: string) => string): Promise<ModeCatalog> {
      return runUnderSelection(id, async () => {
        const legacy = await editableBuiltin(id, "bundle");
        const bundle = legacy ? bundleContents(legacy) : await readBundle(id);
        const source = edit(bundle.source);
        if (source === bundle.source) return refresh();
        return saveBundle(id, { ...bundle, source }, {}, legacy);
      });
    },
    copy,
    skillsDirectory,
    withBuiltinSkillPolicy<T>(id: string, use: (policy: ModeSkillPolicy | undefined) => Promise<T>): Promise<T> | undefined {
      if (!isManagedBuiltin(id)) return undefined;
      return runUnderSelection(id, async () => {
        const { definition, legacy } = await availableBuiltin(id);
        if (!legacy || !definition.bundle) return use(undefined);
        const modeDir = join(dir, id);
        await modeSkillsDirectory(modeDir, false);
        return use({ modeDir, disabled: new Set(definition.bundle.disabledSkills) });
      });
    },
    /** The legacy service still restores a builtin by removing its override. */
    async remove(id: string): Promise<ModeCatalog> {
      assertWritableId(id);
      if (isManagedBuiltin(id)) throw modeError("MODE_DEFINITION_INVALID", "Switch to the shipped recipe without deleting the legacy override");
      const { modeDir, known } = await locate(id, true);
      if (!known) throw modeError("MODE_NOT_FOUND", `Mode "${id}" does not exist`);
      const removed = await changeModeFiles(() => removeModeFiles(modeDir));
      if (!removed) {
        // Unmanaged files can keep the directory in place without keeping a mode active.
        options.logger?.app("settings", "info", "mode files removed, directory kept", { data: { id } });
      }
      options.logger?.app("settings", "info", "mode definition deleted", { data: { id } });
      return refresh();
    },
  };

  /**
   * Write a whole bundle: `mode.yaml` plus the prompt and the private agent
   * documents it references. Nothing is written unless every reference stays
   * inside the mode directory and every document the map names is supplied;
   * `writeModeBundle` enforces both before it touches the disk.
   */
  async function saveBundle(
    id: string,
    contents: ModeBundleContents,
    writeOptions: ModeWriteOptions,
    legacy?: LegacyBuiltinDocument,
  ): Promise<ModeCatalog> {
    assertWritableId(id);
    if (legacy && Buffer.byteLength(contents.source) <= MODE_LIMITS.fileBytes && isVersionedBuiltinSource(contents.source)) {
      throw modeError("MODE_DEFINITION_INVALID", formatMessage);
    }
    const { modeDir, occupiedBy, known } = await locate(id, true);
    if (writeOptions.createOnly && (known || occupiedBy !== undefined || isBuiltinId(id))) {
      throw modeAlreadyExists(id);
    }
    if (occupiedBy !== undefined) {
      throw modeError(
        "MODE_DEFINITION_INVALID",
        `the directory "${basename(modeDir)}" already holds the mode "${occupiedBy}"`,
      );
    }
    assertValidDefinition(await validateBundle(id, modeDir, contents.source, contents));
    await changeModeFiles(() => writeModeBundle(modeDir, contents, known && !writeOptions.createOnly, legacy?.document.bundle?.source ?? undefined));
    options.logger?.app("settings", "info", "mode bundle saved", { data: { id } });
    return refresh();
  }

  /** Duplicate the bundle and its scoped skills, leaving unrelated files in place. */
  async function copy(fromId: string, toId: string): Promise<ModeCatalog> {
    assertWritableId(fromId);
    assertWritableId(toId);
    if (fromId === toId) throw modeError("MODE_ID_INVALID", "a mode cannot be copied onto itself");
    if (isBuiltinId(toId)) {
      throw modeError("MODE_ID_INVALID", `"${toId}" is a builtin mode id; choose another name`);
    }
    return runUnderSelection(fromId, async () => {
      const legacy = await editableBuiltin(fromId, "bundle");
      const from = await locate(fromId, true);
      if (!from.known) throw modeError("MODE_NOT_FOUND", `Mode "${fromId}" does not exist`);
      const to = await locate(toId, false);
      if (to.occupiedBy !== undefined) {
        throw modeError("MODE_DEFINITION_INVALID", `the directory "${basename(to.modeDir)}" already holds the mode "${to.occupiedBy}"`);
      }
      await copyModeBundle(from.modeDir, to.modeDir, legacy?.document.bundle?.source ?? undefined);
      options.logger?.app("settings", "info", "mode bundle copied", { data: { from: fromId, to: toId } });
      return refresh();
    });
  }

  /** `skills/` of a mode, so settings can open it in the file manager. */
  async function skillsDirectory(id: string, create = false): Promise<string> {
    assertWritableId(id);
    return runUnderSelection(id, async () => {
      await assertEditable(id);
      const { modeDir } = await locate(id, true);
      return modeSkillsDirectory(modeDir, create);
    });
  }
}

/**
 * Whether a source is a `mode.yaml` body rather than a legacy document.
 *
 * A legacy `mode.md` may start with `---` frontmatter or with plain text, and
 * its frontmatter always sits between `---` lines — it is a Markdown document.
 * A `mode.yaml` is a plain map, so it starts with a `key:` line. Deciding by
 * shape (rather than by which editor the user opened) is what lets the same
 * `write` call keep both formats working.
 */
export function isModeBundleSource(source: string): boolean {
  const text = source.replace(/^\uFEFF/, "").replace(/^\s+/, "");
  if (!text) return false;
  if (text.startsWith("---")) return false;
  return /^[A-Za-z][A-Za-z0-9_]*\s*:(\s|$)/.test(text);
}
