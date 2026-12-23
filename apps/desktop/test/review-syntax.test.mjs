import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { slotSsr } from "./helpers/slot-ssr.mjs";

const tokens = (html) => [...html.matchAll(/<span style="([^"]+)">([^<]*)<\/span>/g)].map(([, style, text]) => [style, text]);

async function setup(t) {
  const ssr = await slotSsr(t);
  const shiki = await ssr.load("/src/lib/shiki.ts");
  const lang = "typescript";
  if (!shiki.tokenizeIncremental(null, "", lang, "one-light")) {
    await new Promise((resolve) => {
      const unsubscribe = shiki.subscribeHighlighter(() => { unsubscribe(); resolve(); });
      shiki.ensureLang(lang);
    });
  }
  assert.ok(shiki.tokenizeIncremental(null, "", lang, "one-light"), "Load the real Shiki grammar");
  const { ReviewDiffHunk } = await ssr.load("/src/components/ReviewDiffHunk.tsx");
  const { HighlightedCode } = await ssr.load("/src/components/Markdown.tsx");
  const { numberedReviewHunks } = await ssr.load("/src/lib/review-history.ts");
  return {
    renderHunk(lines, syntaxPath) {
      const [hunk] = numberedReviewHunks([{ header: "@@ -1,4 +1,4 @@", lines }]);
      return ssr.render(createElement(ReviewDiffHunk, { hunk, numbered: true, syntaxPath }));
    },
    codeRows(code) {
      const html = ssr.render(createElement(HighlightedCode, { code, lang }));
      return html.split("\n").map(tokens);
    },
  };
}

test("Review highlights each side like a normal code block without cross-side grammar state", { timeout: 30_000 }, async (t) => {
  const { renderHunk, codeRows } = await setup(t);
  const lines = [
    { type: "del", text: "/* Old comment" },
    { type: "add", text: 'const value: string = "new";' },
    { type: "context", text: "let count = 1;" },
    { type: "del", text: "*/" },
    { type: "add", text: "count += 1;" },
    { type: "context", text: "export { count };" },
    { type: "context", text: "\\ No newline at end of file" },
  ];
  for (const theme of ["light", "dark"]) {
    document.documentElement.dataset.theme = theme;
    const before = codeRows("/* Old comment\nlet count = 1;\n*/\nexport { count };");
    const after = codeRows('const value: string = "new";\nlet count = 1;\ncount += 1;\nexport { count };');
    assert.notDeepEqual(before[1], after[1], "Context is a comment only on the old side");
    const html = renderHunk(lines, "src/status.ts");
    assert.deepEqual(tokens(html), [before[0], after[0], after[1], before[2], after[2], after[3]].flat(), theme);
    assert.match(html, /\\ No newline at end of file/);
    assert.match(html, /diff-line del/);
    assert.match(html, /diff-line add/);
    assert.doesNotMatch(html, /diff-line-sign/);
  }
});

test("Review uses complete escaped plain text when syntax is disabled, unsupported or over budget", { timeout: 30_000 }, async (t) => {
  const { renderHunk } = await setup(t);
  const text = 'const value = "<example>";';
  for (const path of [undefined, "file.unknown"]) {
    const html = renderHunk([{ type: "add", text }], path);
    assert.deepEqual(tokens(html), []);
    assert.match(html, /&lt;example&gt;/);
    assert.doesNotMatch(html, /<example>/);
  }
  const longLine = "x".repeat(2001);
  const html = renderHunk([{ type: "add", text: longLine }], "file.ts");
  assert.deepEqual(tokens(html), []);
  assert.ok(html.includes(longLine), "The highlight limit must not truncate visible source");
});
