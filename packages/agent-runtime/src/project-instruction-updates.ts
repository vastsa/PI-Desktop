import type {
  AfterToolCallContext,
  AfterToolCallResult,
  AgentMessage,
} from "@earendil-works/pi-agent-core";
import type { ProjectInstruction, ProjectInstructions } from "./project-instructions.js";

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
  /** Blocks retained in restored model context; matched while taking updates. */
  private deliveredBlocks: string[] = [];

  constructor(base?: ProjectInstructions, messages?: readonly AgentMessage[]) {
    this.reset(base, messages);
  }

  /**
   * The model's context holds `base` and nothing delivered earlier, as after
   * compaction summarized the results that carried earlier updates.
   */
  reset(base?: ProjectInstructions, messages?: readonly AgentMessage[]): void {
    this.known = new Map((base?.entries ?? []).map((entry) => [entry.source, entry.content]));
    this.deliveredBlocks = (messages ?? []).flatMap(deliveredInstructionBlocks);
  }

  /** Record the chain resolved for a file tool before the tool runs. */
  resolved(path: string, chain: ProjectInstructions | undefined): void {
    if (chain?.entries.length) this.pending.push({ path, chain });
  }

  /**
   * Append the update to one of the agent's own tool results. Calls inside
   * codemode and Composer prefetches use the underlying hook directly, so their
   * chains wait for the next result the model actually reads.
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
      const entries = chain.entries.filter((entry) =>
        this.known.get(entry.source) !== entry.content &&
        !this.deliveredBlocks.some((block) => block.includes(renderedEntry(entry))));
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

function deliveredInstructionBlocks(message: AgentMessage): string[] {
  if (message.role !== "toolResult") return [];
  const content: unknown = message.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.flatMap((block) => {
          if (!block || typeof block !== "object") return [];
          const candidate = block as { type?: unknown; text?: unknown };
          return candidate.type === "text" && typeof candidate.text === "string"
            ? [candidate.text]
            : [];
        }).join("\n")
      : "";
  const blocks: string[] = [];
  const pattern = /<project-instructions>\n([\s\S]*?)\n<\/project-instructions>/g;
  for (const match of text.matchAll(pattern)) {
    if (match[1]) blocks.push(match[1]);
  }
  return blocks;
}

function renderedEntry(entry: ProjectInstruction): string {
  return `## ${entry.source}\n\n${entry.content.trimEnd()}\n`;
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
