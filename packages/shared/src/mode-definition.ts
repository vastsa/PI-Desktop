/**
 * Mode definitions: user-authored operating modes (ADR mode-definitions).
 *
 * A mode is one directory: a new-format `mode.yaml` bundle (prompt file,
 * private subagent documents, skill switches) or the legacy single Markdown
 * document `mode.md`. YAML is read where the document is loaded
 * (agent-runtime); `mode-definition-parse.ts` validates the parsed value. This
 * module owns the normalized snapshot shape that the Host persists, so the
 * sidecar, Electron main, renderer and host-core agree on it.
 */

import type { SubagentDefinition } from "./subagent-definition.js";
import { stageRoutes } from "./mode-stage-routes.js";

/** Tool policy level. `contract` is the Plan hard deny; `agent` is Agent. */
export type ModePermission = "agent" | "contract";
export const MODE_PERMISSIONS: readonly ModePermission[] = ["agent", "contract"];

export type ModeSource = "builtin" | "user";

/** Snapshot schema version, persisted with every run. */
export const MODE_DEFINITION_VERSION = 1;

export const MODE_LIMITS = {
  fileBytes: 64 * 1024,
  snapshotBytes: 256 * 1024, // Matches the Host's independent incoming snapshot bound.
  stages: 16,
  gatesPerStage: 8,
  injectsPerEvent: 8,
  artifacts: 16,
  requiredHeadings: 32,
  retries: 10,
  defaultRetries: 2,
  runTimeoutMinutes: 60,
  defaultRunTimeoutMinutes: 10,
  commandOutputBytes: 8 * 1024,
  labelChars: 40,
  descriptionChars: 200,
  promptBytes: 16 * 1024,
  headingChars: 200,
  commandChars: 2_000,
  maxTurns: 10_000,
  defaultMaxTurns: 20,
  minTokens: 1_000,
  /** Ceiling for one `promptFile` / `subagents[]` reference. */
  bundlePathChars: 200,
  /** Private subagents one bundle may reference. */
  bundleSubagents: 16,
  /** Files a copy brings along, so one mode cannot drag an unbounded tree. */
  bundleFiles: 256,
  /** Total bytes a copy writes. */
  bundleBytes: 4 * 1024 * 1024,
  /** Skill switches one bundle may declare. */
  bundleDisabledSkills: 64,
  /** Entries listed per skills directory, so a huge folder cannot stall a page. */
  skillsDirEntries: 256,
} as const;

/** New-format entry point. A mode directory with this file never reads `mode.md`. */
export const MODE_BUNDLE_FILE = "mode.yaml";
/** Legacy single-document entry point. */
export const MODE_DOCUMENT_FILE = "mode.md";
/** Directory inside a mode that holds the mode's private skills. */
export const MODE_SKILLS_DIR = "skills";

/** Skill ids a bundle may switch off; the same shape the skill catalog uses. */
export const MODE_SKILL_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Relative reference inside a mode directory (`promptFile`, `subagents[]`).
 * A mode directory is a copyable configuration unit, so a reference never
 * leaves it: absolute paths, drive letters, `~`, backslashes, NUL and `..` are
 * rejected rather than normalized into something else.
 */
export type ModeBundlePathResult = { ok: true; path: string } | { ok: false; error: string };

export function normalizeModeBundlePath(value: unknown): ModeBundlePathResult {
  if (typeof value !== "string") return { ok: false, error: "expected a string" };
  const text = value.trim();
  if (!text) return { ok: false, error: "must not be empty" };
  if ([...text].length > MODE_LIMITS.bundlePathChars) {
    return { ok: false, error: `longer than ${MODE_LIMITS.bundlePathChars} characters` };
  }
  if (text.includes("\0")) return { ok: false, error: "must not contain NUL" };
  if (text.includes("\\")) return { ok: false, error: "use forward slashes" };
  if (text.startsWith("/") || text.startsWith("~") || /^[A-Za-z]:/.test(text)) {
    return { ok: false, error: "must be relative to the mode directory" };
  }
  if (text.endsWith("/")) return { ok: false, error: "must name a file" };
  const segments = text.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return { ok: false, error: "must stay inside the mode directory" };
  }
  // A hidden segment is what a copy or a write is most likely to leak through.
  if (segments.some((segment) => segment.startsWith("."))) {
    return { ok: false, error: "must not use hidden path segments" };
  }
  return { ok: true, path: segments.join("/") };
}

export type ModeArtifact = {
  id: string;
  /** Workspace-relative POSIX path; may contain `{{run.id}}`. */
  path: string;
  /** Snapshots use a versioned path and Host-owned immutable content. */
  storage?: "snapshot";
  /** Template content resolved at load time, copied on first stage enter. */
  template?: string;
  requiredHeadings: string[];
};

