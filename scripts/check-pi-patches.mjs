#!/usr/bin/env node
/**
 * Require every Pi patch to be mapped in pnpm-workspace.yaml, installed by
 * pnpm, recorded in pnpm-lock.yaml, and to still carry the audited contracts.
 *
 * Usage:
 *   node scripts/check-pi-patches.mjs
 *   node scripts/check-pi-patches.mjs --root <dir>
 *   pnpm check:pi-patches
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installedPatchHashes } from "./pi-patch-hash.mjs";

function parseArgs(argv) {
  let out = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      out = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return out;
}

const root = parseArgs(process.argv.slice(2));
const targetVersion = "1.11.0";
const entries = [
  {
    name: "@earendil-works/pi-agent-core",
    patch: `patches/@earendil-works__pi-agent-core@${targetVersion}.patch`,
    packagePath: "packages/agent-runtime/node_modules/@earendil-works/pi-agent-core",
    markers: ["hosted_search_update", "localRequestErrorDetails"],
  },
  {
    name: "@earendil-works/pi-ai",
    patch: `patches/@earendil-works__pi-ai@${targetVersion}.patch`,
    packagePath: "packages/agent-runtime/node_modules/@earendil-works/pi-ai",
    markers: ["hostedSearch", "withLocalRequestErrors", "AnthropicOAuthTokenError", "Retry-After", "skip_thought_signature_validator", "relaxRequiredRefLoops"],
  },
  {
    name: "@earendil-works/pi-coding-agent",
    patch: `patches/@earendil-works__pi-coding-agent@${targetVersion}.patch`,
    packagePath: "packages/agent-runtime/node_modules/@earendil-works/pi-coding-agent",
    markers: ["hostedSearchReplayProjection", "estimateProjectedContextTokens", "SUMMARIZATION_HANDOFF_RULES"],
  },
];
const workspace = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
const lockfile = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");

for (const entry of entries) {
  if (!existsSync(join(root, entry.patch))) throw new Error(`Missing patch: ${entry.patch}`);
  const patchText = readFileSync(join(root, entry.patch), "utf8");
  if (/diff --git a\/[^\n]*package-lock\.json/.test(patchText)) {
    throw new Error(`${entry.patch} must not change unrelated upstream package-lock.json files`);
  }
  for (const marker of entry.markers) {
    if (!patchText.includes(marker)) throw new Error(`${entry.patch} is missing audited behavior marker ${marker}`);
  }
  const workspaceMapping = `'${entry.name}@${targetVersion}': ${entry.patch}`;
  if (!workspace.includes(workspaceMapping)) throw new Error(`pnpm-workspace.yaml does not map ${entry.name} to ${entry.patch}`);
  const packagePath = join(root, entry.packagePath);
  if (!existsSync(packagePath)) {
    throw new Error(`Install dependencies before this check; missing ${entry.packagePath}`);
  }
  const patchHashes = installedPatchHashes(root, entry.name, targetVersion);
  if (patchHashes.length === 0) {
    throw new Error(`${entry.name}@${targetVersion} is not installed as a patched instance`);
  }
  const unlocked = patchHashes.filter(
    (patchHash) => !lockfile.includes(`${entry.name}@${targetVersion}(patch_hash=${patchHash}`),
  );
  if (unlocked.length > 0) {
    throw new Error(
      `${entry.name}@${targetVersion} installed patch hash is absent from pnpm-lock.yaml: ${unlocked.join(", ")}`,
    );
  }
}

// pi-ai (since 1.11.0) ships the DeepSeek Flash mid-conversation system capability
// itself; flash-transcript.test.ts asserts it against the installed catalog.
const piAiPatch = readFileSync(join(root, entries[1].patch), "utf8");
for (const declarationPath of [
  "dist/api/google-shared.d.ts",
  "dist/index.d.ts",
  "dist/types.d.ts",
  "dist/providers/compat-schema.d.ts",
  "dist/utils/estimate.d.ts",
  "dist/utils/hosted-search.d.ts",
  "dist/utils/local-request-error.d.ts",
  "dist/utils/local-request-stream.d.ts",
]) {
  if (!piAiPatch.includes(`diff --git a/${declarationPath} `)) {
    throw new Error(`Pi AI patch is missing the audited declaration file ${declarationPath}`);
  }
}

const codingAgentPatch = readFileSync(join(root, entries[2].patch), "utf8");
if (!codingAgentPatch.includes("+export declare function estimateProjectedContextTokens(")) {
  throw new Error("Pi coding-agent runtime estimator declaration is missing from its patch");
}

process.stdout.write(`All three Pi ${targetVersion} patches are mapped, locked, installed, and contain the audited contracts.\n`);
