import {
  BUILTIN_MODE_IDS,
  type BuiltinOverrideInfo,
  type ModeBudget,
  IPC,
  MODE_ICONS,
  type ModeBundleContents,
  type ModeBundleSettingsRequest,
  type ModeBundleWriteRequest,
  type ModeCatalog,
  type ModeCatalogEntry,
  type ModeCopyRequest,
  type ModeDiagnostic,
  type ModeControlRequest,
  type ModeDocumentReadResult,
  type ModeDocumentValidation,
  type ModeDocumentWriteRequest,
  type ModeResolveRequest,
  type ModeReviewArtifactRequest,
  type ModeReviewArtifactResult,
  type ModeRun,
  type ModeSkillsResult,
  type ModesChangedEvent,
  type ModeUpdateRequest,
} from "@pi-desktop/shared";

/**
 * The renderer's mode surface (ADR mode-definitions).
 *
 * Electron main owns the definition files (`~/.pi/modes`) and host-core owns
 * run state; this module only forwards requests and narrows pushed payloads.
 * A rejection keeps its `MODE_*` code as `code` so the UI can name it.
 */

export type ModeRunControlResult = { run: ModeRun | null; continue: boolean };

export type ModesApiError = Error & { code?: string; details?: unknown };

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const bridge = window.piDesktop;
  if (!bridge?.invoke) throw new Error("piDesktop preload bridge unavailable");
  const result = await bridge.invoke<T>(channel, ...args);
  if (!result.ok) {
    throw Object.assign(new Error(result.error.message), {
      code: result.error.code,
      details: result.error.details,
    }) as ModesApiError;
  }
  return result.data;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
function readBudget(value: unknown): ModeBudget | undefined {
  const budget = record(value);
  const valid = (n: unknown): n is number | null => n === null || (typeof n === "number" && Number.isSafeInteger(n) && n > 0);
  return budget && valid(budget.maxTurns) && valid(budget.maxTokens)
    ? { maxTurns: budget.maxTurns, maxTokens: budget.maxTokens } : undefined;
}

function readOverride(value: unknown): BuiltinOverrideInfo | undefined {
  const info = record(value);
  if (!info || (info.selection !== "legacy" && info.selection !== "builtin") ||
    (info.status !== "valid" && info.status !== "invalid") || typeof info.notice !== "boolean" ||
    typeof info.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(info.fingerprint)) return undefined;
  const builtin = readBudget(info.builtin);
  const legacy = readBudget(info.legacy);
  if (!builtin || (info.status === "valid" && !legacy)) return undefined;
  return { selection: info.selection, status: info.status, notice: info.notice, fingerprint: info.fingerprint,
    builtin, ...(legacy ? { legacy } : {}) };
}


/** A pushed catalog has the wire shape the renderer reads, or is dropped. */
export function parseModeCatalog(value: unknown): ModeCatalog | null {
  const catalog = record(value);
  if (!catalog || !Array.isArray(catalog.modes) || typeof catalog.directory !== "string") return null;
  const modes: ModeCatalogEntry[] = [];
  for (const entry of catalog.modes) {
    const mode = record(entry);
    if (
      !mode ||
      typeof mode.id !== "string" ||
      typeof mode.label !== "string" ||
      (mode.source !== "builtin" && mode.source !== "user") ||
      typeof mode.available !== "boolean"
    ) {
      continue;
    }
    const icon = MODE_ICONS.find((value) => value === mode.icon);
    const override = mode.source === "builtin" && BUILTIN_MODE_IDS.some(id => id === mode.id)
      ? readOverride(mode.override) : undefined;
    const stageCount = mode.stageCount;
    modes.push({
      ...(override ? { override } : {}),
      id: mode.id,
      label: mode.label,
      description: typeof mode.description === "string" ? mode.description : "",
      source: mode.source,
      staged: mode.staged === true,
      ...(typeof stageCount === "number" && Number.isSafeInteger(stageCount) && stageCount >= 0 ? { stageCount } : {}),
      ...(mode.hasStageTransition === true ? { hasStageTransition: true } : {}),
      available: mode.available,
      enabled: mode.enabled === true,
      ...(mode.source === "builtin" && mode.readOnly === true ? { readOnly: true } : {}),
      ...(icon ? { icon } : {}),
      ...(mode.reserved === true ? { reserved: true } : {}),
      ...(mode.customized === true ? { customized: true } : {}),
      ...(typeof mode.filePath === "string" ? { filePath: mode.filePath } : {}),
    });
  }
  const diagnostics: ModeDiagnostic[] = [];
  for (const entry of Array.isArray(catalog.diagnostics) ? catalog.diagnostics : []) {
    const diagnostic = record(entry);
    if (!diagnostic || typeof diagnostic.modeId !== "string") continue;
    diagnostics.push({
      modeId: diagnostic.modeId,
      ...(typeof diagnostic.filePath === "string" ? { filePath: diagnostic.filePath } : {}),
      errors: strings(diagnostic.errors),
      warnings: strings(diagnostic.warnings),
    });
  }
  return { modes, diagnostics, directory: catalog.directory };
}

