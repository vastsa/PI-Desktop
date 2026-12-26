/*
  Offline fixtures for the selection gate. The property under test is narrow and
  deliberate: a pull request becomes a card only when the decision records a
  code location that intersects a hunk the PR actually changed, plus at least
  one claim resting on its own location. Type, file names and changed-line
  counts can only exclude — never promote.
*/

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MAX_CARDS,
  SCORE_WEIGHTS,
  TYPICAL_CARDS,
  auditStatus,
  diffPaths,
  hardFilter,
  parseLineRange,
  parseSelectArgs,
  renderTriageMd,
  resolveEvidence,
  scoreCandidate,
  selectCards,
  verifyClaims,
  verifyRead,
} from "../scripts/harvest-select.mjs";

const COMPOSER = "apps/desktop/src/features/composer/Composer.tsx";
const SETTINGS = "apps/desktop/src/features/settings/settings.ts";
const SESSIONS_RUST = "crates/host-core/src/sessions.rs";

function record(overrides = {}) {
  return {
    number: 2816,
    title: "feat(composer): show runtime metrics",
    type: "feat",
    areas: ["feature:composer"],
    verified: true,
    labels: ["feature"],
    body: "",
    diff: {
      source: "git",
      additions: 12,
      deletions: 2,
      files: [
        { path: COMPOSER, additions: 8, deletions: 2 },
        { path: SETTINGS, additions: 4, deletions: 0 },
      ],
      hunks: [
        { path: COMPOSER, start: 40, end: 51 },
        { path: SETTINGS, start: 7, end: 10 },
      ],
    },
    ...overrides,
  };
}

function decision(extra = {}) {
  return {
    theme: "composer-metrics",
    read: { file: COMPOSER, lines: "40-45", note: "status row renders TTFT" },
    claims: [{ name: "action", evidence: { file: COMPOSER, lines: "40-45" } }],
    dims: { reach: 5, novelty: 4, value: 4, presentation: 5 },
    ...extra,
  };
}

/* ------------------------------------------------------------ hard filter */

describe("hard filter", () => {
  it("excludes non-features and keeps a real feature", () => {
    assert.equal(hardFilter(record()), null, "a feature with a real renderer diff survives");
    assert.equal(hardFilter(record()), null);
    assert.equal(hardFilter(record({ type: "fix" })).reason, "bug fix");
    assert.equal(hardFilter(record({ type: "refactor" })).reason, "refactor only");
    assert.equal(hardFilter(record({ type: "chore" })).code, "chore");
    assert.equal(hardFilter(record({ type: "deps" })).reason, "dependency bump");
    assert.equal(hardFilter(record({ verified: false })).code, "unverified");
    assert.equal(
      hardFilter(record({ diff: { source: "none", additions: 0, deletions: 0, files: [], hunks: [] } })).code,
      "no-diff",
    );
  });

  it("excludes tooling-only and doc-only diffs", () => {
    const docs = record({
      diff: {
        source: "git",
        additions: 3,
        deletions: 0,
        files: [{ path: "docs/spec/00-baseline.md", additions: 3, deletions: 0 }],
        hunks: [{ path: "docs/spec/00-baseline.md", start: 1, end: 3 }],
      },
    });
    assert.equal(hardFilter(docs).reason, "docs/tests/tooling only");
  });

  it("does not exclude a perf change that reaches the renderer", () => {
    assert.equal(hardFilter(record({ type: "perf" })), null);
    const hostOnly = record({
      type: "perf",
      diff: {
        source: "git",
        additions: 2,
        deletions: 2,
        files: [{ path: "crates/host-core/src/sessions.rs", additions: 2, deletions: 2 }],
        hunks: [{ path: "crates/host-core/src/sessions.rs", start: 3, end: 4 }],
      },
    });
    assert.equal(hardFilter(hostOnly).code, "perf");
  });
});

/* --------------------------------------------------------- evidence pointer */

describe("line ranges", () => {
  it("parses the shapes a decision may use", () => {
    assert.deepEqual(parseLineRange("40"), { start: 40, end: 40 });
    assert.deepEqual(parseLineRange("40-78"), { start: 40, end: 78 });
    assert.deepEqual(parseLineRange("40..78"), { start: 40, end: 78 });
    assert.deepEqual(parseLineRange("L40-L78"), { start: 40, end: 78 });
    assert.deepEqual(parseLineRange([78, 40]), { start: 40, end: 78 });
    assert.equal(parseLineRange("the top of the file"), null);
  });
});

