#!/usr/bin/env node
/*
  Turn `prs.json` into a selection with an audit trail — and nothing else.

  The rule this file enforces, in order:

    1. hard filter    bug fixes, refactors, chores, docs, tests, tooling and
                      unverified records are OUT and are never scored.
    2. inspected evidence
                      a candidate is eligible only when the triage decision
                      names a code location the reader actually opened — file
                      plus line range — and that location is a line the pull
                      request really added or rewrote (a hunk from `prs.json`).
                      File names, changed-line counts, conventional-commit
                      type and PR prose are NOT inspection: they can exclude a
                      candidate, never promote one.
    3. claims         every claim a card will make ("a default changed", "this
                      persists", "this adds an action") needs its own location,
                      intersecting a real hunk. A claim without evidence is
                      dropped and recorded; it is never softened into copy.
    4. scoring        reach .30 · novelty .25 · value .25 · presentation .20,
                      each 1–5, computed only for eligible candidates. The
                      score orders cards; it cannot make an ineligible one.
    5. cap            at most 8 cards, typical 4–6, no minimum.

  Every row of `prs.json` appears exactly once in `triage.md`; a partial table
  is treated as a bug, not a style choice.

  Decisions file (one entry per pull request you want considered):

    { "2816": {
        "theme": "composer-metrics",
        "read": { "file": "apps/desktop/src/features/composer/Composer.tsx",
                  "lines": "40-78",
                  "note": "status row renders TTFT before the sample rate" },
        "claims": [
          { "name": "action", "evidence": { "file": "…/Composer.tsx", "lines": "40-78" } }
        ],
        "dims": { "reach": 5, "novelty": 4, "value": 4, "presentation": 5 },
        "override": "…" } }

  `lines` accepts `40`, `40-78`, `40..78`, `[40, 78]`. The range has to touch a
  hunk that `harvest.mjs` recorded for that file.

  Usage:
    node harvest-select.mjs --prs <dir>/prs.json --decisions decisions.json
    node harvest-select.mjs --prs prs.json --decisions decisions.json --require-verified

  Exit codes: 0 done, 2 bad input, 3 --require-verified and the audit is not verified.
*/

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { firstLine } from "./harvest-lib.mjs";

export const SCORE_WEIGHTS = Object.freeze({
  reach: 0.3,
  novelty: 0.25,
  value: 0.25,
  presentation: 0.2,
});

export const MAX_CARDS = 8;
export const TYPICAL_CARDS = Object.freeze([4, 6]);

const DIM_MIN = 1;
const DIM_MAX = 5;

/* ------------------------------------------------------------ hard filter */

const OUT_TYPES = Object.freeze({
  fix: "bug fix",
  fixup: "bug fix",
  revert: "revert",
  refactor: "refactor only",
  chore: "chore",
  docs: "docs",
  test: "tests",
  tests: "tests",
  ci: "CI",
  build: "build",
  release: "release chores",
  deps: "dependency bump",
  style: "formatting only",
});

const TOOLING_PATHS = [
  /^docs\//,
  /^\.agents\//,
  /^\.github\//,
  /^scripts\//,
  /^apps\/desktop\/test\//,
  /^\.changeset\//,
];

const TEST_FILE = /\.(test|spec)\.(?:[cm]?ts|tsx|js|mjs)$/;

export function diffPaths(record) {
  const files = record?.diff?.files ?? record?.files ?? [];
  return files
    .map((file) => (typeof file === "string" ? file : file?.path))
    .filter((file) => typeof file === "string" && file.length > 0);
}

export function totalChangedLines(record) {
  const diff = record?.diff ?? record;
  const additions = Number(diff?.additions ?? record?.additions ?? 0);
  const deletions = Number(diff?.deletions ?? record?.deletions ?? 0);
  return (Number.isFinite(additions) ? additions : 0) + (Number.isFinite(deletions) ? deletions : 0);
}

function isRendererPath(file) {
  return file.startsWith("apps/desktop/src/");
}

/**
 * The hard filter, applied before anything is scored or read.
 *
 * Returns `null` when the pull request is a candidate, or `{ code, reason,
 * overridable }` when it is out. Only taxonomy filters are overridable, and
 * only with a written reason; missing evidence always fails closed.
 */
