import { describe, expect, it } from "vitest";
import { estimateSummaryTokens } from "./compaction-summary-budget.js";
import { checkpointFileLists, formatFileAppendix, joinSummariesWithinCap, previousSummaryBody } from "./compaction-summary-text.js";
import type { FileOperations } from "./pi-runtime-types.js";

function ops(read: string[] = [], edited: string[] = [], written: string[] = []): FileOperations {
  return { read: new Set(read), edited: new Set(edited), written: new Set(written) };
}

describe("previousSummaryBody (#3099)", () => {
  it.each(["<modified-files>\nKEEP_COMPATIBILITY_FLAG_ENABLED_3106\n</modified-files>",
    "<read-files>\nliteral\n</read-files>", "[file list truncated: 2 more paths omitted]"])(
    "preserves the model's terminal payload: %s", (payload) => {
      const body = `## Critical Context\nRequired XML:\n\n${payload}`;
      const appendix = "\n\n<read-files>\nsrc/a.ts\n</read-files>";
      expect(previousSummaryBody(body, { readFiles: [], modifiedFiles: [] })).toBe(body);
      expect(previousSummaryBody(body + appendix, { fileAppendixOffset: body.length })).toBe(body);
      expect(previousSummaryBody(body, { fileAppendixOffset: -1 })).toBe(body);
      expect(joinSummariesWithinCap(body, "next", 500)?.text).toBe(`${body}\n\nnext`);
    },
  );

  it("drops the host-written appendix and Expert reminder, keeping the model body", () => {
    const summary = [
      "## Goal\nShip the fix.",
      "<read-files>\nsrc/a.ts\n</read-files>",
      "<modified-files>\nsrc/b.ts\n</modified-files>",
      "[file list truncated: 12 more paths omitted]",
      "[Expert \"Reviewer\" (1.2.0) active revision requirement from check \"tests\"]\nReason: missing tests\nAdd a regression test.",
    ].join("\n\n");
    expect(previousSummaryBody(summary, {
      fileAppendixOffset: summary.indexOf("\n\n<read-files>"), expertReminderOffset: summary.indexOf("\n\n[Expert"),
    })).toBe("## Goal\nShip the fix.");
  });

  it("keeps reminder text and tags the model quoted inside the body", () => {
    const quoted = "[Expert \"Reviewer\" (1.2.0) active revision requirement from check \"tests\"]";
    const body = [
      "## Goal\nShip the fix.",
      `## Key Decisions\n- Addressed ${quoted} by adding tests.`,
      "## Critical Context\n<read-files>\nquoted/in/body.ts\n</read-files> was discussed.",
      "## Next Steps\n1. Release.",
    ].join("\n\n");
    const host = "\n\n<modified-files>\nsrc/b.ts\n</modified-files>\n\n" + `${quoted}\nAdd a regression test.`;
    expect(previousSummaryBody(body + host, { fileAppendixOffset: body.length, expertReminderOffset: body.length + host.indexOf("\n\n[Expert") })).toBe(body);
    expect(previousSummaryBody(body)).toBe(body);
  });

  it("leaves a summary without host text unchanged and treats an empty body as absent", () => {
    expect(previousSummaryBody("## Goal\nKeep <read-files> literal in prose.")).toBe("## Goal\nKeep <read-files> literal in prose.");
    const literal = "<read-files>\nsrc/a.ts\n</read-files>";
    expect(previousSummaryBody(literal)).toBe(literal);
    expect(previousSummaryBody("  ")).toBeUndefined();
    expect(previousSummaryBody(undefined)).toBeUndefined();
  });

  it("keeps standalone Expert quotes without a recorded host boundary", () => {
    const body = '## Critical Context\nQuote this marker:\n\n[Expert "Reviewer" (1.2.0) active revision requirement from check "tests"]\nKEEP_COMPATIBILITY_FLAG_ENABLED_3106';
    expect(previousSummaryBody(body)).toBe(body);
    expect(previousSummaryBody(body, { expertReminderOffset: 1 })).toBe(body);
  });

  it("keeps a final model-written section that quotes the reminder header inline", () => {
    const quoted = "[Expert \"Reviewer\" (1.2.0) active revision requirement from check \"tests\"]";
    const body = [
      "## Goal\nShip the fix.",
      `## Critical Context\nThe report must include the literal marker ${quoted} and KEEP_COMPATIBILITY_FLAG_ENABLED_3106.`,
    ].join("\n\n");
    expect(previousSummaryBody(body)).toBe(body);
    const appendix = "\n\n<read-files>\nsrc/a.ts\n</read-files>";
    expect(previousSummaryBody(body + appendix, { fileAppendixOffset: body.length })).toBe(body);
    const reminder = `\n\n${quoted}\nReason: missing tests\nAdd a regression test.`;
    expect(previousSummaryBody(body + appendix + reminder, { fileAppendixOffset: body.length, expertReminderOffset: (body + appendix).length })).toBe(body);
    expect(previousSummaryBody(body + reminder, { expertReminderOffset: body.length })).toBe(body);
  });
});