describe("resolving a read against the diff", () => {
  it("accepts a location that intersects a changed hunk", () => {
    const resolved = resolveEvidence(record(), { file: COMPOSER, lines: "45" });
    assert.equal(resolved.ok, true);
    assert.deepEqual(resolved.hunk, { path: COMPOSER, start: 40, end: 51 });
  });

  it("rejects a file that is not in the diff", () => {
    const resolved = resolveEvidence(record(), { file: "apps/desktop/src/features/chat/Chat.tsx", lines: "1-2" });
    assert.equal(resolved.ok, false);
    assert.match(resolved.reason, /not in the diff/);
  });

  it("rejects a file name without a location", () => {
    // Knowing the path changed is not the same as reading it.
    const resolved = resolveEvidence(record(), { file: COMPOSER });
    assert.equal(resolved.ok, false);
    assert.match(resolved.reason, /no line range/);
  });

  it("rejects lines the pull request did not touch", () => {
    const resolved = resolveEvidence(record(), { file: COMPOSER, lines: "200-210" });
    assert.equal(resolved.ok, false);
    assert.match(resolved.reason, /not part of any changed hunk/);
  });

  it("rejects everything when the harvest recorded no hunks", () => {
    const noHunks = record({
      diff: { source: "git", additions: 5, deletions: 1, files: [{ path: COMPOSER }], hunks: [] },
    });
    const resolved = resolveEvidence(noHunks, { file: COMPOSER, lines: "40-45" });
    assert.equal(resolved.ok, false);
    assert.match(resolved.reason, /no hunk data/);
  });
});

describe("claims", () => {
  it("needs a cited location per claim — a claim name alone proves nothing", () => {
    const { supported, unsupported } = verifyClaims({
      record: record(),
      claims: ["action", { name: "persistence" }],
    });
    assert.equal(supported.length, 0);
    assert.equal(unsupported.length, 2);
    assert.match(unsupported[0].reason, /no cited location/);
    assert.match(unsupported[1].reason, /no cited location/);

    const cited = verifyClaims({
      record: record(),
      claims: [{ name: "action", evidence: { file: COMPOSER, lines: "40-45" } }],
    });
    assert.equal(cited.supported.length, 1);
    assert.equal(cited.supported[0].claim, "action");
    assert.equal(cited.supported[0].lines, "40-45");
  });

  it("accepts defaults and persistence only when their own lines changed", () => {
    const withBoth = verifyClaims({
      record: record(),
      claims: [
        { name: "default", evidence: { file: SETTINGS, lines: "8-9" } },
        { name: "persistence", evidence: { file: SESSIONS_RUST, lines: "1-5" } },
      ],
    });
    assert.equal(withBoth.supported.length, 1);
    assert.equal(withBoth.supported[0].claim, "default");
    assert.equal(withBoth.unsupported.length, 1);
    assert.match(withBoth.unsupported[0].reason, /not in the diff/);
  });
});

/* ------------------------------------------------------------- selection */

