import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createSummaryRequestBudget } from "./compaction-summary-budget.js";
import { generateChunkedSummary, planCompactionSummary } from "./compaction-summary-plan.js";
import { compact } from "./pi-runtime-compaction-summary.js";
import { prepareCompaction } from "./pi-runtime-compaction-plan.js";
import type { Api, AssistantMessage, Model, Models } from "@earendil-works/pi-ai";
import { CompactionError, type CompactionPreparation, type CompactResult, type Result } from "./pi-runtime-types.js";

function preparation(messagesToSummarize: unknown[], previousSummary?: string): CompactionPreparation {
  return {
    messagesToSummarize: messagesToSummarize as AgentMessage[],
    turnPrefixMessages: [],
    retainedTail: [],
    isSplitTurn: false,
    tokensBefore: 240_000,
    ...(previousSummary ? { previousSummary } : {}),
    fileOps: { read: new Set(["src/a.ts"]), edited: new Set(["src/b.ts"]), written: new Set() },
    recentFileOps: { read: new Set(), edited: new Set(["src/b.ts"]), written: new Set() },
    settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
  };
}

function toolResultOf(text: string, index: number) {
  return {
    role: "toolResult" as const,
    toolCallId: `tool-${index}`,
    toolName: "Read",
    content: [{ type: "text" as const, text }],
    isError: false,
    timestamp: index + 2,
  };
}

function plan(input: CompactionPreparation, window: { hardLimit: number; requestHeadroom: number }, maxTokens = 8_192) {
  return planCompactionSummary(input, window, maxTokens, createSummaryRequestBudget({ ...window, modelMaxTokens: maxTokens }));
}

describe("planCompactionSummary (ADR 0282, ADR 0302, #3099)", () => {
  it("sizes the prompt as serialized, not the raw tool output", () => {
    // 128k window: the raw estimate of one 600k-character tool result is
    // 150k tokens; pi caps the result at 2 000 characters when it serializes
    // the prompt, so the request fits unreduced.
    const input = preparation([
      { role: "user", content: "read the log", timestamp: 1 },
      toolResultOf("x".repeat(600_000), 0),
    ]);
    expect(plan(input, { hardLimit: 111_616, requestHeadroom: 16_384 })).toEqual({ kind: "single", input });
  });

  it("reduces an oversized prompt once and leaves the original intact", () => {
    const input = preparation(
      Array.from({ length: 15 }, (_, index) => toolResultOf("y".repeat(5_000), index)),
    );
    const result = plan(input, { hardLimit: 6_000, requestHeadroom: 2_000 });
    expect(result.kind).toBe("single");
    if (result.kind !== "single") return;
    expect(result.input).not.toBe(input);
    expect(result.input.messagesToSummarize).toHaveLength(15);
    for (const message of result.input.messagesToSummarize as Array<{ content: Array<{ text: string }> }>) {
      expect(message.content[0]!.text.length).toBeLessThan(600);
    }
    expect((input.messagesToSummarize[0] as { content: Array<{ text: string }> }).content[0]!.text).toHaveLength(5_000);
  });

  it("chunks a range no single prompt can carry, and gives up past the chunk limit", () => {
    const userText = preparation(
      Array.from({ length: 15 }, (_, index) => ({ role: "user", content: "u".repeat(5_000), timestamp: index + 1 })),
    );
    expect(plan(userText, { hardLimit: 6_000, requestHeadroom: 2_000 }).kind).toBe("chunked");
    const tooMany = preparation(
      Array.from({ length: 400 }, (_, index) => ({ role: "user", content: "z".repeat(5_000), timestamp: index + 1 })),
    );
    expect(plan(tooMany, { hardLimit: 6_000, requestHeadroom: 2_000 })).toEqual({ kind: "over_budget" });
  });

  it("counts unowned XML against the prompt instead of silently discarding it", () => {
    const appendix = `<read-files>\n${Array.from({ length: 4_000 }, (_, i) => `src/file-${i}.ts`).join("\n")}\n</read-files>`;
    const input = preparation([{ role: "user", content: "continue", timestamp: 1 }], `## Goal\nShip it.\n\n${appendix}`);
    expect(plan(input, { hardLimit: 10_000, requestHeadroom: 4_000 }).kind).toBe("over_budget");
  });

  it("reserves the bounded summary, not the legacy output allowance, for its output", () => {
    // 1M window: the legacy reservation held 40 000 tokens for the summary;
    // a summary request now asks for at most 8 192 + 4 096, so a ~970k-token
    // prompt that used to be chunked fits one request.
    const window = { hardLimit: 950_000, requestHeadroom: 50_000 };
    const input = preparation([{ role: "user", content: "w".repeat(3_395_000), timestamp: 1 }]);
    expect(plan(input, window, 128_000).kind).toBe("single");
    expect(planCompactionSummary(input, window, 128_000, {
      ...createSummaryRequestBudget({ ...window, modelMaxTokens: 128_000 }),
      limits: { summaryCap: 40_000, fileCap: 1_024, legacyOutput: 40_000 },
    }).kind).toBe("chunked");
  });
});

