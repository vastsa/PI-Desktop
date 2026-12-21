import type {
  AfterToolCallContext,
  AfterToolCallResult,
  AgentMessage,
} from "@earendil-works/pi-agent-core";
import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import type { ProjectInstruction, ProjectInstructions } from "./project-instructions.js";

export const PROJECT_INSTRUCTION_DELIVERY: unique symbol = Symbol(
  "pi-desktop.project-instructions.delivery",
);

const STRUCTURED_KEY = "__piDesktopProjectInstructions";
export const PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS = 2_000;

type InstructionResolution =
  | { instructions: ProjectInstructions | undefined }
  | undefined;

type DeliveredMessage = AgentMessage & {
  [PROJECT_INSTRUCTION_DELIVERY]?: readonly ProjectInstruction[];
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Recover only runtime-owned delivery metadata, never matching text markers. */
export function projectInstructionsFromStructuredContent(
  structuredContent: unknown,
): ProjectInstruction[] | undefined {
  if (!isPlainRecord(structuredContent)) return undefined;
  const marker = structuredContent[STRUCTURED_KEY];
  if (!isPlainRecord(marker) || marker.version !== 1 || !Array.isArray(marker.entries)) {
    return undefined;
  }
  const entries: ProjectInstruction[] = [];
  for (const entry of marker.entries) {
    if (
      !isPlainRecord(entry) ||
      typeof entry.source !== "string" ||
      typeof entry.content !== "string"
    ) {
      return undefined;
    }
    entries.push({ source: entry.source, content: entry.content });
  }
  return entries;
}

/**
 * Project instructions resolved after the system prompt was composed.
 *
 * Providers cache a conversation by its exact request prefix, and most replay
 * every system-prompt change into the first message. Keep that prefix stable
 * and deliver new or changed entries once with the next tool result.
 */
export class ProjectInstructionUpdates {
  /** Instruction source -> the content the model has already received. */
  private known = new Map<string, string>();
  private pending: Array<{ path: string; chain: ProjectInstructions }> = [];
  private claims = new Map<string, Promise<InstructionResolution>>();

  constructor(base?: ProjectInstructions, messages?: readonly AgentMessage[]) {
    this.reset(base, messages);
  }

  /**
   * The model's context holds `base` and nothing delivered earlier, as after
   * compaction summarized the results that carried earlier updates.
   */
  reset(base?: ProjectInstructions, messages?: readonly AgentMessage[]): void {
    this.known = new Map((base?.entries ?? []).map((entry) => [entry.source, entry.content]));
    for (const message of messages ?? []) {
      for (const entry of (message as DeliveredMessage)[PROJECT_INSTRUCTION_DELIVERY] ?? []) {
        this.known.set(entry.source, entry.content);
      }
    }
  }

  /** Record the chain resolved for a file tool before the tool runs. */
  resolved(path: string, chain: ProjectInstructions | undefined): void {
    if (chain?.entries.length) this.pending.push({ path, chain });
  }

  async resolvePath(
    path: string,
    resolve: () => Promise<ProjectInstructions | undefined>,
    base?: ProjectInstructions,
    applyToDelegate?: (instructions: ProjectInstructions | undefined) => void,
  ): Promise<void> {
    const normalized = path.replaceAll("\\", "/");
    const slash = normalized.lastIndexOf("/");
    const directory = slash >= 0 ? normalized.slice(0, slash) || "/" : ".";
    let claim = this.claims.get(directory);
    if (!claim) {
      claim = resolve().then((instructions) => ({ instructions }), () => undefined);
      this.claims.set(directory, claim);
    }
    const resolved = await claim;
    if (this.claims.get(directory) !== claim) return;
    if (applyToDelegate) applyToDelegate(resolved ? resolved.instructions : base);
    else if (resolved) this.resolved(path, resolved.instructions);
  }

  /**
   * Append the update to one of the agent's own tool results. Calls inside
   * codemode and Composer prefetches use the underlying hook directly, so their
   * chains wait for the next result the model actually reads.
   */
  deliver(context: AfterToolCallContext, result: AfterToolCallResult | undefined): AfterToolCallResult | undefined {
    const update = this.takeUpdate();
    const existing = result?.structuredContent ?? context.result?.structuredContent;
    const existingRecord = isJsonObject(existing) ? existing : undefined;
    const mustSanitize = existingRecord !== undefined && Object.hasOwn(existingRecord, STRUCTURED_KEY);
    if (!update.text && !mustSanitize) return result;
    const preserved: JsonObject = existingRecord
      ? { ...existingRecord }
      : existing === undefined
        ? {}
        : { value: existing };
    delete preserved[STRUCTURED_KEY];
    const structuredContent: JsonObject = {
      ...preserved,
      [STRUCTURED_KEY]: { version: 1, entries: update.entries },
    };
    return {
      ...result,
      ...(update.text
        ? { content: [...(result?.content ?? context.result?.content ?? []), { type: "text", text: update.text }] }
        : {}),
      structuredContent,
    };
  }

  /**
   * The update covering every chain resolved since the last delivery. Entries
   * are recorded as seen only here, so parallel calls into one directory
   * deliver them once.
   */
  take(): string | undefined {
    return this.takeUpdate().text;
  }

  private takeUpdate(): { text?: string; entries: ProjectInstruction[] } {
    const pending = this.pending;
    this.pending = [];
    const paths: string[] = [];
    const fresh: ProjectInstruction[] = [];
    for (const { path, chain } of pending) {
      const entries = chain.entries.filter((entry) => this.known.get(entry.source) !== entry.content);
      for (const entry of entries) {
        this.known.set(entry.source, entry.content);
      }
      if (entries.length) paths.push(path);
      fresh.push(...entries);
    }
    return {
      text: projectInstructionUpdatePrompt(paths, fresh),
      entries: fresh,
    };
  }

  /** Chains that no tool result carried are dropped with their prompt. */
  beginPrompt(): void {
    this.claims.clear();
    this.pending = [];
  }
}

export function projectInstructionUpdatePrompt(
  paths: readonly string[],
  entries: readonly ProjectInstruction[],
): string | undefined {
  if (!entries.length) return undefined;
  const accessed = [...new Set(paths)].map((path) => `\`${path}\``).join(", ");
  return [
    "<project-instructions>",
    `PI-Desktop loaded these project instructions while accessing ${accessed}. Apply them according to the project instruction scope and precedence in the system prompt.`,
    "",
    ...entries.flatMap((entry) => [`## ${entry.source}`, "", entry.content.trimEnd(), ""]),
    "</project-instructions>",
  ].join("\n");
}