export function hardFilter(record) {
  if (record?.verified === false) {
    return { code: "unverified", reason: "membership or metadata not verified by harvest", overridable: false };
  }
  const files = diffPaths(record);
  if (files.length === 0) {
    return { code: "no-diff", reason: "no diff/file evidence, so no claim can be checked", overridable: false };
  }
  if (totalChangedLines(record) === 0) {
    return { code: "no-diff", reason: "diff has no added or removed lines (rename/move only)", overridable: false };
  }

  const type = String(record?.type ?? "none");
  if (OUT_TYPES[type]) return { code: type, reason: OUT_TYPES[type], overridable: true };

  if (type === "perf" && !files.some(isRendererPath)) {
    return { code: "perf", reason: "performance only, no visible surface in the diff", overridable: true };
  }
  if (files.every((file) => TOOLING_PATHS.some((pattern) => pattern.test(file)) || TEST_FILE.test(file))) {
    return { code: "tooling", reason: "docs/tests/tooling only", overridable: true };
  }
  return null;
}

/* ------------------------------------------------------- inspected evidence */

/** `40`, `40-78`, `40..78`, `L40-L78`, `[40, 78]` → `{ start, end }`. */
export function parseLineRange(value) {
  if (Array.isArray(value) && value.length === 2) {
    const start = Number(value[0]);
    const end = Number(value[1]);
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
    return { start: Math.min(start, end), end: Math.max(start, end) };
  }
  if (typeof value === "number" && Number.isInteger(value)) return { start: value, end: value };
  const text = String(value ?? "").trim();
  const match = /^L?(\d+)\s*(?:[-–.]{1,2}\s*L?(\d+))?$/i.exec(text);
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  return { start: Math.min(start, end), end: Math.max(start, end) };
}

function matchPath(files, wanted) {
  const target = String(wanted ?? "").trim();
  if (!target) return null;
  return files.find((file) => file === target || file.endsWith(`/${target}`)) ?? null;
}

/**
 * Resolve one evidence pointer against the recorded diff.
 *
 * Evidence is a *location*, not a file name: `{ file, lines }` where `lines`
 * must intersect a hunk the pull request actually added or rewrote. A file
 * that changed but whose cited lines are untouched is still a failure — that
 * is the difference between reading the diff and guessing from the path.
 */
export function resolveEvidence(record, evidence) {
  const files = diffPaths(record);
  const hunks = record?.diff?.hunks ?? [];
  const wanted = evidence?.file ?? evidence?.path;
  const file = matchPath(files, wanted);
  if (!file) {
    return { ok: false, reason: `cited file is not in the diff: ${wanted ?? "(missing)"}` };
  }
  const range = parseLineRange(evidence?.lines ?? evidence?.line ?? evidence?.range);
  if (!range) {
    return { ok: false, file, reason: "cited location has no line range (for example \"40-78\")" };
  }
  if (hunks.length === 0) {
    return { ok: false, file, range, reason: "the harvest has no hunk data for this pull request" };
  }
  const touched = hunks.filter((hunk) => hunk.path === file && hunk.start <= range.end && hunk.end >= range.start);
  if (touched.length === 0) {
    return {
      ok: false,
      file,
      range,
      reason: `lines ${range.start}-${range.end} are not part of any changed hunk in ${file}`,
    };
  }
  return {
    ok: true,
    file,
    range,
    hunk: { path: touched[0].path, start: touched[0].start, end: touched[0].end },
    note: evidence?.note ? String(evidence.note) : null,
    quote: evidence?.quote ? String(evidence.quote) : null,
  };
}

/** The decision's `read` block: proof the candidate was actually inspected. */
export function verifyRead({ record, decision }) {
  if (!decision?.read) {
    return { ok: false, code: "no-read", reason: "no inspected location recorded (decisions[].read)" };
  }
  const resolved = resolveEvidence(record, decision.read);
  if (!resolved.ok) return { ok: false, code: "read-unproven", reason: resolved.reason };
  return { ok: true, read: resolved };
}

/**
 * A claim is supported only by a location inside the diff. There is no pattern
 * fallback and no default per claim name: a claim without evidence is dropped.
 */
