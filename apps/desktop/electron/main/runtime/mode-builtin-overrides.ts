import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { parseDocument } from "yaml";
import { loadModeDefinitions, type UserModeBundleFile, type UserModeDocument } from "@pi-desktop/agent-runtime";
import {
  BUILTIN_MODE_IDS, MODE_BUNDLE_FILE, MODE_DOCUMENT_FILE, MODE_LIMITS,
  type BuiltinOverrideInfo, type ModeCatalogEntry, type ModeDefinition, type ModeDiagnostic,
} from "@pi-desktop/shared";
import { inspectModeDirectory, readLegacyModeTemplates, readModeBundleFile, readUserModeBundle, writeModePreference } from "./mode-bundle-storage";

type BuiltinId = (typeof BUILTIN_MODE_IDS)[number];
let shippedBuiltins: ReturnType<typeof loadModeDefinitions> | undefined;
export function shippedBuiltinRecipe(id: BuiltinId) {
  shippedBuiltins ??= loadModeDefinitions({ userDocuments: [], composedBuiltins: true });
  const entry = shippedBuiltins.catalog.find((candidate) => candidate.id === id);
  const definition = shippedBuiltins.definitions.find((candidate) => candidate.id === id);
  if (!entry || !definition) throw new Error(`Missing shipped recipe for "${id}"`);
  return { entry, definition };
}
type Choice = Pick<BuiltinOverrideInfo, "selection" | "fingerprint">;
type Recipe = { entry: Omit<ModeCatalogEntry, "enabled">; definition?: ModeDefinition };
export type LegacyBuiltinDocument = {
  format: "bundle" | "legacy";
  document: UserModeDocument;
};

export function isBuiltinId(id: string): id is BuiltinId {
  return (BUILTIN_MODE_IDS as readonly string[]).includes(id);
}

/** Detect the version key without constructing values or reading any companion files. */
export function isVersionedBuiltinSource(source: string): boolean {
  return parseDocument(source, { schema: "core", merge: false }).has("version");
}

const preferenceDir = (root: string) => join(root, ".builtin-overrides");
const filename = (id: BuiltinId) => `mode-${id}.json`;
export const isOverrideFingerprint = (value: unknown): value is string =>
  typeof value === "string" && value.length === 64 && /^[a-f0-9]+$/.test(value);

