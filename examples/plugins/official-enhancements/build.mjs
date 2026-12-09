/**
 * Build the plugin's one distributable surface.
 *
 * PI-Desktop installs plugins without compiling anything, so the artifact this
 * produces is committed-ready:
 *
 * - `views/index.html`: the configuration view, a React page with the panel's
 *   stylesheet inlined (a sandboxed page may not load one from disk or a CDN).
 *
 * The stylesheet is plain CSS on the host's design tokens, so this build copies
 * it into `dist/view.css` as the committed artifact of the panel's visual
 * system and inlines it into the page. Nothing here needs a CSS toolchain: the
 * previous Tailwind scan emitted utilities for class names inside JS strings,
 * which is exactly the kind of silent failure a design system should not have.
 *
 * Both placeholders are resolved in one `replace` over a regex, and a missing
 * slot is a build failure. The first pass used a chain of string replacements,
 * and the script placeholder stopped matching while the page still built and
 * reported its size: only opening the result showed the blank panel.
 *
 * There is no renderer bundle: the plugin's only renderer surface was the
 * changed-files card, which is host-native now, so the plugin renders nothing
 * inside the app window and declares no `renderer` entry.
 *
 * Run from this directory: `node build.mjs`.
 */

import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

const here = dirname(fileURLToPath(import.meta.url));
const views = join(here, "views");
const STYLE_TOKEN = "<!--VIEW_STYLE-->";
const SCRIPT_TOKEN = "<!--VIEW_SCRIPT-->";

async function buildView() {
  const result = await build({
    entryPoints: [join(here, "src/view/App.jsx")],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "chrome120",
    jsx: "transform",
    minify: true,
    legalComments: "none",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const js = result.outputFiles[0].text;
  const css = readFileSync(join(here, "src/view/styles.css"), "utf8");
  const template = readFileSync(join(here, "src/view/index.html"), "utf8");
  const slots = { [STYLE_TOKEN]: css, [SCRIPT_TOKEN]: js };
  const seen = new Set();
  // A function replacer keeps `$&`, `$$`, and other tokens in a bundle literal.
  const html = template.replace(/<!--VIEW_(STYLE|SCRIPT)-->/g, (_, slot) => {
    seen.add(`<!--VIEW_${slot}-->`);
    return slots[`<!--VIEW_${slot}-->`];
  });
  for (const token of Object.keys(slots)) {
    if (!seen.has(token)) throw new Error(`src/view/index.html has no ${token} slot`);
    if (!html.includes(slots[token].slice(0, 64))) throw new Error(`${token} was not inlined`);
  }
  mkdirSync(views, { recursive: true });
  writeFileSync(join(views, "index.html"), html, "utf8");
  return { bytes: html.length, file: "views/index.html" };
}

function emitStylesheet() {
  const css = readFileSync(join(here, "src/view/styles.css"), "utf8");
  const output = join(here, "dist/view.css");
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, css, "utf8");
  return { bytes: css.length, file: "dist/view.css" };
}

/**
 * The skill document the host can place in the system prompt.
 *
 * `contributes.skills` reads a markdown file with `name` and `description` front
 * matter; the description is the one line that reaches the system prompt, and
 * the body is what the model reads when it decides the skill applies. Both come
 * from `memory/prompts.js`, so the description the system prompt shows and the
 * guidance the `memory` tool carries cannot drift apart.
 */
function emitSkill() {
  const { MEMORY_SKILL_DESCRIPTION, MEMORY_SKILL_BODY } = require("./memory/prompts.js");
  const description = String(MEMORY_SKILL_DESCRIPTION ?? "").trim();
  if (!description) throw new Error("memory/prompts.js has no skill description");
  if (description.length > 240) {
    throw new Error(`memory skill description is ${description.length} characters; the host caps it at 240`);
  }
  if (description.includes("\n")) throw new Error("memory skill description must be one line");
  // The front matter is line-based; a colon-space would start a nested mapping.
  if (description.includes(": ")) throw new Error("memory skill description must not contain ': '");
  const text = [
    "---",
    "name: Memory",
    `description: ${description}`,
    "---",
    "",
    String(MEMORY_SKILL_BODY ?? "").trim(),
    "",
  ].join("\n");
  mkdirSync(join(here, "skills"), { recursive: true });
  writeFileSync(join(here, "skills/memory.md"), text, "utf8");
  return { bytes: text.length, file: "skills/memory.md" };
}

const view = await buildView();
const stylesheet = emitStylesheet();
const skill = emitSkill();
/**
 * The paragraph the agent sidecar appends to the system prompt.
 *
 * `agent/memory-policy.mjs` is the extension the host loads; it reads this file
 * next to itself rather than importing `memory/prompts.js`, because the sidecar
 * loads extensions as ES modules and the prompt module is CommonJS. The policy
 * is one fixed document, so a stale copy can only mean a stale build — which the
 * build refuses to produce: an empty policy is a failure, not a silent omission.
 */
function emitPolicy() {
  const { MEMORY_POLICY } = require("./memory/prompts.js");
  const policy = String(MEMORY_POLICY ?? "").trim();
  if (!policy) throw new Error("memory/prompts.js has no policy");
  if (policy.length > 8 * 1024) {
    throw new Error(`the memory policy is ${policy.length} characters; a system prompt paragraph must stay small`);
  }
  mkdirSync(join(here, "agent"), { recursive: true });
  writeFileSync(join(here, "agent/memory-policy.md"), `${policy}\n`, "utf8");
  return { bytes: policy.length + 1, file: "agent/memory-policy.md" };
}
const policy = emitPolicy();


console.log(`${stylesheet.file}  ${(stylesheet.bytes / 1024).toFixed(1)} KB`);
console.log(`${view.file}  ${(view.bytes / 1024).toFixed(1)} KB`);
console.log(`${skill.file}  ${(skill.bytes / 1024).toFixed(1)} KB`);
console.log(`${policy.file}  ${(policy.bytes / 1024).toFixed(1)} KB`);