export function verifyClaims({ record, claims = [] }) {
  const supported = [];
  const unsupported = [];
  for (const rawClaim of claims) {
    const name = String(typeof rawClaim === "string" ? rawClaim : (rawClaim?.name ?? rawClaim?.claim ?? "")).trim();
    if (!name) {
      unsupported.push({ claim: "(unnamed)", reason: "claim has no name" });
      continue;
    }
    const evidence = typeof rawClaim === "object" ? (rawClaim.evidence ?? null) : null;
    if (!evidence) {
      unsupported.push({ claim: name, reason: "claim has no cited location" });
      continue;
    }
    const resolved = resolveEvidence(record, evidence);
    if (!resolved.ok) {
      unsupported.push({ claim: name, reason: resolved.reason });
      continue;
    }
    supported.push({
      claim: name,
      file: resolved.file,
      lines: `${resolved.range.start}-${resolved.range.end}`,
      hunk: `${resolved.hunk.start}-${resolved.hunk.end}`,
    });
  }
  return { supported, unsupported };
}

/* ---------------------------------------------------------------- scoring */

const REACH_SURFACES = [
  { reach: 5, test: /(composer|prompt|chat|message|transcript|thinking)/i },
  { reach: 4, test: /(session|sidebar|nav|project|settings|preferences|theme|locale)/i },
  { reach: 3, test: /(file|editor|browser|scheduled|history)/i },
  { reach: 2, test: /(plugin|extension|mcp|skill)/i },
];

const clampDim = (value, fallback = 3) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(DIM_MAX, Math.max(DIM_MIN, number));
};

/**
 * Seed ratings for ordering eligible candidates. They are deliberately plain:
 * the score ranks cards that already passed the evidence gate, it never lets a
 * candidate through, and `decisions[].dims` replaces them with a human reading.
 */
export function defaultDims(record, read) {
  const location = read?.file ?? diffPaths(record)[0] ?? "";
  let reach = 3;
  for (const surface of REACH_SURFACES) {
    if (surface.test.test(location)) {
      reach = Math.max(reach, surface.reach);
      break;
    }
  }
  let presentation = 2;
  if (/^apps\/desktop\/src\/.*\.(tsx|css)$/.test(location)) presentation = 5;
  else if (isRendererPath(location)) presentation = 4;
  return { reach, novelty: 3, value: 3, presentation };
}

export function scoreCandidate(dims) {
  const merged = {
    reach: clampDim(dims?.reach),
    novelty: clampDim(dims?.novelty),
    value: clampDim(dims?.value),
    presentation: clampDim(dims?.presentation),
  };
  const score =
    merged.reach * SCORE_WEIGHTS.reach +
    merged.novelty * SCORE_WEIGHTS.novelty +
    merged.value * SCORE_WEIGHTS.value +
    merged.presentation * SCORE_WEIGHTS.presentation;
  return {
    dims: merged,
    score: Number(score.toFixed(3)),
    percent: Number(((score / DIM_MAX) * 100).toFixed(1)),
  };
}

/* -------------------------------------------------------------- selection */