describe("selection", () => {
  it("selects nothing without decisions, even for an obvious feature", () => {
    const selection = selectCards({ prs: [record()] });
    assert.deepEqual(selection.selected, []);
    assert.equal(selection.rows[0].verdict, "OUT");
    assert.equal(selection.rows[0].code, "no-read");
    assert.equal(selection.rows[0].score, null, "an ineligible row is never scored");
    assert.equal(selection.rows[0].dims, null);
  });

  it("selects a candidate with a recorded read and a backed claim", () => {
    const selection = selectCards({ prs: [record()], decisions: { 2816: decision() } });
    assert.deepEqual(selection.selected, [2816]);
    const row = selection.rows[0];
    assert.equal(row.verdict, "IN");
    assert.equal(row.score, 4.5);
    assert.deepEqual(row.dims, { reach: 5, novelty: 4, value: 4, presentation: 5 });
    assert.deepEqual(row.read, { file: COMPOSER, lines: "40-45", hunk: "40-51", note: "status row renders TTFT" });
    assert.equal(row.claims.length, 1);
  });

  it("scores with the documented weights", () => {
    assert.deepEqual(Object.values(SCORE_WEIGHTS), [0.3, 0.25, 0.25, 0.2]);
    assert.equal(scoreCandidate({ reach: 5, novelty: 5, value: 5, presentation: 5 }).score, 5);
    assert.equal(scoreCandidate({ reach: 1, novelty: 1, value: 1, presentation: 1 }).score, 1);
    assert.equal(scoreCandidate({ reach: 5, novelty: 4, value: 4, presentation: 5 }).score, 4.5);
    assert.equal(scoreCandidate({ reach: 3, novelty: 3, value: 3, presentation: 3 }).score, 3);
  });

  it("fails closed when the read points outside the diff", () => {
    const selection = selectCards({
      prs: [record()],
      decisions: { 2816: decision({ read: { file: "apps/desktop/src/App.tsx", lines: "1-5" } }) },
    });
    assert.deepEqual(selection.selected, []);
    assert.equal(selection.rows[0].code, "read-unproven");
    assert.equal(selection.rows[0].score, null);
  });

  it("fails closed when every claim lacks evidence", () => {
    const selection = selectCards({
      prs: [record()],
      decisions: {
        2816: decision({ claims: [{ name: "default", evidence: { file: SETTINGS, lines: "900-910" } }] }),
      },
    });
    assert.deepEqual(selection.selected, []);
    assert.equal(selection.rows[0].code, "claim-unproven");
    assert.equal(selection.unverifiedClaims.length, 1);
    assert.match(selection.unverifiedClaims[0].reason, /not part of any changed hunk/);
  });

  it("keeps a candidate whose other claims are still backed", () => {
    const selection = selectCards({
      prs: [record()],
      decisions: {
        2816: decision({
          claims: [
            { name: "action", evidence: { file: COMPOSER, lines: "40-45" } },
            { name: "persistence", evidence: { file: SESSIONS_RUST, lines: "1-5" } },
          ],
        }),
      },
    });
    assert.deepEqual(selection.selected, [2816]);
    assert.equal(selection.rows[0].claims.length, 1);
    assert.equal(selection.unverifiedClaims.length, 1, "the dropped claim is recorded, not described");
  });

  it("honours an override only with a written reason, and still needs evidence", () => {
    const fix = record({ number: 2817, type: "fix" });
    const withoutReason = selectCards({ prs: [fix], decisions: { 2817: decision({ verdict: "in" }) } });
    assert.deepEqual(withoutReason.selected, []);
    assert.match(withoutReason.rows[0].reason, /cannot be overridden without a written reason/);

    const withReason = selectCards({
      prs: [fix],
      decisions: { 2817: decision({ verdict: "in", override: "flips the default for new sessions" }) },
    });
    assert.deepEqual(withReason.selected, [2817]);
    assert.equal(withReason.rows[0].overridden, true);
    assert.match(withReason.rows[0].reason, /override: bug fix/);
  });

  it("cannot override unverified membership or missing evidence", () => {
    const unverified = record({ number: 2818, verified: false });
    const selection = selectCards({
      prs: [unverified],
      decisions: { 2818: decision({ verdict: "in", override: "looks fine to me" }) },
    });
    assert.deepEqual(selection.selected, []);
    assert.equal(selection.rows[0].code, "unverified");
    assert.match(selection.rows[0].reason, /not overridable/);
  });

  it("keeps the audit to exactly one row per harvested pull request", () => {
    const prs = Array.from({ length: 12 }, (_, index) =>
      record({ number: 2900 + index, title: `feat: change ${index}` }),
    );
    const decisions = Object.fromEntries(prs.map((pr) => [pr.number, decision()]));
    const selection = selectCards({ prs, decisions });
    assert.equal(selection.rows.length, prs.length);
    assert.equal(new Set(selection.rows.map((row) => row.number)).size, prs.length);
    assert.equal(selection.counts.total, prs.length);
    assert.equal(selection.counts.in + selection.counts.out, prs.length);
  });

  it("caps at eight and names what it dropped", () => {
    const prs = Array.from({ length: 10 }, (_, index) =>
      record({ number: 3000 + index, title: `feat: change ${index}` }),
    );
    const decisions = Object.fromEntries(prs.map((pr) => [pr.number, decision()]));
    const selection = selectCards({ prs, decisions });
    assert.equal(selection.selected.length, MAX_CARDS);
    assert.equal(selection.overflow.length, 2);
    const dropped = selection.rows.filter((row) => selection.overflow.includes(row.number));
    assert.ok(dropped.every((row) => row.code === "cap" && /over the 8-card cap/.test(row.reason)));
    assert.ok(selection.notes.some((note) => /2 eligible candidate\(s\) dropped/.test(note)));
  });

  it("has no minimum", () => {
    const prs = [record({ number: 1 }), record({ number: 2 }), record({ number: 3 })];
    const decisions = Object.fromEntries(prs.map((pr) => [pr.number, decision()]));
    const selection = selectCards({ prs, decisions });
    assert.equal(selection.selected.length, 3);
    assert.ok(selection.notes.some((note) => /below the typical 4–6/.test(note)));
    assert.equal(TYPICAL_CARDS[0], 4);
  });

  it("does not select anything for an empty window", () => {
    const selection = selectCards({ prs: [] });
    assert.deepEqual(selection.selected, []);
    assert.equal(selection.rows.length, 0);
    assert.ok(selection.notes.some((note) => /No card selected/.test(note)));
  });

  it("orders by score, then by the surface it can show", () => {
    const low = record({ number: 10, title: "feat: small thing" });
    const high = record({ number: 11, title: "feat: big thing" });
    const selection = selectCards({
      prs: [low, high],
      decisions: {
        10: decision({ dims: { reach: 2, novelty: 2, value: 2, presentation: 2 } }),
        11: decision({ dims: { reach: 5, novelty: 5, value: 5, presentation: 5 } }),
      },
    });
    assert.deepEqual(selection.selected, [11, 10]);
    assert.equal(selection.rows.find((row) => row.number === 11).rank, 1);
  });
});