describe("generateChunkedSummary", () => {
  const usage = (output: number): Usage => ({
    input: 1, output, cacheRead: 0, cacheWrite: 0, totalTokens: output + 1,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });

  it("threads the running summary and hands the file operations to the last chunk only", async () => {
    const seen: CompactionPreparation[] = [];
    const input = preparation([], "earlier summary");
    const chunks = [[{ role: "user", content: "a", timestamp: 1 }], [{ role: "user", content: "b", timestamp: 2 }]] as AgentMessage[][];
    const result = await generateChunkedSummary(input, chunks, async (chunk): Promise<Result<CompactResult>> => {
      seen.push(chunk);
      return { ok: true, value: { summary: `summary-${seen.length}`, tokensBefore: 1, usage: usage(seen.length), retainedTail: [], details: { n: seen.length } } };
    });
    expect(seen.map((chunk) => chunk.previousSummary)).toEqual(["earlier summary", "summary-1"]);
    expect([...seen[0]!.fileOps.edited]).toEqual([]);
    expect(seen[0]!.recentFileOps).toBeUndefined();
    expect([...seen[1]!.fileOps.edited]).toEqual(["src/b.ts"]);
    expect(seen[1]!.recentFileOps).toBe(input.recentFileOps);
    expect(result).toMatchObject({ ok: true, value: { summary: "summary-2", details: { n: 2 }, usage: { output: 3 } } });
  });

  it("never returns a partial chain when a chunk fails", async () => {
    let calls = 0;
    const chunks = [[], [], []] as AgentMessage[][];
    const result = await generateChunkedSummary(preparation([]), chunks, async (): Promise<Result<CompactResult>> => {
      calls += 1;
      if (calls === 2) return { ok: false, error: new CompactionError("summary_rejected", "rejected") };
      return { ok: true, value: { summary: "partial", tokensBefore: 1, retainedTail: [] } };
    });
    expect(calls).toBe(2);
    expect(result).toMatchObject({ ok: false, error: { code: "summary_rejected" } });
  });
});

describe("chunked summaries share one correction (#3099)", () => {
  const model = { id: "m", api: "openai-completions", provider: "p", reasoning: false, maxTokens: 8_192, contextWindow: 100_000 } as unknown as Model<Api>;
  const reply = (text: string, stopReason: AssistantMessage["stopReason"] = "stop") => ({
    role: "assistant", content: [{ type: "text", text }], stopReason, api: "openai-completions", provider: "p", model: "m",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: 1,
  }) as AssistantMessage;

  it("spends the correction on the first chunk, then fails the chain without a third attempt", async () => {
    const replies = [reply("cut", "length"), reply("## Goal\nchunk one"), reply("cut again", "length")];
    const prompts: string[] = [];
    const models = {
      completeSimple: async (_model: unknown, context: { messages: Array<{ content: Array<{ text: string }> }> }) => {
        prompts.push(context.messages[0]!.content[0]!.text);
        return replies.shift()!;
      },
    } as unknown as Models;
    const budget = createSummaryRequestBudget({ hardLimit: 83_616, requestHeadroom: 16_384, modelMaxTokens: 8_192 });
    const chunks = [[{ role: "user", content: "a", timestamp: 1 }], [{ role: "user", content: "b", timestamp: 2 }]] as AgentMessage[][];
    const result = await generateChunkedSummary(preparation([]), chunks, (chunk) =>
      compact(chunk, models, model, budget, undefined, undefined, undefined, undefined, undefined));

    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain("cut off at the output limit");
    expect(prompts[2]).toContain("<previous-summary>\n## Goal\nchunk one");
    expect(result).toMatchObject({ ok: false, error: { code: "summary_rejected" } });
    expect(budget.correction.spent).toBe(true);
  });
});

