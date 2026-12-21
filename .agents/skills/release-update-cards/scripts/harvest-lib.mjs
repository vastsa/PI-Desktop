/*
  Harvest logic, kept free of process side effects so it can be exercised
  against offline fixtures.

  Two independent sources, one authority:

    git    what is actually in `base..head`. Authoritative for membership.
    GitHub every closed pull request, paginated to exhaustion, filtered by
           whether its merge commit really is inside `base..head`.

  The failure this file exists to prevent is a *confident wrong* list: a
  date-only search that silently caps at a result limit, or a PR whose merge
  commit landed in a branch that never reached `main` and therefore was never
  part of the release. So discovery may be generous, membership never is, and
  anything that cannot be proven is reported as an explicit uncertainty with
  `status: "partial" | "offline"` instead of being presented as complete.
*/

export const SCHEMA = 2;

export const STATUS = Object.freeze({
  COMPLETE: "complete",
  PARTIAL: "partial",
  OFFLINE: "offline",
});

export class HarvestError extends Error {
  constructor(message, code = "harvest") {
    super(message);
    this.name = "HarvestError";
    this.code = code;
  }
}

export function message(error) {
  return String(error?.message ?? error ?? "unknown error");
}

export function firstLine(error) {
  return message(error).split("\n")[0].trim();
}

/** Process exit status of a failed `execFileSync` call, or `null`. */
function exitStatus(error) {
  return typeof error?.status === "number" ? error.status : null;
}

/* ------------------------------------------------------------------- flags */

export const USAGE = [
  "usage: node harvest.mjs --base <release-tag> [options]",
  "",
  "  --base <tag>            release tag to start after (`0.25.0-beta.3` or `v0.25.0-beta.3`)",
  "  --head <rev>            end of the window (default HEAD)",
  "  --out <dir>             output directory (default $PI_SCRATCH_DIR/update-cards/<base>)",
  "  --no-gh                 git only; result is `offline` and never verified",
  "  --require-verified      exit 3 unless the window is complete and verified",
  "  --max-pages <n>         hard stop for GitHub listing (default 100); hitting it means `partial`",
  "  --per-page <n>          GitHub page size (default 100)",
  "  --concurrency <n>       parallel GitHub detail fetches (default 8)",
].join("\n");

export function parseArgs(argv) {
  const options = {
    base: null,
    head: "HEAD",
    out: null,
    gh: true,
    requireVerified: false,
    maxPages: 100,
    perPage: 100,
    concurrency: 8,
    help: false,
  };
  const positiveInt = (name, raw) => {
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1) {
      throw new HarvestError(`--${name} needs a positive integer, got "${raw}"`, "usage");
    }
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new HarvestError(`${arg} needs a value`, "usage");
      }
      index += 1;
      return next;
    };
    switch (arg) {
      case "--base":
        options.base = value();
        break;
      case "--head":
        options.head = value();
        break;
      case "--out":
        options.out = value();
        break;
      case "--no-gh":
        options.gh = false;
        break;
      case "--gh":
        options.gh = true;
        break;
      case "--require-verified":
        options.requireVerified = true;
        break;
      case "--max-pages":
        options.maxPages = positiveInt("max-pages", value());
        break;
      case "--per-page":
        options.perPage = positiveInt("per-page", value());
        break;
      case "--concurrency":
        options.concurrency = positiveInt("concurrency", value());
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new HarvestError(`unknown argument: ${arg}\n\n${USAGE}`, "usage");
    }
  }
  if (options.help) return options;
  if (!options.base) throw new HarvestError(USAGE, "usage");
  return options;
}

/* -------------------------------------------------------------------- repo */

