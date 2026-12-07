import type { AfterToolCallContext, AfterToolCallResult } from "@earendil-works/pi-agent-core";
import type { ProjectInstruction, ProjectInstructions } from "./project-instructions.js";

/**
 * Project instructions resolved after the system prompt was composed.
 *
 * Providers cache a conversation by its exact request prefix, and most of them
 * replay every system-prompt change into the first message. Rewriting the
 * project-instruction section when a file tool reaches a nested rule file, or a
 * rule file that changed or appeared mid-session, therefore re-bills the whole
 * conversation (#2795). The system prompt keeps the chain the runtime started
 * with; entries the model has not seen are delivered once, with the agent's
 * next tool result (ADR project-instruction-updates).
 */
export class ProjectInstructionUpdates {
  /** Instruction source -> the content the model has already received. */
  private known = new Map<string, string>();
  private pending: Array<{ path: string; chain: ProjectInstructions }> = [];

  constructor(base?: ProjectInstructions) {
    this.reset(base);
  }

  /**
   * The model's context holds `base` and nothing delivered earlier, as after
   * compaction summarized the tool results that carried earlier updates.
   */
  reset(base?: ProjectInstructions): void {
    this.known = new Map((base?.entries ?? []).map((entry) => [entry.source, entry.content]));
  }

  /** Record the chain resolved for a file tool before the tool runs. */
  resolved(path: string, chain: ProjectInstructions | undefined): void {
    if (chain?.entries.length) this.pending.push({ path, chain });
  }

  /**
   * Append the update to one of the agent's own tool results. Only the agent
   * loop calls this: calls inside codemode and Composer file-line prefetches
   * also finish tool calls, but their results are not shown to the model as
   * they are, so their chains wait for the agent's next result.
   */
  deliver(context: AfterToolCallContext, result: AfterToolCallResult | undefined): AfterToolCallResult | undefined {
    const update = this.take();
    if (!update) return result;
    return { ...result, content: [...(result?.content ?? context.result.content), { type: "text", text: update }] };
  }

  /**
   * The update covering every chain resolved since the last delivery. Entries
   * are recorded as seen only here, so parallel calls into one directory
   * deliver them once.
   */
  take(): string | undefined {
    const pending = this.pending;
    this.pending = [];
    const paths: string[] = [];
    const fresh: ProjectInstruction[] = [];
    for (const { path, chain } of pending) {
      const entries = chain.entries.filter((entry) => this.known.get(entry.source) !== entry.content);
      for (const entry of entries) this.known.set(entry.source, entry.content);
      if (entries.length) paths.push(path);
      fresh.push(...entries);
    }
    return projectInstructionUpdatePrompt(paths, fresh);
  }

  /** Chains that no tool result carried are dropped with their prompt. */
  clearPending(): void {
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
    `PI-Desktop loaded these project instructions while accessing ${accessed}. They apply to files in each source's directory and below. An entry here replaces any earlier version from the same source file, and entries closer to the file take precedence.`,
    "",
    ...entries.flatMap((entry) => [`## ${entry.source}`, "", entry.content.trimEnd(), ""]),
    "</project-instructions>",
  ].join("\n");
}