/** Authored manifest version; independent of the persisted snapshot schema. */
export const COMPOSED_MODE_STRICT_MANIFEST_VERSION = 2;
export const COMPOSED_MODE_EXPLICIT_MANIFEST_VERSION = 3;
export type ComposedModeManifestVersion = 1 | typeof COMPOSED_MODE_STRICT_MANIFEST_VERSION | typeof COMPOSED_MODE_EXPLICIT_MANIFEST_VERSION;
export const COMPOSED_MODE_MANIFEST_VERSION_ERROR = "version: expected 1, 2 or 3";

export function isComposedModeManifestVersion(value: unknown): value is ComposedModeManifestVersion {
  return value === 1 || value === COMPOSED_MODE_STRICT_MANIFEST_VERSION || value === COMPOSED_MODE_EXPLICIT_MANIFEST_VERSION;
}

export const COMPOSED_MODE_SNAPSHOT_VERSION = 2;
export const MODE_ICONS = ["terminal", "clipboard", "target", "search", "workflow"] as const;
export const MODE_OVERLAYS = ["goal", "todo", "background"] as const;
export const MODE_GUIDANCE = ["plan", "review", "completionAudit", "blockerAudit", "budgetInPrompt"] as const;
export const MODE_CHECKS = ["artifact:nonempty", "artifact:evidence"] as const;
export const MODE_INTERRUPT_POLICIES = ["pause", "stop"] as const;

export type ModeIcon = (typeof MODE_ICONS)[number];
export type ModeOverlay = (typeof MODE_OVERLAYS)[number];
export type ModeGuidance = (typeof MODE_GUIDANCE)[number];
export const MODE_GUIDANCE_CONDITIONS = [
  "firstTurn", "firstStageTurn", "hasHistory", "lastTurn", "lastStageTurn", "afterOnPass", "afterOnUnmet",
] as const;
export type ModeGuidanceCondition = (typeof MODE_GUIDANCE_CONDITIONS)[number];
/** String references retain their legacy unconditional behavior. */
export type ModeStageGuidance = ModeGuidance | { text: string; when?: ModeGuidanceCondition };
export const MODE_GUIDANCE_LIMIT = 32;
export type ModeCheck = (typeof MODE_CHECKS)[number];
export type ModeInput = "request" | "objective" | "history" | `artifact:${string}` | `approved:${string}`;
export type ModeStageObjective = "fromRequest" | `artifact:${string}` | `approved:${string}` | { text: string };
export type ModeDestination = "finish" | { stage: string; approval: "manual" | "none" };
export type ModeComposition = {
  entry: string;
  /** Absent on previously frozen compositions. */
  rulesVersion?: 2;
  objective: boolean;
  ui: { icon: ModeIcon; overlays: ModeOverlay[] };
};
export type ModeStageComposition = {
  inputs: ModeInput[];
  output: { artifact?: string; artifacts?: string[]; history: boolean; reply?: boolean };
  guidance: ModeStageGuidance[];
  roundReplyFallback: boolean;
  onPass: ModeDestination;
  onUnmet?: ModeDestination;
  unmetWait?: true;
  /** IDs parallel to exit; gate definitions remain unchanged on the wire. */
  gateIds?: (string | null)[];
  passById?: Record<string, ModeDestination>;
  unmetById?: Record<string, ModeDestination | "wait">;
  objective?: ModeStageObjective;
  budget?: ModeBudget;
  /** Absent on snapshots compiled from the original manifest grammar. */
  onInterrupt?: (typeof MODE_INTERRUPT_POLICIES)[number];
};

export type ModeInject =
  | { kind: "artifact"; artifact: string }
  | { kind: "text"; text: string };

export type ModeGateFailure = { retries: number; goto?: string };

export type ModeGate =
  | { kind: "require"; artifact: string; onFail: ModeGateFailure }
  | { kind: "run"; command: string; timeoutMinutes: number; onFail: ModeGateFailure }
  | { kind: "ask" }
  | { kind: "approve"; artifact: string }
  | { kind: "check"; name: ModeCheck; artifact: string };

export type ModeStage = {
  id: string;
  prompt: string;
  permission: ModePermission;
  execution?: "direct" | "ptc";
  loop: boolean;
  onEnter: ModeInject[];
  onCompaction: ModeInject[];
  exit: ModeGate[];
  /** Next stage; absent on the final stage. */
  next?: string;
  composition?: ModeStageComposition;
};

export type ModeBudget = { maxTurns: number | null; maxTokens: number | null };

