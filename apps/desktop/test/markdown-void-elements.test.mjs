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
  assert.doesNotMatch(html, /<input/);
  assert.ok(html.includes("&lt;input.json&gt; &lt;output-directory&gt; [--html-only] [--browser &lt;path&gt;]"));
  assert.ok(html.includes("<summary"));
});

test("raw selector-like names stay literal instead of turning into HTML elements", () => {
  for (const tag of [
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
    "param", "source", "track", "wbr", "audio", "video", "script",
  ]) {
    for (const suffix of [".json", "#name"]) {
      const placeholder = `${tag}${suffix}`;
      const html = render(`<changes>\r\n<${placeholder}>readable\r\n</changes>\r\n\r\n**next**`);
      assert.ok(html.includes(`&lt;${placeholder}&gt;readable`), placeholder);
      assert.match(html, /<strong>next<\/strong>/);
    }
  }
  assert.match(render("<changes>\n<INPUT.JSON>"), /&lt;INPUT\.JSON&gt;/);
  assert.match(render("<changes>\n<input.json><br.json>readable"), /&lt;input\.json&gt;&lt;br\.json&gt;readable/);
});

test("nested foreign void elements yield ordered, sanitized siblings", () => {
  const source = '<changes>\n<svg><input>first<source>second<script>hidden</script><a href="javascript:bad" onclick="bad()">third</a></source></input></svg>\n</changes>';
  const html = render(source);
  assert.match(html, /<input[^>]*\/>first<source\/>second<a>third<\/a>/);
  assert.doesNotMatch(html, /script|hidden|onclick|javascript:/i);
});

test("an unclosed placeholder does not flatten the rest of a shared parse context", () => {
  const html = render([
    "<changes>",
    '<input.json> <path> <strong>kept</strong><script>hidden</script>',
    '<img.png src="https://example.invalid/pixel" onerror="bad()">still here',
    "",
    "- [x] [done][target]",
    "",
    "[target]: https://example.test/",
  ].join("\n"));
  assert.match(html, /&lt;input\.json&gt; &lt;path&gt; <strong>kept<\/strong>/);
  assert.match(html, /still here/);
  assert.match(html, /<input[^>]*checked/);
  assert.match(html, /<a href="https:\/\/example.test\/">done<\/a>/);
  assert.doesNotMatch(html, /hidden|script|<img|onerror|pixel/);
});

test("real media and attributes are not mistaken for placeholders", () => {
  const html = render('<video controls><source src="demo.mp4" type="video/mp4"></video><br><input class="json">after');
  assert.match(html, /<video controls=""><source src="demo.mp4" type="video\/mp4"\/><\/video><br\/><input[^>]*\/>after/);
  assert.match(render("`<input.json>`"), /<code>&lt;input\.json&gt;<\/code>/);
});

test("GFM task lists keep their checkboxes next to the sanitized input rule", () => {
  const html = render("- [x] shipped\n- [ ] pending");
  const inputs = html.match(/<input[^>]*\/>/g);
  assert.equal(inputs?.length, 2);
  for (const input of inputs) {
    assert.match(input, /type="checkbox"/);
    assert.match(input, /disabled/);
  }
  assert.match(inputs[0], /checked/);
  assert.doesNotMatch(inputs[1], /checked/);
  assert.ok(html.includes("shipped"));
  assert.ok(html.includes("pending"));
});