async function readChoice(root: string, id: BuiltinId): Promise<{ choice?: Choice; problem?: string }> {
  const file = await readModeBundleFile(preferenceDir(root), filename(id), 256);
  if (file.problem) return { problem: file.problem };
  if (file.text === null) return {};
  try {
    const value: unknown = JSON.parse(file.text);
    if (value && typeof value === "object" && "selection" in value && "fingerprint" in value
      && (value.selection === "builtin" || value.selection === "legacy") && isOverrideFingerprint(value.fingerprint)) {
      return { choice: { selection: value.selection, fingerprint: value.fingerprint } };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { problem: "expected a selection and a fingerprint" };
}

export function saveBuiltinChoice(root: string, id: BuiltinId, choice: Choice): Promise<void> {
  return writeModePreference(preferenceDir(root), filename(id), `${JSON.stringify(choice)}\n`);
}

const pending = new Map<string, Promise<void>>();
/** A choice and every operation using the active writable builtin share a lock, even across catalog instances. */
export function withBuiltinSelection<T>(root: string, id: string, use: () => Promise<T>): Promise<T> {
  const path = resolve(root, id);
  const key = process.platform === "win32" ? path.toLowerCase() : path;
  const operation = (pending.get(key) ?? Promise.resolve()).then(use);
  const settled = operation.then(() => undefined, () => undefined);
  pending.set(key, settled);
  return operation.finally(() => {
    if (pending.get(key) === settled) pending.delete(key);
  });
}

function fingerprint(file: UserModeBundleFile, document: UserModeDocument | undefined): string {
  const textOf = ({ path, text, problem }: UserModeBundleFile) => [path, text, problem];
  const bundle = document?.bundle;
  return createHash("sha256").update(JSON.stringify([
    textOf(file), bundle?.prompt && textOf(bundle.prompt), bundle?.subagents.map(textOf),
    Object.entries(document?.templates ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  ])).digest("hex");
}

export async function resolveBuiltinOverride(
  root: string, id: BuiltinId,
): Promise<Recipe & { legacy?: LegacyBuiltinDocument; diagnostics: ModeDiagnostic[]; reserved?: Recipe["entry"] }> {
  const shipped = shippedBuiltinRecipe(id);
  const dir = join(root, id);
  // Most users have no override directory. Do not enumerate user modes or read preferences.
  const directory = await inspectModeDirectory(dir).catch(() => null); // The checked read below reports unsafe or unreadable paths.
  if (directory === undefined) return { ...shipped, diagnostics: [] };
  const yaml = await readModeBundleFile(dir, MODE_BUNDLE_FILE, MODE_LIMITS.fileBytes);
  const format = yaml.text !== null || yaml.problem ? "bundle" : "legacy";
  const file = format === "bundle" ? yaml : await readModeBundleFile(dir, MODE_DOCUMENT_FILE, MODE_LIMITS.fileBytes);
  const filePath = join(dir, file.path);
  const diagnostics: ModeDiagnostic[] = [];
  if (file.text === null && !file.problem) return { ...shipped, diagnostics };
  if (format === "bundle" && file.text !== null && isVersionedBuiltinSource(file.text)) {
    diagnostics.push({ modeId: id, filePath, errors: [], warnings: ["mode.yaml: versioned files cannot override a built-in mode and are ignored"] });
    return { ...shipped, diagnostics };
  }

  let legacy: LegacyBuiltinDocument | undefined;
  let accepted: Recipe | undefined;
  if (file.text !== null) {
    const input = { dirName: id, filePath, source: file.text };
    let document: UserModeDocument;
    if (format === "bundle") {
      const { templates, ...bundle } = await readUserModeBundle(dir, { source: file.text });
      document = { ...input, source: "", templates, bundle };
    } else {
      document = { ...input, templates: await readLegacyModeTemplates(dir, file.text) };
    }
    legacy = { format, document };
    // The official legacy loader enforces the original id, permission and stage rules.
    const result = loadModeDefinitions({ userDocuments: [document] });
    // A pre-upgrade custom PTC document is not an override or a selectable recipe.
    const reserved = result.catalog.find(item => item.id === id && item.reserved);
    if (reserved) return { ...shipped, diagnostics: result.diagnostics, reserved };
    diagnostics.push(...result.diagnostics.filter((item) => item.modeId === id));
    const definition = result.definitions.find((item) => item.id === id && item.source === "user");
    const entry = result.catalog.find((item) => item.id === id && item.customized);
    if (definition && entry) accepted = { definition, entry };
  } else {
    diagnostics.push({ modeId: id, filePath, errors: [`${file.path}: ${file.problem}`], warnings: [] });
  }
  const current = fingerprint(file, legacy?.document);
  const { choice, problem } = await readChoice(root, id);
  if (problem) diagnostics.push({
    modeId: id, filePath: join(preferenceDir(root), filename(id)), errors: [],
    warnings: [`Cannot read built-in override preference: ${problem}`],
  });
  const override: BuiltinOverrideInfo = {
    selection: choice?.selection ?? "legacy",
    status: accepted ? "valid" : "invalid",
    fingerprint: current,
    notice: choice?.fingerprint !== current,
    ...(accepted?.definition ? { legacy: accepted.definition.budget } : {}),
    builtin: shipped.definition.budget,
  };
  if (override.selection === "builtin") return { ...shipped, entry: { ...shipped.entry, override }, diagnostics };
  // A corrupt choice might previously have selected the shipped recipe. Do not silently run the legacy one.
  if (!problem && accepted) return { ...accepted, entry: { ...accepted.entry, override }, legacy, diagnostics };
  return { entry: { ...shipped.entry, customized: true, available: false, filePath, override }, diagnostics };
}
