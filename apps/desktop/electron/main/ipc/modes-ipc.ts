/**
 * Mode definition and mode run channels (ADR mode-definitions).
 *
 * Catalog edits stay in Electron main (`~/.pi/modes`); run state stays in
 * host-core. Every renderer argument is checked here before it reaches either.
 */
import {
  BUILTIN_MODE_IDS,
  IPC,
  MODE_REJECTION_FEEDBACK_MAX_BYTES,
  isModeId,
  type ModeBundleWriteRequest,
  type ModeControlAction,
  type ModeControlRequest,
  type ModeCopyRequest,
  type ModeResolveAction,
  type ModeResolveRequest,
  type ModeRunBudget,
  type ModeUpdateRequest,
} from "@pi-desktop/shared";
import {
  hasBundleSettingsPatch,
  openModeSkillsDirectory,
  readModeSkillsState,
  saveModeBundleSettings,
  type ModeBundleSettingsPatch,
} from "../runtime/mode-bundle-settings";
import type { ModeCatalogService } from "../runtime/mode-catalog";
import type { ModeRunCoordinator } from "../runtime/mode-runs";
import type { IpcRegistrar } from "./types";

export type ModesIpcDependencies = {
  invalidateCacheWarming?: () => Promise<void>;
  registrar: IpcRegistrar;
  catalog: ModeCatalogService;
  runs: ModeRunCoordinator;
  /**
   * The host's trusted shell (`shell.openPath`), injected so the mode settings
   * can open a mode's `skills/` folder without this module importing Electron.
   * A missing implementation reports the channel as unsupported instead of
   * silently doing nothing.
   */
  openPath?: (path: string) => Promise<string>;
};

function invalid(message: string): Error {
  return Object.assign(new Error(message), { errorCode: "INVALID_ARGUMENT" });
}

function modeIdArg(value: unknown): string {
  if (!isModeId(value)) throw invalid("mode id is invalid");
  return value;
}

function sourceArg(value: unknown): string {
  if (typeof value !== "string") throw invalid("source must be a string");
  return value;
}

function sessionIdArg(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) throw invalid("sessionId is invalid");
  return value;
}

function runRequestArg(value: unknown): { sessionId: string; runId: string; expectedRevision: number; action: unknown } {
  const request = (value ?? {}) as Record<string, unknown>;
  const runId = request.runId;
  const expectedRevision = request.expectedRevision;
  if (typeof runId !== "string" || !runId.trim() || runId.length > 200) throw invalid("runId is invalid");
  if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw invalid("expectedRevision is invalid");
  }
  return { sessionId: sessionIdArg(request.sessionId), runId, expectedRevision, action: request.action };
}

const CONTROL_ACTIONS: readonly ModeControlAction[] = ["pause", "pauseAfterTurn", "interrupt", "resume", "stop", "remove"];
/** Same ceiling as the Host's run input. */
const MAX_INPUT_LENGTH = 100_000;

function budgetLimitArg(value: unknown, name: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw invalid(`${name} is invalid`);
  return value;
}

/** Shape check only; the Host owns the range and the run state. */
export function modeUpdateRequestArg(value: unknown): ModeUpdateRequest {
  const { action: _action, ...base } = runRequestArg(value);
  const request = (value ?? {}) as Record<string, unknown>;
  const update: ModeUpdateRequest = base;
  if (request.input !== undefined) {
    if (typeof request.input !== "string" || !request.input.trim() || request.input.length > MAX_INPUT_LENGTH) {
      throw invalid("input is invalid");
    }
    update.input = request.input;
  }
  if (request.acceptance !== undefined) {
    if (typeof request.acceptance !== "string" || new TextEncoder().encode(request.acceptance.trim()).length > 8_000) {
      throw invalid("acceptance is invalid");
    }
    update.acceptance = request.acceptance;
  }
  if (request.budget !== undefined) {
    const budget = (request.budget ?? {}) as Record<string, unknown>;
    if (typeof request.budget !== "object" || request.budget === null || !("maxTurns" in budget) || !("maxTokens" in budget)) {
      throw invalid("budget is invalid");
    }
    update.budget = {
      maxTurns: budgetLimitArg(budget.maxTurns, "budget.maxTurns"),
      maxTokens: budgetLimitArg(budget.maxTokens, "budget.maxTokens"),
    } satisfies ModeRunBudget;
  }
  if (update.input === undefined && update.acceptance === undefined && update.budget === undefined) throw invalid("nothing to update");
  return update;
}
const RESOLVE_ACTIONS: readonly ModeResolveAction[] = ["approve", "reject", "start"];

