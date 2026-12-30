import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isolatedWindowArgs, repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { histories } from "./e2e/slot-history-data.mjs";

const { values } = parseArgs({ options: { base: { type: "string" }, out: { type: "string" } } });
const root = repositoryRoot();
const { electronBinary, appDir } = resolveElectronBinary(root);
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const revision = (ref) => git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
const base = values.base ? revision(values.base) : null;
const head = revision("HEAD");
const dirty = Boolean(git("status", "--porcelain"));
const out = resolve(values.out ?? join(root, ".cache", "plugin-slot-history"));
const temp = await mkdtemp(join(tmpdir(), "pi-slot-history-"));

async function baselineSource() {
  const source = join(temp, "baseline");
  await mkdir(join(source, "scripts/e2e"), { recursive: true });
  const archive = execFileSync("git", [
    "archive", base, "apps/desktop/src", "apps/desktop/shared", "packages/plugin-sdk/src", "packages/shared/src", "packages/i18n/src",
  ], { cwd: root, maxBuffer: 128 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", source], { input: archive });
  for (const file of ["transcript-long-history.tsx", "slot-history-data.mjs", "slot-history.mjs"]) {
    await cp(join(root, "scripts/e2e", file), join(source, "scripts/e2e", file));
  }
  return source;
}

async function bundle(side, source, styles) {
  const modules = join(appDir, "node_modules");
  await build({
    entryPoints: [join(source, "scripts/e2e/slot-history.mjs")], outfile: join(temp, `${side}.js`),
    bundle: true, platform: "browser", format: "iife", jsx: "automatic", loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": '{"DEV":false,"MODE":"production"}',
      SLOT_CANDIDATE: String(side === "candidate") },
    alias: {
      "@pi-desktop/i18n": join(source, "packages/i18n/src"),
      "@pi-desktop/shared": join(source, "packages/shared/src"),
      "@pi-desktop/plugin-sdk": join(source, "packages/plugin-sdk/src/index.ts"),
      react: join(modules, "react"), "react-dom": join(modules, "react-dom"),
    },
    nodePaths: [
      modules, join(root, "packages/plugin-sdk/node_modules"),
      join(root, "packages/shared/node_modules"), join(root, "node_modules"),
    ],
    plugins: [{ name: "worklet-url", setup(builder) {
      builder.onResolve({ filter: /\?url$/ }, ({ path, resolveDir }) => ({
        path: join(resolveDir, path.slice(0, -4)), namespace: "asset",
      }));
      builder.onLoad({ filter: /.*/, namespace: "asset" }, async ({ path }) => ({ contents: await readFile(path), loader: "file" }));
    } }],
  });
  await writeFile(join(temp, `${side}.html`), `<!doctype html><html lang="en" data-theme="dark"><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' blob: 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self' data:">
    ${styles}<style>nav[aria-label="Synthetic session navigation"]{display:flex;justify-content:space-between;padding:14px 28px;border-bottom:1px solid #8884;font-size:14px}
    nav [data-session]{color:#b4b9c2}nav [aria-current]{color:#81bef9;font-weight:600}
    .thread-wrap{min-width:0}</style>
    <body><script src="${side}.js"></script></body></html>`);
}

try {
  const renderer = join(appDir, "out/renderer");
  const html = await readFile(join(renderer, "index.html"), "utf8");
  const styles = html.match(/<link rel="stylesheet"[^>]+>/g)?.join("");
  assert(styles, "Run pnpm build:js first");
  await cp(join(renderer, "assets"), join(temp, "assets"), { recursive: true });
  await cp(join(root, "examples/plugins/code-review"), join(temp, "code-review"), { recursive: true });
  if (base) await bundle("baseline", await baselineSource(), styles);
  await bundle("candidate", root, styles);
  await writeFile(join(temp, "info.json"), JSON.stringify({ head, dirty, base, histories }));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  execFileSync(electronBinary, [...isolatedWindowArgs(join(temp, "profile")),
    join(root, "scripts/e2e/slot-history-electron.cjs"), temp], { env, stdio: "inherit", timeout: 180_000, killSignal: "SIGKILL" });
  await mkdir(out, { recursive: true });
  for (const file of ["results.json", "comparison.png", "example.png"]) await cp(join(temp, file), join(out, file));
  console.log(`Slot history evidence: ${out}`);
} finally {
  await rm(temp, { recursive: true, force: true });
}
