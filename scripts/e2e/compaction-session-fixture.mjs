/**
 * Deterministic mock data for the issue #3099 replay (E2E-CONTEXT-compaction-convergence).
 *
 * Modeled on the reported session: a long, tool-heavy task where fixer and
 * test delegates return 100 KB+ logs, every generation touches a new batch of
 * files, the user states constraints in Chinese, and the model — left to the
 * old preserve-everything prompt — copies the whole previous summary forward
 * and adds a few thousand tokens per generation. Nothing here is user data.
 */

export const USER_CONSTRAINTS = [
  "不要修改公共 API（packages/shared 的导出保持不变）",
  "所有改动都必须带回归测试",
  "日志里不得出现 token 或密钥",
];

/** A user prompt for one generation, mixing Chinese constraints and English work items. */
export function userPrompt(generation) {
  const constraint = USER_CONSTRAINTS[generation % USER_CONSTRAINTS.length];
  return `第 ${generation} 轮：继续修复压缩相关的测试失败。约束：${constraint}。Work item ${generation}: run the fixer, then the full test suite.`;
}

/** Paths a generation edits and reads: a fresh batch each time, so carried lists grow. */
export function generationFiles(generation) {
  const pad = (n) => String(n).padStart(2, "0");
  return {
    edited: Array.from({ length: 24 }, (_, i) => `packages/agent-runtime/src/gen-${generation}/module-${pad(i)}.ts`),
    read: Array.from({ length: 16 }, (_, i) => `docs/spec/gen-${generation}/notes-${pad(i)}.md`),
  };
}

/** A ~120 KB delegate test log with passing and failing cases and a stack trace. */
export function testLog(generation, round) {
  const lines = [];
  for (let i = 0; i < 900; i += 1) {
    const status = (i * 7 + generation + round) % 23 === 0 ? "FAIL" : "PASS";
    lines.push(`${status} packages/agent-runtime/src/gen-${generation}/module-${String(i % 24).padStart(2, "0")}.test.ts > case ${i} (${(i % 97) + 3}ms)`);
    if (status === "FAIL") {
      lines.push(`  AssertionError: expected compaction summary of ${1_000 + i} tokens to be at most 8192`);
      lines.push(`    at Object.<anonymous> (packages/agent-runtime/src/gen-${generation}/module-${String(i % 24).padStart(2, "0")}.test.ts:${40 + (i % 200)}:17)`);
    }
  }
  lines.push(`Test Files  ${24 - (round % 3)} passed | ${round % 3} failed (24)`);
  return lines.join("\n");
}

/**
 * What a model following the old preserve-everything prompt writes: the whole
 * previous summary — including any wrapper it was shown — plus a new block of
 * progress. Given a correction note, it writes a compact handoff instead.
 */
export function accretingSummary(prompt, generation, growthTokens = 2_600) {
  const previous = /<previous-summary>\n([\s\S]*?)\n<\/previous-summary>/.exec(prompt)?.[1] ?? "";
  const constraints = USER_CONSTRAINTS.map((text) => `- ${text}`).join("\n");
  if (prompt.includes("previous attempt at this summary was rejected")) {
    return [
      `## Goal\nFix the compaction test failures (generation ${generation}).`,
      `## Constraints & Preferences\n${constraints}`,
      `## Progress\n### Done\n- [x] Generations 1-${generation - 1} fixed and tested.\n### In Progress\n- [ ] Generation ${generation} failures.\n### Blocked\n(none)`,
      "## Key Decisions\n- **Bounded summaries**: keep the handoff short.",
      `## Next Steps\n1. Re-run the suite for generation ${generation}.`,
      "## Critical Context\n(none)",
    ].join("\n\n");
  }
  const line = `- [x] Generation ${generation}: fixed a failing compaction case and re-ran the delegate suite.\n`;
  const progress = line.repeat(Math.ceil((growthTokens * 3.5) / line.length));
  const fresh = [
    `## Goal\nFix the compaction test failures (generation ${generation}).`,
    `## Constraints & Preferences\n${constraints}`,
    `## Progress (generation ${generation})\n### Done\n${progress}### In Progress\n- [ ] Continue\n### Blocked\n(none)`,
    `## Next Steps\n1. Continue with generation ${generation + 1}.`,
  ].join("\n\n");
  return previous ? `${previous}\n\n${fresh}` : fresh;
}