/* ----------------------------------------------------------------- audit */

describe("audit", () => {
  const harvest = (overrides = {}) => ({
    status: "complete",
    verified: true,
    prs: [record()],
    ...overrides,
  });

  it("is verified only when harvest, rows and evidence all hold", () => {
    const selection = selectCards({ prs: [record()], decisions: { 2816: decision() } });
    assert.equal(auditStatus(harvest(), selection).verified, true);
  });

  it("is not verified for a partial harvest", () => {
    const selection = selectCards({ prs: [record()], decisions: { 2816: decision() } });
    const audit = auditStatus(harvest({ status: "partial", verified: false }), selection);
    assert.equal(audit.verified, false);
    assert.ok(audit.reasons.some((reason) => /harvest status is partial/.test(reason)));
  });

  it("is not verified when a row is missing", () => {
    const selection = selectCards({ prs: [record()], decisions: { 2816: decision() } });
    const audit = auditStatus(harvest({ prs: [record(), record({ number: 2817 })] }), selection);
    assert.equal(audit.complete, false);
    assert.equal(audit.verified, false);
  });
});

/* ---------------------------------------------------------------- render */

describe("triage.md", () => {
  it("lists every pull request with its read location and reason", () => {
    const prs = [record(), record({ number: 2817, type: "fix", title: "fix: composer state" })];
    const selection = selectCards({ prs, decisions: { 2816: decision() } });
    const md = renderTriageMd(
      { status: "complete", verified: true, prs },
      selection,
      auditStatus({ status: "complete", verified: true, prs }, selection),
    );
    assert.match(md, /2 pull requests · 1 IN · 1 OUT/);
    assert.match(md, /Harvest: complete · verified/);
    const rows = md.split("\n").filter((line) => line.startsWith("| #"));
    assert.equal(rows.length, 2, "one table row per pull request");
    assert.ok(md.includes(`\`${COMPOSER}:40-45\``), "the inspected location is shown");
    assert.ok(md.includes("#2817"));
    assert.ok(md.includes("bug fix"));
  });

  it("says the audit is not verified, and why", () => {
    const selection = selectCards({ prs: [record()], decisions: {} });
    const audit = auditStatus({ status: "offline", verified: false, prs: [record()] }, selection);
    const md = renderTriageMd({ status: "offline", verified: false, prs: [record()] }, selection, audit);
    assert.match(md, /Harvest: NOT verified/);
    assert.doesNotMatch(md, /can be quoted/);
  });

  it("lists the claims a card rests on", () => {
    const selection = selectCards({ prs: [record()], decisions: { 2816: decision() } });
    const md = renderTriageMd(
      { status: "complete", verified: true, prs: [record()] },
      selection,
      auditStatus({ status: "complete", verified: true, prs: [record()] }, selection),
    );
    assert.match(md, /Cards and the lines they rest on/);
    assert.match(md, /claim `action`: `apps\/desktop\/src\/features\/composer\/Composer\.tsx:40-45`/);
  });
});

/* -------------------------------------------------------------- cli parsing */

describe("cli", () => {
  it("requires --prs and validates the cap", () => {
    assert.throws(() => parseSelectArgs([]), /usage/);
    assert.throws(() => parseSelectArgs(["--prs", "x", "--max-cards", "0"]), /positive integer/);
    const options = parseSelectArgs(["--prs", "p.json", "--decisions", "d.json", "--require-verified"]);
    assert.equal(options.maxCards, MAX_CARDS);
    assert.equal(options.requireVerified, true);
  });

  it("exposes the diff paths it reads", () => {
    assert.deepEqual(diffPaths(record()), [COMPOSER, SETTINGS]);
    assert.equal(verifyRead({ record: record(), decision: {} }).code, "no-read");
  });
});
