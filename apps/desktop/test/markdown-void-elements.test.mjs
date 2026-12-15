import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { rehypePlugins } from "../src/lib/markdown-rehype.ts";

// Issue #2936: a subagent reply wrapped CLI examples in pseudo-XML blocks
// (`<summary>` / `<changes>`), and `<input.json>` parsed as a raw HTML
// `<input>` with the rest of the line as children. React rejects children on
// void elements with error #137, crashing the subagent transcript panel.
function render(source) {
  return renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      { remarkPlugins: [remarkGfm], rehypePlugins },
      source,
    ),
  );
}

test("void raw HTML elements with trailing text render without React #137", () => {
  const source = [
    "<summary>done</summary>",
    "<changes>",
    "`node scripts/pi-ui-demo.mjs <input.json> <output-directory> [--html-only] [--browser <path>]`",
    "</changes>",
  ].join("\n");
  const html = render(source);
  assert.match(html, /<input[^>]*type="checkbox"/);
  assert.match(html, /<input[^>]*\/>/);
  assert.ok(html.includes("[--html-only]"));
  assert.ok(html.includes("<summary"));
});

test("nested malformed void tags hoist their children recursively", () => {
  const source = "<changes>\n<input.json><br.json>readable\n</changes>";
  const html = render(source);
  assert.match(html, /<br[^>]*\/>/);
  assert.ok(html.includes("readable"));
});

test("GFM task lists keep their checkboxes next to the sanitized input rule", () => {
  const html = render("- [x] shipped\n- [ ] pending");
  assert.match(html, /<input[^>]*checked[^>]*\/>/);
  assert.ok(html.includes("shipped"));
  assert.ok(html.includes("pending"));
});