export function selectCards({ prs, decisions = {}, maxCards = MAX_CARDS }) {
  const rows = [];
  const overflow = [];
  const unverifiedClaims = [];
  const notes = [];

  for (const record of prs) {
    const decision = decisions[String(record.number)] ?? decisions[record.number] ?? {};
    const verdictOverride = String(decision.verdict ?? "").toLowerCase();
    const reasons = [];

    const row = {
      number: record.number,
      title: record.title ?? record.subject ?? "",
      type: record.type ?? "none",
      areas: record.areas ?? [],
      verified: record.verified !== false,
      theme: decision.theme ?? null,
      read: null,
      claims: [],
      unsupportedClaims: [],
      dims: null,
      score: null,
      percent: null,
      rank: null,
      verdict: "OUT",
      code: "out",
      reason: "",
      overridden: false,
    };

    /* 1 — hard filter */
    const filtered = hardFilter(record);
    if (filtered) {
      const overrideReason = typeof decision.override === "string" ? decision.override.trim() : "";
      const wantsIn = verdictOverride === "in";
      if (wantsIn && !filtered.overridable) {
        row.code = filtered.code;
        row.reason = `${filtered.reason} (not overridable)`;
        rows.push(row);
        continue;
      }
      if (!wantsIn || !overrideReason) {
        row.code = filtered.code;
        row.reason = wantsIn ? `${filtered.reason} (cannot be overridden without a written reason)` : filtered.reason;
        rows.push(row);
        continue;
      }
      row.overridden = true;
      reasons.push(`override: ${filtered.reason} — ${overrideReason}`);
    }

    /* 2 — inspected evidence */
    const read = verifyRead({ record, decision });
    if (!read.ok) {
      row.code = read.code;
      row.reason = read.reason;
      rows.push(row);
      continue;
    }
    row.read = {
      file: read.read.file,
      lines: `${read.read.range.start}-${read.read.range.end}`,
      hunk: `${read.read.hunk.start}-${read.read.hunk.end}`,
      ...(read.read.note ? { note: read.read.note } : {}),
    };

    /* 3 — claims must rest on their own locations */
    const { supported, unsupported } = verifyClaims({ record, claims: decision.claims ?? [] });
    row.claims = supported;
    row.unsupportedClaims = unsupported;
    for (const entry of unsupported) {
      unverifiedClaims.push({ number: record.number, claim: entry.claim, reason: entry.reason });
    }
    if (supported.length === 0) {
      row.code = unsupported.length > 0 ? "claim-unproven" : "no-claim";
      row.reason =
        unsupported.length > 0
          ? "no claim rests on an inspected location (see dropped claims)"
          : "no claim recorded, so the card would say nothing verifiable";
      rows.push(row);
      continue;
    }

    /* 4 — scoring, for eligible candidates only */
    const dims = { ...defaultDims(record, read.read), ...(decision.dims ?? {}) };
    const scored = scoreCandidate(dims);
    row.dims = scored.dims;
    row.score = scored.score;
    row.percent = scored.percent;
    row.verdict = "IN";
    row.code = "in";
    row.reason = reasons.length > 0 ? reasons.join("; ") : (decision.reason ?? "inspected; claims backed by the diff");
    rows.push(row);
  }

  const candidates = rows.filter((row) => row.verdict === "IN");
  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      b.dims.presentation - a.dims.presentation ||
      b.dims.reach - a.dims.reach ||
      b.number - a.number,
  );

  const cap = Math.max(0, Number.isFinite(maxCards) ? maxCards : MAX_CARDS);
  const selected = candidates.slice(0, cap);
  for (const [index, row] of candidates.entries()) {
    row.rank = index + 1;
    if (index >= cap) {
      row.verdict = "OUT";
      row.code = "cap";
      row.reason = `over the ${cap}-card cap (rank ${index + 1}, score ${row.score.toFixed(2)})`;
      overflow.push(row.number);
    }
  }

  if (selected.length === 0) {
    notes.push(
      "No card selected. There is no minimum; a release with no inspected, user-visible change ships no cards.",
    );
  } else if (selected.length < TYPICAL_CARDS[0]) {
    notes.push(`${selected.length} card(s), below the typical ${TYPICAL_CARDS[0]}–${TYPICAL_CARDS[1]}. Fine if the release was that quiet.`);
  } else if (selected.length > TYPICAL_CARDS[1]) {
    notes.push(`${selected.length} cards, above the typical ${TYPICAL_CARDS[0]}–${TYPICAL_CARDS[1]}. Check the weakest ones earn a slot.`);
  } else {
    notes.push(`${selected.length} cards selected (typical ${TYPICAL_CARDS[0]}–${TYPICAL_CARDS[1]}, no minimum).`);
  }
  if (overflow.length > 0) {
    notes.push(`${overflow.length} eligible candidate(s) dropped by the ${cap}-card cap; name them when reporting.`);
  }
  if (unverifiedClaims.length > 0) {
    notes.push(`${unverifiedClaims.length} claim(s) dropped for lack of a cited location; do not describe them in the copy.`);
  }
  const unread = rows.filter((row) => row.code === "no-read" || row.code === "read-unproven");
  if (unread.length > 0) {
    notes.push(`${unread.length} candidate(s) have no usable inspected location; they cannot become cards until triage records where it read them.`);
  }

  return {
    weights: SCORE_WEIGHTS,
    maxCards: cap,
    typical: TYPICAL_CARDS,
    rows,
    selected: selected.map((row) => row.number),
    overflow,
    unverifiedClaims,
    notes,
    counts: {
      total: prs.length,
      out: rows.filter((row) => row.verdict === "OUT").length,
      in: selected.length,
      candidates: candidates.length,
    },
  };
}