/** A run payload must carry the identity and revision the UI acts on. */
export function parseModeRun(value: unknown): ModeRun | null {
  const run = record(value);
  if (
    !run ||
    typeof run.id !== "string" ||
    typeof run.sessionId !== "string" ||
    typeof run.modeId !== "string" ||
    typeof run.stageId !== "string" ||
    typeof run.state !== "string" ||
    typeof run.revision !== "number"
  ) {
    return null;
  }
  return run as unknown as ModeRun;
}

export function parseModesChangedEvent(value: unknown): ModesChangedEvent | null {
  const event = record(value);
  if (!event || typeof event.sessionId !== "string" || !event.sessionId) return null;
  if (event.run === null || event.run === undefined) return { sessionId: event.sessionId, run: null };
  const run = parseModeRun(event.run);
  return run ? { sessionId: event.sessionId, run } : null;
}

function runResult(value: { run?: unknown; continue?: unknown } | null | undefined): ModeRunControlResult {
  return { run: parseModeRun(value?.run), continue: value?.continue === true };
}

type ModeSourceRequest = ModeDocumentWriteRequest & { format?: "legacy" };

export const modesApi = {
  catalog: () => invoke<unknown>(IPC.invoke.modesCatalog).then(parseModeCatalog),
  setEnabled: (id: string, enabled: boolean) => invoke<unknown>(IPC.invoke.modesSetEnabled, id, enabled).then(parseModeCatalog),
  async selectBuiltin(id: string, selection: BuiltinOverrideInfo["selection"], fingerprint: string): Promise<ModeCatalog> {
    const catalog = parseModeCatalog(await invoke<unknown>(IPC.invoke.modesSelectBuiltin, id, selection, fingerprint));
    if (!catalog) throw new Error("Invalid builtin selection response");
    return catalog;
  },
  read: (id: string) => invoke<ModeDocumentReadResult>(IPC.invoke.modesRead, id),
  validate: (request: ModeSourceRequest | ModeBundleWriteRequest) =>
    invoke<ModeDocumentValidation>(IPC.invoke.modesValidate, request),
  write: (request: ModeSourceRequest) =>
    invoke<unknown>(IPC.invoke.modesWrite, request).then(parseModeCatalog),
  remove: (id: string) => invoke<unknown>(IPC.invoke.modesDelete, id).then(parseModeCatalog),
  /**
   * `mode.yaml` bundles (issue #2544). Reading returns texts keyed by the
   * relative reference the map declared; writing sends the map and those same
   * keys, so the renderer never names a path of its own.
   */
  readBundle: (id: string) => invoke<ModeBundleContents>(IPC.invoke.modesBundleRead, id),
  writeBundle: (request: ModeBundleWriteRequest) =>
    invoke<unknown>(IPC.invoke.modesBundleWrite, request).then(parseModeCatalog),
  copy: (request: ModeCopyRequest) =>
    invoke<unknown>(IPC.invoke.modesCopy, request).then(parseModeCatalog),
  saveBundleSettings: (request: ModeBundleSettingsRequest) =>
    invoke<unknown>(IPC.invoke.modesBundleSettings, request).then(parseModeCatalog),
  skills: (id: string) => invoke<ModeSkillsResult>(IPC.invoke.modesSkills, id),
  openSkillsDirectory: (id: string) =>
    invoke<{ directory: string }>(IPC.invoke.modesSkillsOpen, id),
  getRun: (sessionId: string) =>
    invoke<{ run?: unknown }>(IPC.invoke.modesRunGet, sessionId).then((result) => parseModeRun(result?.run)),
  listOpen: (sessionId: string) => invoke<{ runs: unknown[] }>(IPC.invoke.modesRunListOpen, sessionId)
    .then(({ runs }) => runs.map(parseModeRun).filter((run): run is ModeRun => run?.sessionId === sessionId)),
  controlRun: (request: ModeControlRequest) =>
    invoke<{ run?: unknown; continue?: unknown }>(IPC.invoke.modesRunControl, request).then(runResult),
  updateRun: (request: ModeUpdateRequest) =>
    invoke<{ run?: unknown; continue?: unknown }>(IPC.invoke.modesRunUpdate, request).then(runResult),
  resolveRun: (request: ModeResolveRequest) =>
    invoke<{ run?: unknown; continue?: unknown }>(IPC.invoke.modesRunResolve, request).then(runResult),
  reviewArtifact: (request: ModeReviewArtifactRequest) =>
    invoke<ModeReviewArtifactResult>(IPC.invoke.modesRunReviewArtifact, request),
  onCatalogChanged: (listener: (catalog: ModeCatalog) => void): (() => void) => {
    const bridge = window.piDesktop;
    if (!bridge?.on) return () => undefined;
    return bridge.on(IPC.event.modesCatalogChanged, (payload) => {
      const catalog = parseModeCatalog(payload);
      if (catalog) listener(catalog);
    });
  },
  onRunChanged: (listener: (event: ModesChangedEvent) => void): (() => void) => {
    const bridge = window.piDesktop;
    if (!bridge?.on) return () => undefined;
    return bridge.on(IPC.event.modesChanged, (payload) => {
      const event = parseModesChangedEvent(payload);
      if (event) listener(event);
    });
  },
};