describe("previous summary in the outgoing summary request (#3099)", () => {
  const model = { id: "m", api: "openai-completions", provider: "p", reasoning: false, maxTokens: 8_192, contextWindow: 100_000 } as unknown as Model<Api>;
  const quoted = "[Expert \"Reviewer\" (1.2.0) active revision requirement from check \"tests\"]";
  const body = [
    "## Goal\nShip the fix.",
    `## Critical Context\nThe report must include the literal marker ${quoted} and KEEP_COMPATIBILITY_FLAG_ENABLED_3106.`,
  ].join("\n\n");
  const appendix = "\n\n<read-files>\nsrc/a.ts\n</read-files>";
  const appendedReminder = `\n\n${quoted}\nReason: missing tests\n## Required\nHOST_REMINDER_ONLY`;

  async function outgoingPrompt(bodyText: string, withReminder = false, withAppendix = false): Promise<string> {
    const previousSummary = bodyText + (withAppendix ? appendix : "");
    const prompts: string[] = [];
    const models = {
      completeSimple: async (_model: unknown, context: { messages: Array<{ content: Array<{ text: string }> }> }) => {
        prompts.push(context.messages[0]!.content[0]!.text);
        return {
          role: "assistant", content: [{ type: "text", text: "## Goal\nnext" }], stopReason: "stop",
          api: "openai-completions", provider: "p", model: "m", timestamp: 1,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        } as AssistantMessage;
      },
    } as unknown as Models;
    const budget = createSummaryRequestBudget({ hardLimit: 83_616, requestHeadroom: 16_384, modelMaxTokens: 8_192 });
    const prepared = prepareCompaction([
      { type: "compaction", id: "c", parentId: null, seq: 1, timestamp: 1, tokensBefore: 50_000,
        retainedTail: [], summary: previousSummary + (withReminder ? appendedReminder : ""),
        details: {
          readFiles: withAppendix ? ["src/a.ts"] : [], modifiedFiles: [],
          ...(withAppendix ? { fileAppendixOffset: bodyText.length } : {}),
          ...(withReminder ? { expertReminderOffset: previousSummary.length } : {}),
        } },
      { type: "message", id: "m", parentId: "c", seq: 2, timestamp: 2,
        message: { role: "user", content: "continue", timestamp: 2 } },
    ], preparation([]).settings);
    if (!prepared.ok || !prepared.value) throw new Error("Expected checkpoint preparation");
    const input = preparation(prepared.value.retainedTail, prepared.value.previousSummary);
    const result = await compact(input, models, model, budget, undefined, undefined, undefined, undefined, undefined);
    expect(result.ok).toBe(true);
    expect(prompts).toHaveLength(1);
    return prompts[0]!;
  }

  it("preserves a standalone quoted header in the actual request", async () => {
    const standalone = `## Critical Context\nQuote this marker:\n\n${quoted}\nKEEP_COMPATIBILITY_FLAG_ENABLED_3106`;
    expect(await outgoingPrompt(standalone, true, true)).toContain(`<previous-summary>\n${standalone}\n</previous-summary>`);
    expect(await outgoingPrompt(standalone)).toContain(`<previous-summary>\n${standalone}\n</previous-summary>`);
  });
  it.each([[false, false], [true, false], [false, true], [true, true]])(
    "keeps terminal XML with reminder=%s and appendix=%s", async (reminder, files) => {
      const xml = "## Critical Context\nRequired payload:\n\n<modified-files>\nKEEP_COMPATIBILITY_FLAG_ENABLED_3106\n</modified-files>";
      const prompt = await outgoingPrompt(xml, reminder, files);
      expect(prompt).toContain(`<previous-summary>\n${xml}\n</previous-summary>`);
    },
  );


  it("keeps a quoted marker and the text after it when no reminder was appended", async () => {
    expect(await outgoingPrompt(body)).toContain(`<previous-summary>\n${body}\n</previous-summary>`);
  });

  it("drops only the appended Host reminder and appendix, keeping the quoted marker section", async () => {
    const prompt = await outgoingPrompt(body, true, true);
    expect(prompt).toContain(`<previous-summary>\n${body}\n</previous-summary>`);
    expect(prompt).not.toContain("HOST_REMINDER_ONLY");
  });
});
