import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dependencyRoot = process.env.E2E_DEPENDENCY_ROOT || root;
const require = createRequire(join(dependencyRoot, "packages/agent-runtime/package.json"));
const { build } = require("esbuild");
const { electronBinary } = resolveElectronBinary(dependencyRoot);
const artifacts = mkdtempSync(join(tmpdir(), "pi-plugin-remote-"));
// Main finds the panel preload beside its own directory. Needs `electron-vite build`.
const main = join(artifacts, "main/main.cjs");
cpSync(join(root, "apps/desktop/out/preload"), join(artifacts, "preload"), { recursive: true });
await build({ entryPoints: [join(root, "scripts/e2e/plugin-remote.ts")],
  outfile: main, bundle: true, platform: "node", format: "cjs", external: ["electron"],
  define: { "import.meta.url": "__moduleUrl" }, banner: { js: 'const __moduleUrl = require("node:url").pathToFileURL(__filename).href;' } });
const env = { ...process.env, PLUGIN_REMOTE_ARTIFACT_DIR: artifacts };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electronBinary, [main], { env, stdio: ["ignore", "pipe", "pipe"] });
let output = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { output += data; });
const timeout = setTimeout(() => child.kill(), 90_000);
let code;
try {
  code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
} finally { clearTimeout(timeout); }
console.log(`Remote plugin artifacts retained at ${artifacts}`);
console.log(output.trim());
assert.equal(code, 0, "a paired device could not use a plugin view");
assert.match(output, /PLUGIN_REMOTE {"ok":true/);