describe("formatFileAppendix", () => {
  it("keeps the exact unbounded appendix when it fits", () => {
    const lists = checkpointFileLists(ops(["src/a.ts", "src/b.ts"], ["src/b.ts"], ["src/c.ts"]));
    expect(lists).toEqual({ readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts", "src/c.ts"] });
    expect(formatFileAppendix(lists, undefined, 1_000)).toBe(
      "\n\n<read-files>\nsrc/a.ts\n</read-files>\n\n<modified-files>\nsrc/b.ts\nsrc/c.ts\n</modified-files>",
    );
    expect(formatFileAppendix({ readFiles: [], modifiedFiles: [] }, undefined, 1_000)).toBe("");
  });

  it("admits whole paths by priority: this range's edits, older edits, then reads", () => {
    const older = Array.from({ length: 300 }, (_, i) => `packages/old/module-${String(i).padStart(3, "0")}.ts`);
    const reads = Array.from({ length: 300 }, (_, i) => `docs/read-${i}.md`);
    const lists = checkpointFileLists(ops(reads, [...older, "src/zz-current.ts"]));
    const appendix = formatFileAppendix(lists, ops([], ["src/zz-current.ts"]), 200);

    expect(estimateSummaryTokens(appendix)).toBeLessThanOrEqual(200);
    expect(appendix).toContain("src/zz-current.ts");
    expect(appendix).toContain("packages/old/module-000.ts");
    expect(appendix).not.toContain("docs/read-");
    expect(appendix).toMatch(/\[file list truncated: \d+ more paths omitted\]$/);
    const listed = appendix.split("\n").filter((line) => line.endsWith(".ts"));
    for (const path of listed) expect([...older, "src/zz-current.ts"]).toContain(path);
  });

  it("stays flat across generations: carried paths never grow the appendix past its cap", () => {
    let carried: string[] = [];
    const sizes: number[] = [];
    for (let generation = 0; generation < 6; generation += 1) {
      const fresh = Array.from({ length: 80 }, (_, i) => `src/gen-${generation}/file-${i}.ts`);
      const lists = checkpointFileLists(ops([], [...carried, ...fresh]));
      sizes.push(estimateSummaryTokens(formatFileAppendix(lists, ops([], fresh), 1_024)));
      carried = lists.modifiedFiles;
      expect(lists.modifiedFiles).toHaveLength(80 * (generation + 1));
    }
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1_024);
  });
});

describe("joinSummariesWithinCap (plugin strategies)", () => {
  const paragraph = (i: number) => `note ${i} ${"x".repeat(340)}`;
  const previous = Array.from({ length: 10 }, (_, i) => paragraph(i)).join("\n\n");

  it("appends the new summary when both fit", () => {
    expect(joinSummariesWithinCap("old", "new", 100)).toEqual({ text: "old\n\nnew", trimmed: false });
    expect(joinSummariesWithinCap(undefined, "new", 100)).toEqual({ text: "new", trimmed: false });
  });

  it("drops the oldest previous paragraphs first instead of failing", () => {
    const result = joinSummariesWithinCap(`${previous}\n\n<read-files>\na.ts\n</read-files>`, "latest", 520);
    expect(result?.trimmed).toBe(true);
    expect(estimateSummaryTokens(result!.text)).toBeLessThanOrEqual(520);
    expect(result!.text.endsWith("latest")).toBe(true);
    expect(result!.text).toContain("note 9 ");
    expect(result!.text).not.toContain("note 0 ");
    expect(result!.text).toContain("<read-files>");
  });

  it("stays bounded across generations and fails only when the new summary alone is too large", () => {
    let summary: string | undefined;
    for (let generation = 0; generation < 8; generation += 1) {
      summary = joinSummariesWithinCap(summary, Array.from({ length: 4 }, (_, i) => paragraph(generation * 10 + i)).join("\n\n"), 600)!.text;
      expect(estimateSummaryTokens(summary)).toBeLessThanOrEqual(600);
    }
    expect(joinSummariesWithinCap(summary, "y".repeat(3_000), 600)).toBeUndefined();
  });
});
