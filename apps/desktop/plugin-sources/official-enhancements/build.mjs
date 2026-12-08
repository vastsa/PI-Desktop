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
 * Both placeholders are resolved in one `replace` over a regex rather than a
 * chain of string replacements. The first pass used a chain, and the script
 * placeholder stopped matching while the page still built and reported its
 * size: the only test that caught it was opening the result. A regex pass makes
 * a missing placeholder a build failure.
 *
 * There is no renderer bundle: the plugin's only renderer surface was the
 * changed-files card, which is host-native now, so the plugin renders nothing
 * inside the app window and declares no `renderer` entry.
 *
 * Run from this directory: `node build.mjs`.
 */

import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const views = join(here, "../../resources/plugins/pi.official-enhancements/views");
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
    if (!seen.has(token)) throw new Error(`views/index.html has no ${token} slot`);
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

const view = await buildView();
const stylesheet = emitStylesheet();
console.log(`${stylesheet.file}  ${(stylesheet.bytes / 1024).toFixed(1)} KB`);
console.log(`${view.file}  ${(view.bytes / 1024).toFixed(1)} KB`);
