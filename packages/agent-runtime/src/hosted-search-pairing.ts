import type { AssistantMessage, HostedSearchContent, Message } from "@earendil-works/pi-ai";

type AssistantBlock = AssistantMessage["content"][number];
type PairedPhase = "server_tool_use" | "web_search_tool_result";
type PairedSearchBlock = Extract<HostedSearchContent, { phase: PairedPhase }>;

/**
 * Anthropic rejects a request whose history holds a `server_tool_use` block
 * without the matching `web_search_tool_result`, or the reverse. A stream can
 * end after the model opened a hosted search but before the server sent its
 * result, and that half is kept with the turn. Without this guard every later
 * request fails with a non-retriable 400, in the live turn and after a
 * restore, so the session can never continue.
 *
 * Only the unpaired half is dropped: the model never received a result, so
 * the remaining context still matches what it saw. Paired searches and other
 * providers' single-block phases are left untouched.
 */
export function omitUnpairedHostedSearch(messages: Message[]): Message[] {
  return messages.map((message) => {
    if (message.role !== "assistant") return message;
    const uses = new Set<string>();
    const results = new Set<string>();
    for (const block of message.content) {
      if (!isPairedSearch(block)) continue;
      (block.phase === "server_tool_use" ? uses : results).add(block.blockId);
    }
    const unpaired = (block: AssistantBlock): boolean =>
      isPairedSearch(block)
      && !(block.phase === "server_tool_use" ? results : uses).has(block.blockId);
    const dropped = message.content.filter(unpaired);
    if (dropped.length === 0) return message;
    reportUnpairedHostedSearch(dropped);
    return { ...message, content: message.content.filter((block) => !unpaired(block)) };
  });
}

function isPairedSearch(block: AssistantBlock): block is PairedSearchBlock {
  return block.type === "hostedSearch"
    && (block.phase === "server_tool_use" || block.phase === "web_search_tool_result");
}

/** Count and phases only: no query, result content, or credentials. */
function reportUnpairedHostedSearch(dropped: readonly AssistantBlock[]): void {
  const phases = [...new Set(dropped.map((block) => (block as PairedSearchBlock).phase))];
  console.warn(
    `[hosted-search] dropping ${dropped.length} unpaired hosted-search block(s) ` +
      `from the provider request (phases: ${phases.join(", ")})`,
  );
}
