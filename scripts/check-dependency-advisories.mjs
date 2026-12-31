#!/usr/bin/env node
/**
 * Fail when a locked npm package has a high or critical advisory that nobody
 * has accounted for. `cargo audit` covers Cargo.lock.
 *
 * Usage: pnpm check:advisories
 *
 * Revisit each exception when the advisory, dependency or its use changes.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Build tooling only. tar 8 no longer returns the stream node-gyp pipes into,
// and neither node-gyp nor app-builder-lib accepts that major yet. Do not
// suppress new findings or uses outside the audited Electron packaging path.
const EXCEPTIONS = [
  "GHSA-25mm-r35j-6hgm", "GHSA-mhqm-9wj8-w7r4", "GHSA-jmj2-9c5q-vw73",
  "GHSA-hqgx-p3r3-2cfg", "GHSA-gvrf-jx37-rjv5", "GHSA-6wwr-g865-f46r",
  "GHSA-4pf9-5fpx-xmr6", "GHSA-3wwj-8j6r-q339", "GHSA-98v3-7xjr-fg83",
  "GHSA-wpwg-r92p-fjjh", "GHSA-rgjp-p5j7-w36x", "GHSA-qv2w-fc3h-pm27",
  "GHSA-mpg7-vg3p-wc3m", "GHSA-ffhw-4r4q-5cwv", "GHSA-7c32-79xj-j3jp",
  "GHSA-72fp-85cc-g945", "GHSA-xm6h-2993-3ch9", "GHSA-9hmx-4f52-v64x",
  "GHSA-5qxq-cgm8-6j7r", "GHSA-343g-5v7x-x325", "GHSA-9239-v992-p74f",
].map((id) => ({ id, package: "tar", version: "7.5.24" }));

/** Advisories without an exception, and exceptions no advisory needs any more. */
export function reviewAdvisories(report, exceptions = EXCEPTIONS) {
  const needed = new Set();
  const open = Object.values(report.advisories).filter(({ module_name, github_advisory_id, severity, findings }) => {
    const exception = exceptions.find(
      (entry) =>
        entry.id === github_advisory_id && entry.package === module_name && severity === "high" &&
        findings.length > 0 && findings.every(({ version, dev, paths }) =>
          version === entry.version && dev === true && paths?.length > 0 &&
          paths.every((path) => path.startsWith("apps__desktop>electron-builder>")),
        ),
    );
    if (exception) needed.add(exception);
    return !exception;
  });
  return { open, stale: exceptions.filter((entry) => !needed.has(entry)) };
}

function readReport() {
  // Mirrors such as npmmirror do not implement the audit endpoint.
  const { stdout, stderr, error } = spawnSync(
    "pnpm",
    ["audit", "--json", "--audit-level", "high", "--registry=https://registry.npmjs.org/"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: process.platform === "win32" },
  );
  // pnpm exits 1 for any finding, so only a missing report means it failed.
  try {
    const report = JSON.parse(stdout);
    if (report.advisories) return report;
  } catch {
    // Reported below with pnpm's own message.
  }
  throw new Error(`pnpm audit returned no report: ${error?.message ?? (stderr || stdout)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { open, stale } = reviewAdvisories(readReport());
  for (const { severity, module_name, findings, title, patched_versions, url } of open) {
    const versions = [...new Set(findings.map(({ version }) => version))].join(", ");
    console.error(`${severity}: ${module_name}@${versions}: ${title}\n  patched in ${patched_versions}, ${url}`);
  }
  for (const entry of stale) {
    console.error(`Stale exception: ${entry.id} for ${entry.package}@${entry.version}. Review and remove it.`);
  }
  if (open.length || stale.length) process.exit(1);
  console.log(`No unexplained high or critical npm advisories (${EXCEPTIONS.length} reviewed build exceptions).`);
}