/**
 * A bundle write: the map plus exactly the documents it names.
 * A save can also say it is the first save of a new draft.
 *
 * Every document text is a string here; whether a reference stays inside the
 * mode directory and whether the map is well-formed is decided where the files
 * are, so this only refuses a shape that could not be a request at all.
 */
function bundleWriteArg(value: unknown): ModeBundleWriteRequest {
  const request = (value ?? {}) as Record<string, unknown>;
  const agents: Record<string, string> = Object.create(null);
  if (request.agents !== undefined) {
    if (typeof request.agents !== "object" || request.agents === null || Array.isArray(request.agents)) {
      throw invalid("agents must map references to documents");
    }
    for (const [reference, text] of Object.entries(request.agents as Record<string, unknown>)) {
      if (typeof text !== "string") throw invalid(`agents["${reference}"] must be a string`);
      agents[reference] = text;
    }
  }
  return {
    id: modeIdArg(request.id),
    source: sourceArg(request.source),
    prompt: sourceArg(request.prompt),
    agents,
    ...createOnlyArg(request.createOnly),
  };
}

function createOnlyArg(value: unknown): { createOnly?: boolean } {
  if (value === undefined) return {};
  if (typeof value !== "boolean") throw invalid("createOnly must be a boolean");
  return { createOnly: value };
}

function legacyFormatArg(value: unknown): "legacy" | undefined {
  if (value === undefined || value === "legacy") return value;
  throw invalid("format must be legacy");
}

function copyArg(value: unknown): ModeCopyRequest {
  const request = (value ?? {}) as Record<string, unknown>;
  return { fromId: modeIdArg(request.fromId), toId: modeIdArg(request.toId) };
}

/**
 * A mode-level patch. Only the two keys the settings page owns are accepted, and
 * at least one must be present: an empty patch would write the bundle for no
 * reason and bump the file's mtime.
 */
function bundleSettingsArg(value: unknown): ModeBundleSettingsPatch {
  const request = (value ?? {}) as Record<string, unknown>;
  const patch: ModeBundleSettingsPatch = {};
  if (request.includeGlobalSubagents !== undefined) {
    if (typeof request.includeGlobalSubagents !== "boolean") {
      throw invalid("includeGlobalSubagents must be true or false");
    }
    patch.includeGlobalSubagents = request.includeGlobalSubagents;
  }
  if (request.disabledSkills !== undefined) {
    if (!Array.isArray(request.disabledSkills)) throw invalid("disabledSkills must be a list of skill ids");
    patch.disabledSkills = request.disabledSkills.map((entry) => {
      if (typeof entry !== "string") throw invalid("disabledSkills accepts skill ids");
      return entry;
    });
  }
  if (!hasBundleSettingsPatch(patch)) throw invalid("nothing to update");
  return patch;
}