/** Normalized, self-contained definition. This is the persisted snapshot. */
export type ModeDefinition = {
  version: typeof MODE_DEFINITION_VERSION | typeof COMPOSED_MODE_SNAPSHOT_VERSION;
  composition?: ModeComposition;
  id: string;
  label: string;
  description: string;
  permission: ModePermission;
  /** Markdown body: the shared system prompt. */
  prompt: string;
  source: ModeSource;
  legacyPtc?: true;
  artifacts: ModeArtifact[];
  budget: ModeBudget;
  /** Mode the session switches to after a run ends. */
  returnTo: string;
  /** Empty for a simple mode. */
  stages: ModeStage[];
  /**
   * Present for a new-format `mode.yaml` bundle: the mode's private delegates
   * and its own skill switches. Absent for a legacy `mode.md` mode, whose
   * delegates keep coming from the global catalog.
   */
  bundle?: ModeBundle;
};

/**
 * What a `mode.yaml` bundle brings with it. Private subagents are visible only
 * inside this mode and are never written back to the global catalog; globals
 * are merged in only when the document says so explicitly.
 */
export type ModeBundle = {
  subagents: SubagentDefinition[];
  includeGlobalSubagents: boolean;
  /** Ids switched off for this mode only; other modes and globals keep theirs. */
  disabledSkills: string[];
};

/** `bundle` of a definition, without requiring the caller to narrow it first. */
export function modeBundle(definition: Pick<ModeDefinition, "bundle">): ModeBundle | undefined {
  return definition.bundle;
}

/** Where a definition was read from; not part of the snapshot. */
export type ModeDefinitionEntry = { definition: ModeDefinition; filePath?: string };

export type ModeDiagnostic = { modeId: string; filePath?: string; errors: string[]; warnings: string[] };

export type ModeParseResult =
  | { ok: true; definition: ModeDefinition; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] };

export type ModeParseOptions = {
  source: ModeSource;
  /** Directory name; used when frontmatter omits `name`. */
  fallbackName?: string;
  /** Template files keyed by their mode-relative path (`templates/x.md`). */
  templates?: Readonly<Record<string, string>>;
};

export const MODE_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const MODE_VARIABLE_RE = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** Builtin mode ids. `agent` is also the fallback for a missing mode. */
export { BUILTIN_MODE_IDS } from "./types/common.js";
export const DEFAULT_MODE_ID = "agent";

export function isModeId(value: unknown): value is string {
  return typeof value === "string" && MODE_ID_RE.test(value);
}

export function isStagedMode(definition: Pick<ModeDefinition, "stages">): boolean {
  return definition.stages.length > 0;
}

/** A stage edge, including a self-transition, counts; a terminal result or repeat alone does not. */
export function hasModeStageTransition(definition: Pick<ModeDefinition, "stages">): boolean {
  const ids = new Set(definition.stages.map(({ id }) => id));
  return definition.stages.some(({ composition, next, exit }) => {
    if (!composition) return next !== undefined && ids.has(next);
    if (composition.output.reply !== undefined) {
      return stageRoutes({ composition, exit }).some(({ to }) => typeof to === "object" && ids.has(to.stage));
    }
    return [composition.onPass, composition.onUnmet].some((destination) =>
      typeof destination === "object" && ids.has(destination.stage));
  });
}

export function modeStage(definition: ModeDefinition, stageId: string | undefined): ModeStage | undefined {
  return stageId === undefined ? undefined : definition.stages.find((stage) => stage.id === stageId);
}

/** Effective tool policy level for a stage, or the mode itself. */
export function modePermissionFor(definition: ModeDefinition, stageId?: string): ModePermission {
  return modeStage(definition, stageId)?.permission ?? definition.permission;
}

export type ModeVariables = {
  runId?: string;
  runInput?: string;
  artifactPaths?: Readonly<Record<string, string>>;
};

/** Text-only substitution; unknown variables were rejected at parse time. */
export function substituteModeVariables(text: string, vars: ModeVariables): string {
  return text.replace(MODE_VARIABLE_RE, (match, name: string) => {
    if (name === "run.id") return vars.runId ?? match;
    if (name === "run.input") return vars.runInput ?? match;
    const artifact = /^artifacts\.([a-z][a-z0-9-]*)\.path$/.exec(name);
    if (artifact) return vars.artifactPaths?.[artifact[1]] ?? match;
    return match;
  });
}

/** Resolve every artifact path for one run. */
export function modeArtifactPaths(definition: ModeDefinition, runId: string): Record<string, string> {
  return Object.fromEntries(definition.artifacts.map((artifact) => [
    artifact.id,
    substituteModeVariables(artifact.path, { runId }),
  ]));
}

/** Return the headings a Markdown document is missing, in declaration order.
 * Headings match case-insensitively at any level, ignoring trailing `#`. */
export function missingModeHeadings(markdown: string, required: readonly string[]): string[] {
  const present = new Set<string>();
  let fenced = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) present.add(heading[1].trim().toLowerCase());
  }
  return required.filter((heading) => !present.has(heading.trim().toLowerCase()));
}