/**
 * A selection is a *verified audit* only when the harvest itself is verified,
 * every harvested pull request has a row, and every selected card carries an
 * inspected location plus at least one claim resting on a real hunk.
 */
export function auditStatus(harvest, selection) {
  const harvestVerified = harvest?.status === "complete" && harvest?.verified === true;
  const complete = selection.rows.length === (harvest?.prs?.length ?? 0);
  const inspected = selection.rows
    .filter((row) => selection.selected.includes(row.number))
    .every((row) => row.read !== null && row.claims.length > 0);
  return {
    verified: harvestVerified && complete && inspected,
    harvestVerified,
    complete,
    inspected,
    reasons: [
      ...(harvestVerified ? [] : [`harvest status is ${harvest?.status ?? "unknown"}${harvest?.verified ? "" : " and not verified"}`]),
      ...(complete ? [] : [`${selection.rows.length} triage rows for ${harvest?.prs?.length ?? 0} harvested pull requests`]),
      ...(inspected ? [] : ["a selected card has no inspected location or no evidence-backed claim"]),
    ],
  };
}

/* ------------------------------------------------------------------ render */

export function renderTriageMd(harvest, selection, audit) {
  const status = audit.verified
    ? "Harvest: complete · verified — the audit can be quoted."
    : `Harvest: NOT verified — ${audit.reasons.join("; ")}. Do not claim completeness.`;

  const fmtEvidence = (row) => (row.read ? `\`${row.read.file}:${row.read.lines}\`` : "—");
  const fmtScore = (row) =>
    row.score === null ? "—" : `${row.score.toFixed(2)} (${row.dims.reach}/${row.dims.novelty}/${row.dims.value}/${row.dims.presentation})`;

  const rows = selection.rows.map(
    (row) =>
      `| ${[
        `#${row.number}`,
        row.verdict,
        row.theme ?? "—",
        fmtEvidence(row),
        fmtScore(row),
        String(row.reason ?? "").replace(/\|/g, "\\|"),
      ].join(" | ")} |`,
  );

  const lines = [
    `# Triage — ${selection.counts.total} pull requests · ${selection.counts.in} IN · ${selection.counts.out} OUT`,
    "",
    status,
    "",
    "A card needs a recorded read (file + line range) that intersects a changed hunk, plus at least one claim with its own location.",
    "Scoring (reach .30 · novelty .25 · value .25 · presentation .20, each 1–5) only orders cards that already passed that gate.",
    `Cap: ${selection.maxCards} cards, typical ${selection.typical[0]}–${selection.typical[1]}, no minimum.`,
    "",
    "| PR | verdict | theme | read | score (r/n/v/p) | reason |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ];

  if (selection.notes.length > 0) {
    lines.push("## Notes", "", ...selection.notes.map((note) => `- ${note}`), "");
  }

  const selectedRows = selection.rows.filter((row) => selection.selected.includes(row.number));
  if (selectedRows.length > 0) {
    lines.push("## Cards and the lines they rest on", "");
    for (const row of selectedRows) {
      lines.push(`### #${row.number} — ${row.title}`);
      lines.push(`- read: \`${row.read.file}:${row.read.lines}\` (hunk ${row.read.hunk})`);
      for (const claim of row.claims) {
        lines.push(`- claim \`${claim.claim}\`: \`${claim.file}:${claim.lines}\` (hunk ${claim.hunk})`);
      }
      lines.push("");
    }
  }

  if (selection.unverifiedClaims.length > 0) {
    lines.push(
      "## Claims dropped for lack of a cited location",
      "",
      ...selection.unverifiedClaims.map((entry) => `- #${entry.number} \`${entry.claim}\`: ${entry.reason}`),
      "",
    );
  }

  const unverifiedRows = selection.rows.filter((row) => !row.verified);
  if (unverifiedRows.length > 0) {
    lines.push(
      "## Not verified",
      "",
      ...unverifiedRows.map((row) => `- #${row.number}: ${row.reason || "membership not proven"}`),
      "",
    );
  }

  lines.push("_Every harvested pull request appears above exactly once; the table is the audit, not a sample._", "");
  return lines.join("\n");
}