export function registerModesIpc({ registrar, catalog, runs, openPath, invalidateCacheWarming }: ModesIpcDependencies): void {
  async function writeMode<T>(write: Promise<T>): Promise<T> {
    const result = await write;
    await invalidateCacheWarming?.();
    return result;
  }
  registrar.handle(IPC.invoke.modesCatalog, async () => catalog.catalog());
  registrar.handle(IPC.invoke.modesSetEnabled, async (id: unknown, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw invalid("enabled must be a boolean");
    return writeMode(catalog.setEnabled(modeIdArg(id), enabled));
  });
  registrar.handle(IPC.invoke.modesSelectBuiltin, async (id: unknown, selection: unknown, fingerprint: unknown) => {
    const mode = modeIdArg(id);
    if (!BUILTIN_MODE_IDS.some(builtin => builtin === mode)) throw invalid("Expected a builtin mode");
    if (selection !== "legacy" && selection !== "builtin") throw invalid("Invalid builtin source");
    if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) throw invalid("Invalid review fingerprint");
    return writeMode(catalog.selectBuiltin(mode, selection, fingerprint));
  });
  registrar.handle(IPC.invoke.modesRead, async (id: unknown) => catalog.read(modeIdArg(id)));
  registrar.handle(IPC.invoke.modesValidate, async (request: unknown) => {
    const { id, source, format, prompt, agents } = (request ?? {}) as Record<string, unknown>;
    if (prompt !== undefined || agents !== undefined) {
      if (format !== undefined) throw invalid("a bundle draft cannot specify a legacy format");
      const draft = bundleWriteArg(request);
      return catalog.validate(draft.id, draft.source, draft);
    }
    return catalog.validate(modeIdArg(id), sourceArg(source), legacyFormatArg(format));
  });
  registrar.handle(IPC.invoke.modesWrite, async (request: unknown) => {
    const { id, source, format, createOnly } = (request ?? {}) as Record<string, unknown>;
    return writeMode(catalog.write(modeIdArg(id), sourceArg(source), legacyFormatArg(format), createOnlyArg(createOnly)));
  });
  registrar.handle(IPC.invoke.modesDelete, async (id: unknown) => writeMode(catalog.remove(modeIdArg(id))));

  registrar.handle(IPC.invoke.modesRunGet, async (sessionId: unknown) => runs.get(sessionIdArg(sessionId)));
  registrar.handle(IPC.invoke.modesRunListOpen, async (sessionId: unknown) => runs.listOpen(sessionIdArg(sessionId)));
  registrar.handle(IPC.invoke.modesRunControl, async (value: unknown) => {
    const request = runRequestArg(value);
    if (!CONTROL_ACTIONS.includes(request.action as ModeControlAction)) throw invalid("action is invalid");
    return runs.control(request as ModeControlRequest);
  });
  registrar.handle(IPC.invoke.modesRunUpdate, async (value: unknown) => runs.update(modeUpdateRequestArg(value)));
  registrar.handle(IPC.invoke.modesRunResolve, async (value: unknown) => {
    const request = runRequestArg(value);
    if (!RESOLVE_ACTIONS.includes(request.action as ModeResolveAction)) throw invalid("action is invalid");
    const { artifactRevision, feedback } = (value ?? {}) as Record<string, unknown>;
    if (artifactRevision !== undefined && (typeof artifactRevision !== "number" || !Number.isSafeInteger(artifactRevision) || artifactRevision < 1)) {
      throw invalid("artifactRevision is invalid");
    }
    if (feedback !== undefined && (request.action !== "reject" || artifactRevision === undefined
      || typeof feedback !== "string" || Buffer.byteLength(feedback) > MODE_REJECTION_FEEDBACK_MAX_BYTES)) {
      throw invalid("feedback is invalid");
    }
    return runs.resolve({ ...(request as ModeResolveRequest),
      ...(artifactRevision === undefined ? {} : { artifactRevision }),
      ...(feedback === undefined ? {} : { feedback }),
    });
  });
  registrar.handle(IPC.invoke.modesRunReviewArtifact, async (value: unknown) => {
    const { sessionId, runId, artifactRevision } = (value ?? {}) as Record<string, unknown>;
    if (typeof runId !== "string" || !runId.trim() || runId.length > 200) throw invalid("runId is invalid");
    if (typeof artifactRevision !== "number" || !Number.isSafeInteger(artifactRevision) || artifactRevision < 1) {
      throw invalid("artifactRevision is invalid");
    }
    return runs.reviewArtifact({ sessionId: sessionIdArg(sessionId), runId, artifactRevision });
  });

  // --- `mode.yaml` bundles (issue #2544) ------------------------------------

  registrar.handle(IPC.invoke.modesBundleRead, async (id: unknown) => catalog.readBundle(modeIdArg(id)));
  registrar.handle(IPC.invoke.modesBundleWrite, async (value: unknown) => {
    const request = bundleWriteArg(value);
    const { id, createOnly, ...contents } = request;
    return writeMode(catalog.writeBundle(id, contents, createOnly ? { createOnly } : undefined));
  });
  registrar.handle(IPC.invoke.modesCopy, async (value: unknown) => {
    const { fromId, toId } = copyArg(value);
    return writeMode(catalog.copy(fromId, toId));
  });
  registrar.handle(IPC.invoke.modesBundleSettings, async (value: unknown) => {
    const id = modeIdArg((value as Record<string, unknown> | null)?.id);
    return writeMode(saveModeBundleSettings(catalog, id, bundleSettingsArg(value)));
  });
  registrar.handle(IPC.invoke.modesSkills, async (id: unknown) => readModeSkillsState(catalog, modeIdArg(id)));
  registrar.handle(IPC.invoke.modesSkillsOpen, async (id: unknown) => {
    if (!openPath) {
      throw Object.assign(new Error("this build cannot open a folder"), { errorCode: "UNSUPPORTED" });
    }
    return openModeSkillsDirectory(catalog, modeIdArg(id), openPath);
  });
}