export function parseRepoSlug(remoteUrl) {
  const text = String(remoteUrl ?? "").trim();
  if (!text) return null;
  const scp = text.match(/^[^@\s]+@[^:/\s]+:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/);
  const url = text.match(/^(?:https?|ssh):\/\/[^/\s]+\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  const match = scp ?? url;
  if (!match) return null;
  return `${match[1]}/${match[2]}`;
}

/* ------------------------------------------------------------ window/walk */

export function resolveTag({ git, name }) {
  if (!name) throw new HarvestError(USAGE, "usage");
  const spellings = [name, `v${name}`, String(name).replace(/^v/, "")];
  for (const candidate of spellings) {
    try {
      const sha = git(["rev-parse", "--verify", `${candidate}^{commit}`]);
      if (sha) return { tag: candidate, sha };
    } catch {
      // try the next spelling
    }
  }
  throw new HarvestError(`no tag matches "${name}"`, "no-tag");
}

export function recentTags(git, limit = 20) {
  try {
    return git(["tag", "--list", "--sort=-creatordate"]).split("\n").filter(Boolean).slice(0, limit);
  } catch {
    return [];
  }
}

export function isAncestor({ git, sha, rev }) {
  try {
    git(["merge-base", "--is-ancestor", sha, rev]);
    return true;
  } catch (error) {
    if (exitStatus(error) === 1) return false;
    throw error;
  }
}

function hasCommit({ git, sha }) {
  try {
    git(["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch (error) {
    const status = exitStatus(error);
    if (status === 1 || status === 128) return false;
    throw error;
  }
}

function short(sha) {
  return String(sha ?? "").slice(0, 8);
}

/**
 * Is this merge commit part of the release window?
 *
 * `in`      contained in `base..head` — the only verdict that lets a pull
 *           request into the list.
 * `out`     already shipped (in base) or never landed (not an ancestor of head).
 * `unknown` the commit is unknown, so nothing can be asserted.
 *
 * With `range` (the `base..head` commit set, read once) membership is a set
 * lookup; without it the same question is answered with `git merge-base`.
 */
export function analyzeMembership({ git, sha, base, head, range = null }) {
  if (!sha) return { verdict: "unknown", reason: "no merge commit recorded" };
  if (range) {
    if (range.has(sha)) return { verdict: "in", reason: `${short(sha)} is in ${short(base)}..${short(head)}` };
    return { verdict: "out", reason: `${short(sha)} is not in ${short(base)}..${short(head)}` };
  }
  if (!hasCommit({ git, sha })) {
    return { verdict: "unknown", reason: `commit ${short(sha)} is not present locally` };
  }
  if (!isAncestor({ git, sha, rev: head })) {
    return { verdict: "out", reason: `${short(sha)} is not an ancestor of ${short(head)}` };
  }
  if (isAncestor({ git, sha, rev: base })) {
    return { verdict: "out", reason: `${short(sha)} is already contained in ${short(base)}` };
  }
  return { verdict: "in", reason: `${short(sha)} is in ${short(base)}..${short(head)}` };
}

const PULL_MERGE = /^Merge pull request #(\d+) from /;
const SQUASH_SUFFIX = /\(#(\d+)\)$/;

export function classifySubject(subject) {
  const merge = PULL_MERGE.exec(subject ?? "");
  if (merge) return { number: Number(merge[1]), shape: "merge-commit" };
  const squash = SQUASH_SUFFIX.exec(subject ?? "");
  if (squash) return { number: Number(squash[1]), shape: "squash" };
  return { number: null, shape: "none" };
}

/**
 * Read `base..head` from git and pull a PR number out of every subject.
 *
 * A number appears twice when a PR was merged into another PR's branch before
 * that branch landed; the first sighting (newest first) is the landed merge
 * commit, later ones are nested and dropped.
 */
export function collectFromGit({ git, base, head, separator = "\u001f" }) {
  const raw = git(["log", `${base}..${head}`, `--pretty=%H${separator}%s`]);
  const lines = raw.split("\n").filter((line) => line.trim().length > 0);
  const prs = [];
  const numberless = [];
  const byNumber = new Map();

  for (const line of lines) {
    const at = line.indexOf(separator);
    const sha = at === -1 ? line.trim() : line.slice(0, at);
    const subject = at === -1 ? "" : line.slice(at + 1);
    const { number, shape } = classifySubject(subject);
    if (!number) {
      numberless.push({ sha, subject });
      continue;
    }
    const existing = byNumber.get(number);
    if (existing) {
      existing.nested.push({ sha, subject });
      continue;
    }
    const record = { number, subject, sha, shape, nested: [] };
    byNumber.set(number, record);
    prs.push(record);
  }

  prs.sort((a, b) => b.number - a.number);
  return { commits: lines.length, numberless, prs };
}

/* ------------------------------------------------------------------ diff */

export function parseNumstat(text) {
  const files = [];
  let additions = 0;
  let deletions = 0;
  for (const line of String(text ?? "").split("\n")) {
    const match = /^(-|\d+)\t(-|\d+)\t(.+)$/.exec(line);
    if (!match) continue;
    const added = match[1] === "-" ? 0 : Number(match[1]);
    const removed = match[2] === "-" ? 0 : Number(match[2]);
    additions += added;
    deletions += removed;
    files.push({ path: match[3].replace(/^"|"$/g, ""), additions: added, deletions: removed });
  }
  return { files, additions, deletions };
}

/**
 * Changed line ranges in the new file, from the `-U0` patch of the merge commit
 * against its first parent. This is what makes claim evidence auditable: a
 * claimed line must be a line the pull request actually added or rewrote.
 */
export function parseAddedHunks(patchText, maxHunks = 400) {
  const hunks = [];
  let file = null;
  for (const line of String(patchText ?? "").split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = null;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      file =
        target === "/dev/null" ? null : target.replace(/^b\//, "").replace(/^"|"$/g, "");
      continue;
    }
    if (line.startsWith("--- ")) {
      if (file) continue;
      const source = line.slice(4).trim();
      if (source !== "/dev/null") file = source.replace(/^a\//, "").replace(/^"|"$/g, "");
      continue;
    }
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match || !file) continue;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count === 0) continue; // deletion-only hunk: nothing added at this location
    hunks.push({ path: file, start, end: start + count - 1 });
    if (hunks.length >= maxHunks) break;
  }
  return hunks;
}

/**
 * File, line and hunk evidence for a landed PR, taken from the merge commit's
 * diff against its first parent. Works offline and describes the tree rather
 * than a GitHub summary, which is what claim verification needs.
 */
export function readCommitEvidence({ git, sha, maxFiles = 400 }) {
  if (!sha) {
    return {
      source: "none",
      files: [],
      hunks: [],
      additions: 0,
      deletions: 0,
      truncated: false,
      error: "no commit",
    };
  }
  try {
    const raw = git(["show", "-m", "--first-parent", "--numstat", "--format=", sha]);
    const parsed = parseNumstat(raw);
    let hunks = [];
    try {
      hunks = parseAddedHunks(git(["show", "-m", "--first-parent", "-U0", "--format=", sha]));
    } catch {
      hunks = [];
    }
    const truncated = parsed.files.length > maxFiles;
    return {
      source: "git",
      files: truncated ? parsed.files.slice(0, maxFiles) : parsed.files,
      hunks,
      additions: parsed.additions,
      deletions: parsed.deletions,
      truncated,
    };
  } catch (error) {
    return {
      source: "none",
      files: [],
      hunks: [],
      additions: 0,
      deletions: 0,
      truncated: false,
      error: firstLine(error),
    };
  }
}

/* -------------------------------------------------------- classification */

/** Coarse area labels, derived from the paths a pull request touched. */
export function areasOf(files) {
  const weight = new Map();
  for (const file of files ?? []) {
    const p = typeof file === "string" ? file : (file?.path ?? "");
    let area = null;
    let m;
    if ((m = p.match(/^apps\/desktop\/src\/features\/([^/]+)/))) area = `feature:${m[1]}`;
    else if ((m = p.match(/^apps\/desktop\/src\/components\/([^/]+)/))) area = "renderer:components";
    else if ((m = p.match(/^apps\/desktop\/src\/stores\//))) area = "renderer:stores";
    else if ((m = p.match(/^apps\/desktop\/electron\/main\/([^/]+)/))) area = `main:${m[1].replace(/\.ts$/, "")}`;
    else if ((m = p.match(/^apps\/desktop\/electron\/ipc\//))) area = "main:ipc";
    else if ((m = p.match(/^crates\/host-core\/src\/([^/]+)/))) area = `host:${m[1].replace(/\.rs$/, "")}`;
    else if (p.startsWith("crates/")) area = "host";
    else if ((m = p.match(/^packages\/([^/]+)/))) area = `pkg:${m[1]}`;
    else if (p.startsWith("plugins/") || p.startsWith("examples/plugins/")) area = "plugin";
    else if (p.startsWith("docs/")) area = "docs";
    else if (p.startsWith(".github/") || p.startsWith("scripts/")) area = "meta";
    else if (p.startsWith("apps/desktop/test/")) area = "test";
    if (area) weight.set(area, (weight.get(area) ?? 0) + 1);
  }
  return [...weight.entries()].sort((a, b) => b[1] - a[1]).map(([area]) => area).slice(0, 3);
}

/** The conventional-commit type in the title, or `none`. */
export function typeOf(title) {
  const match = String(title ?? "").match(/^(\w+)(\([^)]*\))?!?:/);
  return match ? match[1].toLowerCase() : "none";
}

/*
  A first-pass hint only. Triage still reads every title: the hint exists to
  keep a long list from being read in a random order, not to decide anything.
*/
export function hintOf(type, title) {
  const text = String(title ?? "").toLowerCase();
  if (/^(feat|feature)$/.test(type)) return "feature?";
  if (/^(perf|style)$/.test(type)) return "maybe";
  if (/^(fix|refactor|revert)$/.test(type)) return "likely-out";
  if (/^(chore|docs|test|ci|build|release|deps)$/.test(type)) return "out";
  if (/\b(add|adds|introduce|support|supports|new)\b/.test(text)) return "feature?";
  return "unknown";
}

/* ------------------------------------------------------------- github read */

export function normalizePull(pull) {
  const mergedAt = pull?.merged_at ?? pull?.mergedAt ?? null;
  return {
    number: pull?.number ?? null,
    title: pull?.title ?? "",
    author: pull?.user?.login ? `@${pull.user.login}` : (pull?.author ?? null),
    labels: (pull?.labels ?? [])
      .map((label) => (typeof label === "string" ? label : label?.name))
      .filter(Boolean),
    mergedAt,
    mergeCommitSha: pull?.merge_commit_sha ?? pull?.mergeCommitSha ?? null,
    headSha: pull?.head?.sha ?? pull?.headSha ?? null,
    url: pull?.html_url ?? pull?.url ?? null,
    additions: pull?.additions ?? null,
    deletions: pull?.deletions ?? null,
    changedFiles: pull?.changed_files ?? pull?.changedFiles ?? null,
    body: String(pull?.body ?? "").slice(0, 6000),
  };
}

export function mergeShapeOf({ gitShape, normalized, inGitRange }) {
  if (gitShape === "merge-commit" || gitShape === "squash") return gitShape;
  if (!inGitRange && normalized?.mergedAt) {
    if (normalized.headSha && normalized.mergeCommitSha && normalized.headSha === normalized.mergeCommitSha) {
      return "fast-forward";
    }
    return "merged-without-number";
  }
  return "unknown";
}

/**
 * Page through every closed pull request, newest activity first.
 *
 * Only a short page establishes exhaustion. Recency is not a stopping signal:
 * a pull request opened long ago can be merged — or merged into a topic branch
 * that lands — inside this window, so a page whose oldest item predates the
 * base commit proves nothing. Stopping at `--max-pages` instead leaves the
 * listing incomplete, which the caller reports as `partial`.
 */
export async function discoverMergedPrs({ github, maxPages, perPage, log = () => {} }) {
  const pages = [];
  const items = new Map();
  let exhausted = false;

  for (let page = 1; page <= maxPages; page += 1) {
    const rows = await github.listPulls({ page, perPage });
    if (!Array.isArray(rows)) {
      throw new HarvestError(`GitHub listing page ${page} was not an array`, "github-shape");
    }
    let mergedCount = 0;
    for (const row of rows) {
      if (!row || row.number === undefined || row.number === null) continue;
      if (!row.merged_at && !row.mergedAt) continue;
      mergedCount += 1;
      if (!items.has(row.number)) items.set(row.number, row);
    }
    pages.push({ page, rows: rows.length, merged: mergedCount });

    if (rows.length < perPage) {
      exhausted = true;
      break;
    }
    log(`github page ${page}: ${rows.length} rows, ${mergedCount} merged`);
  }

  return {
    items: [...items.values()],
    pages,
    pageCount: pages.length,
    exhausted,
    stopReason: exhausted ? "last-page" : "max-pages",
  };
}

/**
 * Every commit in `base..head`, read once.
 *
 * Membership is then a set lookup instead of three `git` processes per
 * candidate, which matters because most listed pull requests are old and out
 * of range.
 */
export function collectRangeShas({ git, base, head }) {
  const raw = git(["rev-list", `${base}..${head}`]);
  return new Set(
    raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
}

/* ------------------------------------------------------------------ status */

export function computeStatus({ mode, githubFailed, discovery, records, detailFailures, conflicts }) {
  if (mode !== "github" || githubFailed) return STATUS.OFFLINE;
  if (!discovery || !discovery.exhausted) return STATUS.PARTIAL;
  if (detailFailures > 0) return STATUS.PARTIAL;
  if (records.some((record) => !record.verified)) return STATUS.PARTIAL;
  if ((conflicts ?? 0) > 0) return STATUS.PARTIAL;
  return STATUS.COMPLETE;
}

/** A shallow clone cannot prove a range membership set, so callers must not trust one. */
export function isShallowRepo({ git }) {
  try {
    return git(["rev-parse", "--is-shallow-repository"]).trim() === "true";
  } catch {
    return false;
  }
}

async function pool(items, size, worker) {
  const out = new Array(items.length);
  let cursor = 0;
  const width = Math.max(1, Math.min(size, items.length));
  const runners = Array.from({ length: width }, async () => {
    while (cursor < items.length) {
      const at = cursor;
      cursor += 1;
      out[at] = await worker(items[at], at);
    }
  });
  await Promise.all(runners);
  return out;
}

/* -------------------------------------------------------------- the window */

/**
 * Build the harvest for `base..head`.
 *
 * `deps` is `{ git, github?, log? }`. `git` runs a git argv and returns stdout
 * (throwing on a non-zero exit); `github` is `{ listPulls, fetchPull }` or
 * absent for a git-only run.
 */
export async function buildHarvest({ base, head = "HEAD", deps, options = {} }) {
  const git = deps?.git;
  if (typeof git !== "function") throw new HarvestError("buildHarvest needs deps.git", "usage");
  const github = deps.github ?? null;
  const log = deps.log ?? (() => {});
  const {
    maxPages = 100,
    perPage = 100,
    concurrency = 8,
    maxFiles = 400,
  } = options;

  const repoRoot = git(["rev-parse", "--show-toplevel"]);
  const { tag, sha: baseSha } = resolveTag({ git, name: base });
  const headSha = git(["rev-parse", head]);
  if (!isAncestor({ git, sha: baseSha, rev: headSha })) {
    throw new HarvestError(
      `${tag} (${short(baseSha)}) is not an ancestor of ${head} (${short(headSha)}); wrong base or wrong head`,
      "wrong-window",
    );
  }
  const baseDate = git(["log", "-1", "--format=%cI", baseSha]);
  const headDate = git(["log", "-1", "--format=%cI", headSha]);

  let repo = null;
  try {
    repo = parseRepoSlug(git(["remote", "get-url", "origin"]));
  } catch {
    repo = null;
  }

  const fromGit = collectFromGit({ git, base: baseSha, head: headSha });
  // A shallow clone cannot list the whole range, so membership falls back to
  // per-commit ancestry checks there instead of trusting an incomplete set.
  const range = isShallowRepo({ git }) ? null : collectRangeShas({ git, base: baseSha, head: headSha });

  const mode = github ? "github" : "offline";
  const uncertainties = [];
  const filtered = [];
  const conflicts = [];
  let discovery = null;
  let githubFailed = null;

  if (github) {
    try {
      discovery = await discoverMergedPrs({ github, maxPages, perPage, log });
    } catch (error) {
      githubFailed = firstLine(error);
      uncertainties.push(
        `GitHub listing failed (${githubFailed}); this run is git-only and cannot be called complete.`,
      );
    }
  } else {
    uncertainties.push(
      "No GitHub access claimed (--no-gh): PRs merged by fast-forward or pushed straight to the branch carry no number in git and are invisible here.",
    );
  }

  if (discovery && !discovery.exhausted) {
    uncertainties.push(
      `GitHub listing stopped after ${discovery.pageCount} page(s) (--max-pages ${maxPages}); newer merged PRs may still exist beyond that.`,
    );
  }

  const candidates = new Map();
  const candidateFor = (number) => {
    if (!candidates.has(number)) candidates.set(number, { number, git: null, row: null });
    return candidates.get(number);
  };
  for (const record of fromGit.prs) candidateFor(record.number).git = record;
  for (const row of discovery?.items ?? []) {
    const entry = candidateFor(row.number);
    entry.row = row;
  }

  const ordered = [...candidates.values()].sort((a, b) => b.number - a.number);

  let detailFailures = 0;
  const details = new Map();
  if (github && ordered.length > 0) {
    // The paginated listing already supplies a merge SHA. Do not spend a detail
    // request on every historical PR when its SHA is provably outside this window.
    const unresolved = ordered.filter(candidate => candidate.git || !range ||
      !candidate.row?.merge_commit_sha || range.has(candidate.row.merge_commit_sha));
    await pool(unresolved, concurrency, async (candidate) => {
      try {
        details.set(candidate.number, normalizePull(await github.fetchPull(candidate.number)));
      } catch (error) {
        details.set(candidate.number, { error: firstLine(error) });
      }
    });
  }

  const records = [];
  for (const candidate of ordered) {
    const normalized = details.get(candidate.number) ?? null;
    const detailFailed = Boolean(normalized?.error);
    if (detailFailed) detailFailures += 1;

    const inGitRange = Boolean(candidate.git);
    const row = candidate.row ? normalizePull(candidate.row) : null;
    const githubSha = (detailFailed ? null : normalized?.mergeCommitSha) ?? row?.mergeCommitSha ?? null;
    /*
      The merge SHA is the only authority for membership.

      Offline there is nothing else, so the commit read out of `base..head` is
      used. Online, a number that merely appears in a git subject is never a
      substitute: if GitHub reports no merge SHA, or one outside the window,
      the pull request is rejected or kept as an explicit uncertainty — never
      promoted to "verified".
    */
    const mergeCommitSha = githubSha ?? (github ? null : (candidate.git?.sha ?? null));
    const membership = analyzeMembership({ git, sha: mergeCommitSha, base: baseSha, head: headSha, range });
    const verified = membership.verdict === "in";
    const title = (detailFailed ? null : normalized?.title) || row?.title || candidate.git?.subject || "";

    // Without a GitHub title the merge subject is boilerplate, but the branch
    // name still carries the conventional type, so an offline run stays readable.
    const recordType =
      typeOf(title) !== "none" ? typeOf(title) : typeFromBranch(branchOfMergeSubject(candidate.git?.subject ?? ""));

    if (detailFailed) {
      uncertainties.push(`#${candidate.number}: GitHub detail fetch failed (${normalized.error}); title from git only.`);
    }
    if (!verified) {
      const conflict = inGitRange && membership.verdict !== "in";
      if (conflict) {
        conflicts.push({ number: candidate.number, reason: membership.reason });
        uncertainties.push(
          `#${candidate.number}: the number appears in the git range but ${membership.reason}; excluded, not trusted.`,
        );
      }
      if (membership.verdict === "unknown") {
        records.push({
          number: candidate.number,
          title,
          subject: candidate.git?.subject ?? null,
          mergeSha: mergeCommitSha,
          mergeShape: mergeShapeOf({ gitShape: candidate.git?.shape, normalized, inGitRange }),
          verified: false,
          membership: membership.verdict,
          membershipReason: membership.reason,
          type: recordType,
          hint: hintOf(recordType, title),
          note: `${membership.reason}; kept as an explicit uncertainty`,
          ...(detailFailed ? { error: normalized.error } : {}),
        });
        uncertainties.push(`#${candidate.number}: ${membership.reason}; membership could not be proven.`);
        continue;
      }
      filtered.push({
        number: candidate.number,
        title,
        mergeSha: mergeCommitSha,
        reason: membership.reason,
        source: inGitRange ? "git" : "github",
        conflict,
      });
      continue;
    }

    const evidence = readCommitEvidence({ git, sha: mergeCommitSha, maxFiles });
    const mergedAt = (detailFailed ? null : normalized?.mergedAt) ?? row?.mergedAt ?? null;
    const files = evidence.files;
    const record = {
      number: candidate.number,
      title,
      subject: candidate.git?.subject ?? null,
      author: (detailFailed ? null : normalized?.author) ?? row?.author ?? null,
      labels: (detailFailed ? [] : normalized?.labels) ?? row?.labels ?? [],
      mergedAt,
      url: (detailFailed ? null : normalized?.url) ?? row?.url ?? null,
      mergeSha: mergeCommitSha,
      mergeShape: mergeShapeOf({ gitShape: candidate.git?.shape, normalized, inGitRange }),
      inGitRange,
      membership: membership.verdict,
      verified,
      additions: evidence.additions || null,
      deletions: evidence.deletions || null,
      changedFiles: files.length || (detailFailed ? null : normalized?.changedFiles) || null,
      files: files.map((file) => file.path),
      diff: {
        source: evidence.source,
        additions: evidence.additions,
        deletions: evidence.deletions,
        truncated: evidence.truncated,
        files,
        hunks: evidence.hunks,
        ...(evidence.error ? { error: evidence.error } : {}),
      },
      areas: areasOf(files),
      type: recordType,
      hint: hintOf(recordType, title),
      body: (detailFailed ? "" : normalized?.body) ?? "",
      nested: candidate.git?.nested?.length ? candidate.git.nested.length : 0,
    };

    if (detailFailed) {
      record.error = normalized.error;
      record.body = "";
    }
    if (evidence.source === "none") {
      uncertainties.push(`#${candidate.number}: no diff evidence available (${evidence.error}); claims cannot be proven.`);
    }
    if (evidence.truncated) {
      record.diff.truncated = true;
      uncertainties.push(`#${candidate.number}: diff truncated to ${maxFiles} files.`);
    }
    records.push(record);
  }

  records.sort((a, b) => b.number - a.number);

  if (fromGit.commits === 0) {
    uncertainties.push("The window contains no commits; check the base tag.");
  }

  const status = computeStatus({
    mode,
    githubFailed,
    discovery,
    records,
    detailFailures,
    conflicts: conflicts.length,
  });
  const auditVerified = status === STATUS.COMPLETE && records.every((record) => record.verified);


  return {
    schema: SCHEMA,
    window: {
      tag,
      base: baseSha,
      baseDate,
      head,
      headSha,
      headDate,
      repoRoot,
      repo,
      source: mode,
    },
    status,
    verified: auditVerified,
    sources: {
      git: {
        commits: fromGit.commits,
        numbered: fromGit.prs.length,
        withoutNumber: fromGit.numberless.length,
        nested: fromGit.prs.reduce((total, record) => total + record.nested.length, 0),
      },
      github: github
        ? {
            pages: discovery?.pageCount ?? 0,
            listed: discovery?.items.length ?? 0,
            exhausted: Boolean(discovery?.exhausted),
            stopReason: discovery?.stopReason ?? (githubFailed ? "failed" : "not-run"),
            fetched: details.size - detailFailures,
            failed: detailFailures,
            error: githubFailed,
            conflicts: conflicts.length,
          }
        : null,
    },
    uncertainties,
    filtered,
    count: records.length,
    prs: records,
  };
}

/* ------------------------------------------------------------------ render */

export function statusLine(data) {
  if (data.status === STATUS.COMPLETE && data.verified) {
    return `**Status: complete · verified** — every pull request below is proven to be in \`${short(data.window.base)}..${short(data.window.headSha)}\`.`;
  }
  if (data.status === STATUS.COMPLETE) {
    return "**Status: complete · not verified** — the list is complete but some membership could not be proven; do not quote it as an audit.";
  }
  if (data.status === STATUS.PARTIAL) {
    return "**Status: partial · not verified** — the list may be missing pull requests. Do not claim completeness; read the uncertainties below.";
  }
  return "**Status: offline · not verified** — git only. Pull requests merged by fast-forward have no number in git and are missing.";
}

export function renderHarvestMd(data) {
  const { window, sources, uncertainties, filtered, prs } = data;
  const counts = new Map();
  for (const record of prs) counts.set(record.hint, (counts.get(record.hint) ?? 0) + 1);
  const hintLine = [...counts.entries()].map(([hint, count]) => `${hint}: ${count}`).join(" · ") || "none";

  const rows = prs.map(
    (record) =>
      `| ${[
        `#${record.number}`,
        record.hint,
        record.type,
        record.areas?.[0] ?? "-",
        String(record.title ?? record.subject ?? "").replace(/\|/g, "\\|"),
        record.author ?? "-",
        record.changedFiles ?? "-",
        record.mergeShape,
        record.verified ? "yes" : "NO",
      ].join(" | ")} |`,
  );

  const lines = [
    `# Harvest — \`${window.tag}\` (${window.baseDate}) → \`${window.head}\` (${short(window.headSha)}, ${window.headDate})`,
    "",
    statusLine(data),
    "",
    `${prs.length} pull requests in the window. These counts are computed for this run; they are not a target and not a fixed budget.`,
    "",
    `Sources: git range ${sources.git.commits} commits (${sources.git.numbered} with a number, ${sources.git.withoutNumber} without, ${sources.git.nested} nested duplicates).`,
  ];

  if (sources.github) {
    lines.push(
      `GitHub: ${sources.github.pages} page(s), ${sources.github.listed} listed, ${sources.github.fetched} fetched, ${sources.github.failed} failed, conflicts ${sources.github.conflicts}, stop: ${sources.github.stopReason}.`,
    );
  } else {
    lines.push("GitHub: not used.");
  }

  lines.push("", `Hints: ${hintLine}`, "");

  if (uncertainties.length > 0) {
    lines.push("## Uncertainties", "", ...uncertainties.map((entry) => `- ${entry}`), "");
  } else {
    lines.push("## Uncertainties", "", "- none recorded", "");
  }

  if (filtered.length > 0) {
    lines.push(
      "## Excluded by membership (merge commit not in the window)",
      "",
      "| PR | reason | source |",
      "| --- | --- | --- |",
      ...filtered.map((entry) => `| #${entry.number} | ${entry.reason} | ${entry.source} |`),
      "",
    );
  }

  lines.push(
    "| PR | hint | type | area | title | author | files | merge shape | verified |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    "_The hint column is a reading order, not a verdict. Triage decides._",
    "",
  );
  return lines.join("\n");
}

/** Pretty summary for the terminal; the file is the record. */
export function summaryLines(data, outDir) {
  const lines = [
    `window   ${data.window.tag} (${short(data.window.base)}, ${data.window.baseDate}) -> ${data.window.head} (${short(data.window.headSha)})`,
    `status   ${data.status}${data.verified ? " (verified)" : " (NOT verified)"}`,
    `prs      ${data.count}`,
    `git      ${data.sources.git.commits} commits, ${data.sources.git.numbered} numbered, ${data.sources.git.withoutNumber} without`,
  ];
  if (data.sources.github) {
    lines.push(
      `github   ${data.sources.github.pages} pages, ${data.sources.github.fetched} fetched, ${data.sources.github.failed} failed, stop=${data.sources.github.stopReason}`,
    );
  }
  const counts = new Map();
  for (const record of data.prs) counts.set(record.hint, (counts.get(record.hint) ?? 0) + 1);
  lines.push(`hints    ${[...counts.entries()].map(([hint, count]) => `${hint}=${count}`).join(" ") || "none"}`);
  if (data.filtered.length > 0) lines.push(`filtered ${data.filtered.length} (merge commit outside the window)`);
  if (data.uncertainties.length > 0) lines.push(`doubt    ${data.uncertainties.length} (see harvest.md)`);
  if (outDir) {
    lines.push(`out      ${outDir}/prs.json`);
    lines.push(`out      ${outDir}/harvest.md`);
  }
  return lines;
}

/** `Merge pull request #2816 from acme/feat/composer-metrics` → `feat/composer-metrics`. */
export function branchOfMergeSubject(subject) {
  const match = /^Merge pull request #\d+ from [^/\s]+\/(.+)$/.exec(subject ?? "");
  return match ? match[1] : null;
}

const KNOWN_TYPES = /^(feat|fix|revert|refactor|perf|style|chore|docs|test|ci|build|release|deps)$/;

/**
 * Offline fallback: a merge subject carries no PR title, but GitHub's branch
 * naming convention still says what kind of change landed.
 */
export function typeFromBranch(branch) {
  const head = String(branch ?? "").split("/")[0].toLowerCase();
  return KNOWN_TYPES.test(head) ? head : "none";
}