/* --------------------------------------------------------------------- cli */

const USAGE = [
  "usage: node harvest-select.mjs --prs <prs.json> --decisions <decisions.json> [options]",
  "",
  "  --prs <file>          harvest output (required)",
  "  --decisions <file>    per-PR read location, claims with locations, theme, dims",
  "  --out <dir>           where triage.md and selection.json go (default: next to prs.json)",
  "  --max-cards <n>       cap (default 8)",
  "  --require-verified    exit 3 unless the harvest and the audit are verified",
].join("\n");

export function parseSelectArgs(argv) {
  const options = {
    prs: null,
    decisions: null,
    out: null,
    maxCards: MAX_CARDS,
    requireVerified: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value`);
      index += 1;
      return next;
    };
    switch (arg) {
      case "--prs":
        options.prs = value();
        break;
      case "--decisions":
        options.decisions = value();
        break;
      case "--out":
        options.out = value();
        break;
      case "--max-cards":
        options.maxCards = Number(value());
        if (!Number.isInteger(options.maxCards) || options.maxCards < 1) {
          throw new Error("--max-cards needs a positive integer");
        }
        break;
      case "--require-verified":
        options.requireVerified = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}\n\n${USAGE}`);
    }
  }
  if (options.help) return options;
  if (!options.prs) throw new Error(USAGE);
  return options;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

async function main(argv) {
  let options;
  try {
    options = parseSelectArgs(argv);
  } catch (error) {
    console.error(firstLine(error));
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  let harvest;
  let decisions = {};
  try {
    harvest = readJson(options.prs);
    if (options.decisions) decisions = readJson(options.decisions);
  } catch (error) {
    console.error(`Cannot read input: ${firstLine(error)}`);
    return 2;
  }
  if (!Array.isArray(harvest?.prs)) {
    console.error(`${options.prs} is not a harvest output (no .prs array).`);
    return 2;
  }
  if (!options.decisions) {
    console.error("No --decisions file: no pull request can be inspected, so no card can be selected.");
  }

  const selection = selectCards({ prs: harvest.prs, decisions, maxCards: options.maxCards });
  const audit = auditStatus(harvest, selection);
  const outDir = options.out ? path.resolve(options.out) : path.dirname(path.resolve(options.prs));
  writeFileSync(path.join(outDir, "triage.md"), renderTriageMd(harvest, selection, audit));
  writeFileSync(
    path.join(outDir, "selection.json"),
    `${JSON.stringify(
      { ...selection, harvest: { status: harvest.status, verified: harvest.verified ?? false }, audit },
      null,
      2,
    )}\n`,
  );

  console.log(`harvest  ${harvest.status ?? "unknown"}${harvest.verified ? " (verified)" : " (NOT verified)"}`);
  console.log(`rows     ${selection.rows.length} / ${harvest.prs.length}`);
  console.log(`cards    ${selection.counts.in} (max ${selection.maxCards}, typical ${selection.typical.join("–")}, no minimum)`);
  const unread = selection.rows.filter((row) => row.code === "no-read" || row.code === "read-unproven").length;
  if (unread > 0) console.log(`unread   ${unread} candidate(s) without inspected evidence`);
  if (selection.overflow.length > 0) console.log(`dropped  ${selection.overflow.join(", ")} (cap)`);
  if (selection.unverifiedClaims.length > 0) {
    console.log(`claims   ${selection.unverifiedClaims.length} dropped for lack of a cited location`);
  }
  console.log(`out      ${path.join(outDir, "triage.md")}`);
  console.log(`out      ${path.join(outDir, "selection.json")}`);

  if (!audit.verified) {
    console.error("");
    console.error("NOT a verified audit:");
    for (const reason of audit.reasons) console.error(`  - ${reason}`);
    if (options.requireVerified) return 3;
  }
  return 0;
}

// Only run when executed directly: importing this module (the tests do) must
// have no side effects.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(firstLine(error));
      process.exitCode = 1;
    });
}
