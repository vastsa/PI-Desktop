import assert from "node:assert/strict";
import test from "node:test";
import { reviewAdvisories } from "./check-dependency-advisories.mjs";

const advisory = (module_name, ...versions) => ({
  module_name,
  github_advisory_id: "GHSA-known",
  severity: "high",
  findings: versions.map((version) => ({
    version, dev: true, paths: ["apps__desktop>electron-builder>app-builder-lib>tar"],
  })),
});
const report = (...advisories) => ({ advisories: Object.fromEntries(advisories.entries()) });
const exceptions = [{ package: "tar", version: "7.5.24", id: "GHSA-known" }];

test("an advisory without an exception stays open", () => {
  const ws = advisory("ws", "8.21.1");
  assert.deepEqual(reviewAdvisories(report(ws, advisory("tar", "7.5.24")), exceptions), { open: [ws], stale: [] });
});

test("an exception covers only its reviewed version", () => {
  const both = advisory("tar", "7.5.24", "8.0.0");
  assert.deepEqual(reviewAdvisories(report(advisory("tar", "7.5.24"), both), exceptions).open, [both]);
});

test("new advisories, escalations and runtime dependencies are never exempted", () => {
  const tar = advisory("tar", "7.5.24");
  const unreviewed = [
    { ...tar, github_advisory_id: "GHSA-new" },
    { ...tar, findings: [{ ...tar.findings[0], paths: [...tar.findings[0].paths, "apps__desktop>tar"] }] },
    { ...tar, severity: "critical" },
    { ...tar, findings: [...tar.findings, { version: "7.5.24", dev: false }] },
    { ...tar, findings: [] },
    advisory("tar", "7.5.25"),
  ];
  assert.deepEqual(reviewAdvisories(report(tar, ...unreviewed), exceptions).open, unreviewed);
});

test("an exception that no advisory needs is reported", () => {
  assert.deepEqual(reviewAdvisories(report(), exceptions), { open: [], stale: exceptions });
});
