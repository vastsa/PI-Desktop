/*
  Offline fixtures for the harvest. No network, no real `gh`, no real repository:
  `buildHarvest` receives a scripted `git` and a scripted GitHub client, so every
  claim about pagination, membership and failure handling is exercised here.
*/

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  HarvestError,
  STATUS,
  analyzeMembership,
  branchOfMergeSubject,
  buildHarvest,
  classifySubject,
  collectFromGit,
  discoverMergedPrs,
  parseArgs,
  parseNumstat,
  parseRepoSlug,
  renderHarvestMd,
  resolveTag,
  summaryLines,
  typeFromBranch,
} from "../scripts/harvest-lib.mjs";

/* ------------------------------------------------------------- fake shell */

function gitExit(code) {
  const error = new Error(`git exited ${code}`);
  error.status = code;
  return error;
}

function fakeGit(state) {
  const ancestors = new Set((state.ancestors ?? []).map(([child, parent]) => `${child}>${parent}`));
  const calls = [];
  const git = (argv) => {
    calls.push(argv.join(" "));
    const [command, ...rest] = argv;
    switch (command) {
      case "rev-parse": {
        if (rest[0] === "--show-toplevel") return state.repoRoot ?? "/repo";
        if (rest[0] === "--is-shallow-repository") return state.shallow ? "true" : "false";
        if (rest[0] === "--verify") {
          const name = String(rest[1]).replace(/\^\{commit\}$/, "");
          const sha = state.tags?.[name];
          if (!sha) throw gitExit(128);
          return sha;
        }
        const sha = state.revs?.[rest[0]];
        if (!sha) throw gitExit(128);
        return sha;
      }
      case "rev-list": {
        return (state.range ?? []).join("\n");
      }
      case "log": {
        if (rest[0] === "-1") {
          const date = state.dates?.[rest[2]];
          if (!date) throw gitExit(128);
          return date;
        }
        const lines = state.log?.[rest[0]];
        if (!lines) throw gitExit(128);
        return lines.join("\n");
      }
      case "merge-base": {
        if (rest[0] !== "--is-ancestor") throw gitExit(129);
        if (ancestors.has(`${rest[1]}>${rest[2]}`)) return "";
        throw gitExit(1);
      }
      case "cat-file": {
        const sha = String(rest[1]).replace(/\^\{commit\}$/, "");
        if ((state.objects ?? []).includes(sha)) return "";
        throw gitExit(128);
      }
      case "show": {
        const sha = rest[rest.length - 1];
        const source = rest.includes("-U0") ? state.patch?.[sha] : state.numstat?.[sha];
        if (source === undefined) throw gitExit(128);
        return source;
      }
      case "remote":
        if (state.remotes?.origin) return state.remotes.origin;
        throw gitExit(2);
      case "tag":
        return Object.keys(state.tags ?? {}).join("\n");
      default:
        throw gitExit(129);
    }
  };
  git.calls = calls;
  return git;
}

function fakeGithub({ pages = [], pulls = {}, fail = [], listError = null }) {
  const calls = { pages: [], pulls: [] };
  return {
    calls,
    async listPulls({ page }) {
      calls.pages.push(page);
      if (listError) throw new Error(listError);
      return pages[page - 1] ?? [];
    },
    async fetchPull(number) {
      calls.pulls.push(number);
      if (fail.includes(number)) throw new Error(`gh api failed for #${number}`);
      if (!pulls[number]) throw new Error(`no fixture for #${number}`);
      return pulls[number];
    },
  };
}

/* --------------------------------------------------------------- fixtures */

const BASE = "base0001";
const HEAD = "head0009";
const BASE_TAG = "v0.25.0-beta.3";

function pull(number, extra = {}) {
  return {
    number,
    title: `feat(composer): change ${number}`,
    user: { login: "alice" },
    labels: [{ name: "feature" }],
    merged_at: "2026-01-10T10:00:00Z",
    html_url: `https://github.com/acme/pi/pull/${number}`,
    body: `body of ${number}`,
    changed_files: 1,
    ...extra,
  };
}

function row(number, mergeSha, extra = {}) {
  return { number, merged_at: "2026-01-10T10:00:00Z", merge_commit_sha: mergeSha, updated_at: "2026-01-10T10:00:00Z", ...extra };
}

function repoState(overrides = {}) {
  return {
    repoRoot: "/repo",
    remotes: { origin: "https://github.com/acme/pi.git" },
    tags: { [BASE_TAG]: BASE },
    revs: { HEAD: HEAD },
    dates: { [BASE]: "2026-01-01T00:00:00+00:00", [HEAD]: "2026-01-20T00:00:00+00:00" },
    log: {
      [`${BASE}..${HEAD}`]: [
        "mrg00001\u001fMerge pull request #2816 from acme/feat-composer",
        "sq000001\u001ffix(desktop): keep composer state (#2817)",
        "ff000001\u001ffeat(desktop): fast-forwarded preference",
        "nst00001\u001fMerge pull request #2816 from acme/feat-composer-nested",
      ],
    },
    ancestors: [
      ["mrg00001", HEAD],
      ["sq000001", HEAD],
      ["ff000001", HEAD],
      ["nst00001", "mrg00001"],
      ["old00001", HEAD],
      ["old00001", BASE],
      [BASE, HEAD],
      ["far00001", "sidebranch1"],
    ],
    objects: ["mrg00001", "sq000001", "ff000001", "nst00001", "old00001", "far00001", BASE, HEAD],
    range: ["mrg00001", "sq000001", "ff000001", "nst00001"],
    numstat: {
      mrg00001: "10\t2\tapps/desktop/src/features/composer/Composer.tsx\n",
      sq000001: "3\t1\tapps/desktop/src/features/composer/composer.ts\n",
      ff000001: "5\t0\tapps/desktop/src/features/settings/settings.ts\n",
    },
    patch: {
      mrg00001:
        "diff --git a/apps/desktop/src/features/composer/Composer.tsx b/apps/desktop/src/features/composer/Composer.tsx\n--- a/apps/desktop/src/features/composer/Composer.tsx\n+++ b/apps/desktop/src/features/composer/Composer.tsx\n@@ -40,0 +41,12 @@\n",
      sq000001:
        "diff --git a/apps/desktop/src/features/composer/composer.ts b/apps/desktop/src/features/composer/composer.ts\n--- a/apps/desktop/src/features/composer/composer.ts\n+++ b/apps/desktop/src/features/composer/composer.ts\n@@ -8,0 +9,3 @@\n",
      ff000001:
        "diff --git a/apps/desktop/src/features/settings/settings.ts b/apps/desktop/src/features/settings/settings.ts\n--- a/apps/desktop/src/features/settings/settings.ts\n+++ b/apps/desktop/src/features/settings/settings.ts\n@@ -3,0 +4,5 @@\n",
    },
    ...overrides,
  };
}

function windowGithub() {
  return fakeGithub({
    pages: [
      [row(2816, "mrg00001"), row(2817, "sq000001")],
      [row(2818, "ff000001", { head_sha: "ff000001" }), row(2700, "far00001")],
      [row(2701, "old00001")],
    ],
    pulls: {
      2816: pull(2816, { merge_commit_sha: "mrg00001" }),
      2817: pull(2817, { merge_commit_sha: "sq000001", title: "fix(desktop): keep composer state (#2817)" }),
      2818: pull(2818, {
        merge_commit_sha: "ff000001",
        head: { sha: "ff000001" },
        title: "feat(settings): new default for the interface density",
      }),
      2700: pull(2700, { merge_commit_sha: "far00001" }),
      2701: pull(2701, { merge_commit_sha: "old00001" }),
    },
  });
}

async function harvest({ state = repoState(), github = windowGithub(), options = {}, base = BASE_TAG, head = "HEAD" } = {}) {
  const git = fakeGit(state);
  return {
    git,
    github,
    data: await buildHarvest({
      base,
      head,
      deps: { git, github },
      options: { perPage: 2, maxPages: 10, sinceMarginHours: 48, ...options },
    }),
  };
}

/* ---------------------------------------------------------------- parsing */

describe("harvest subject parsing", () => {
  it("recognises both merge shapes and ignores numberless commits", () => {
    assert.deepEqual(classifySubject("Merge pull request #2816 from acme/x"), {
      number: 2816,
      shape: "merge-commit",
    });
    assert.deepEqual(classifySubject("feat(desktop): something (#2817)"), { number: 2817, shape: "squash" });
    assert.deepEqual(classifySubject("Merge remote-tracking branch 'origin/main' into x"), {
      number: null,
      shape: "none",
    });
    assert.deepEqual(classifySubject("feat: fast-forwarded, no number"), { number: null, shape: "none" });
  });

  it("dedupes a number that also appears in a nested merge", () => {
    const git = fakeGit(repoState());
    const collected = collectFromGit({ git, base: BASE, head: HEAD });
    assert.equal(collected.prs.length, 2);
    assert.equal(collected.commits, 4);
    assert.equal(collected.numberless.length, 1);
    const nested = collected.prs.find((entry) => entry.number === 2816);
    assert.equal(nested.nested.length, 1, "the nested merge is attached, not a second row");
  });
});

describe("numstat", () => {
  it("sums additions and deletions and tolerates binary files", () => {
    const parsed = parseNumstat("10\t2\ta.ts\n-\t-\timage.png\n\n");
    assert.equal(parsed.additions, 10);
    assert.equal(parsed.deletions, 2);
    assert.deepEqual(
      parsed.files.map((file) => file.path),
      ["a.ts", "image.png"],
    );
  });

  it("falls back to the branch prefix when there is no PR title", () => {
    assert.equal(branchOfMergeSubject("Merge pull request #2854 from acme/chore/triage"), "chore/triage");
    assert.equal(branchOfMergeSubject("fix(composer): something (#2852)"), null);
    assert.equal(typeFromBranch("chore/triage"), "chore");
    assert.equal(typeFromBranch("feat/composer-metrics"), "feat");
    assert.equal(typeFromBranch("vastsa-patch-1"), "none");
    assert.equal(typeFromBranch(null), "none");
  });
});

describe("arguments and remotes", () => {
  it("defaults to HEAD and requires --base", () => {
    const options = parseArgs(["--base", "0.25.0-beta.3"]);
    assert.equal(options.head, "HEAD");
    assert.equal(options.gh, true);
    assert.equal(options.requireVerified, false);
    assert.throws(() => parseArgs([]), HarvestError);
    assert.throws(() => parseArgs(["--base", "x", "--nope"]), /unknown argument/);
  });

  it("accepts --no-gh and numeric flags", () => {
    const options = parseArgs(["--base", "v1", "--no-gh", "--max-pages", "3", "--concurrency", "2"]);
    assert.equal(options.gh, false);
    assert.equal(options.maxPages, 3);
    assert.equal(options.concurrency, 2);
    assert.throws(() => parseArgs(["--base", "v1", "--per-page", "0"]), HarvestError);
  });

  it("parses the origin remote", () => {
    assert.equal(parseRepoSlug("https://github.com/acme/pi.git"), "acme/pi");
    assert.equal(parseRepoSlug("https://github.com/acme/pi"), "acme/pi");
    assert.equal(parseRepoSlug("git@github.com:acme/pi.git"), "acme/pi");
    assert.equal(parseRepoSlug("git@gitlab.com:acme/pi.git"), "acme/pi");
    assert.equal(parseRepoSlug(""), null);
  });

  it("resolves a tag with or without the v prefix", () => {
    const git = fakeGit(repoState());
    assert.deepEqual(resolveTag({ git, name: "0.25.0-beta.3" }), { tag: BASE_TAG, sha: BASE });
    assert.deepEqual(resolveTag({ git, name: BASE_TAG }), { tag: BASE_TAG, sha: BASE });
    assert.throws(() => resolveTag({ git, name: "v9.9.9" }), (error) => error.code === "no-tag");
  });
});

/* -------------------------------------------------------------- membership */

describe("membership", () => {
  it("in / out / unknown are decided by ancestry, never by date", () => {
    const git = fakeGit(repoState());
    assert.equal(analyzeMembership({ git, sha: "mrg00001", base: BASE, head: HEAD }).verdict, "in");
    assert.equal(analyzeMembership({ git, sha: "far00001", base: BASE, head: HEAD }).verdict, "out");
    assert.equal(analyzeMembership({ git, sha: "old00001", base: BASE, head: HEAD }).verdict, "out");
    assert.match(analyzeMembership({ git, sha: "old00001", base: BASE, head: HEAD }).reason, /already contained/);
    assert.equal(analyzeMembership({ git, sha: "ghost001", base: BASE, head: HEAD }).verdict, "unknown");
    assert.equal(analyzeMembership({ git, sha: null, base: BASE, head: HEAD }).verdict, "unknown");
  });

  it("uses the precomputed range set when one is supplied", () => {
    const git = fakeGit(repoState());
    const range = new Set(["mrg00001"]);
    assert.equal(analyzeMembership({ git, sha: "mrg00001", base: BASE, head: HEAD, range }).verdict, "in");
    const out = analyzeMembership({ git, sha: "far00001", base: BASE, head: HEAD, range });
    assert.equal(out.verdict, "out");
    assert.match(out.reason, /not in /);
    // A commit missing locally is unknown, not out, so a shallow clone cannot
    // silently drop it.
    assert.equal(analyzeMembership({ git, sha: "ghost001", base: BASE, head: HEAD, range: null }).verdict, "unknown");
  });
});

/* --------------------------------------------------------------- pagination */

describe("GitHub pagination", () => {
  it("pages until a short page and reports exhaustion", async () => {
    const github = windowGithub();
    const discovery = await discoverMergedPrs({ github, maxPages: 10, perPage: 2 });
    assert.equal(discovery.exhausted, true);
    assert.equal(discovery.stopReason, "last-page");
    assert.equal(discovery.pageCount, 3);
    assert.deepEqual(
      discovery.items.map((item) => item.number),
      [2816, 2817, 2818, 2700, 2701],
    );
  });

  it("does not stop early for an old topic that was merged into this window", async () => {
    // #1990 was opened long ago: its `updated_at` is far older than the base
    // commit, yet its merge commit is in base..head. Recency must not decide
    // exhaustion, so the last page has to be read.
    const github = fakeGithub({
      pages: [
        [row(3000, "mrg00001"), row(2999, "mrg00001")],
        [row(1990, "mrg00001", { updated_at: "2024-01-01T00:00:00Z" })],
      ],
    });
    const discovery = await discoverMergedPrs({ github, maxPages: 10, perPage: 2 });
    assert.equal(discovery.exhausted, true);
    assert.equal(discovery.stopReason, "last-page");
    assert.equal(discovery.pageCount, 2);
    assert.ok(discovery.items.some((item) => item.number === 1990), "the old topic is collected");
  });

  it("hitting the page cap is an incomplete listing, not a silent truncation", async () => {
    const github = fakeGithub({
      pages: [[row(3000, "mrg00001"), row(2999, "mrg00001")], [row(2998, "mrg00001"), row(2997, "mrg00001")]],
    });
    const discovery = await discoverMergedPrs({ github, maxPages: 2, perPage: 2 });
    assert.equal(discovery.exhausted, false);
    assert.equal(discovery.stopReason, "max-pages");
  });
});

/* ------------------------------------------------------------ full harvest */

describe("buildHarvest — complete window", () => {
  it("includes git numbers, finds fast-forward PRs, and filters by merge commit", async () => {
    const { data } = await harvest();
    assert.equal(data.status, STATUS.COMPLETE);
    assert.equal(data.verified, true);
    assert.deepEqual(
      data.prs.map((pr) => pr.number),
      [2818, 2817, 2816],
    );

    const fastForward = data.prs.find((pr) => pr.number === 2818);
    assert.equal(fastForward.inGitRange, false);
    assert.equal(fastForward.mergeShape, "fast-forward");
    assert.equal(fastForward.verified, true);
    assert.equal(fastForward.membership, "in");

    const squash = data.prs.find((pr) => pr.number === 2817);
    assert.equal(squash.mergeShape, "squash");
    assert.equal(squash.type, "fix");

    assert.deepEqual(
      data.filtered.map((entry) => entry.number),
      [2701, 2700],
    );
    assert.match(data.filtered.find((entry) => entry.number === 2700).reason, /not in /);
    assert.match(data.filtered.find((entry) => entry.number === 2701).reason, /not in /);
    assert.equal(data.sources.github.exhausted, true);
    assert.equal(data.sources.github.failed, 0);
    assert.equal(data.sources.git.numbered, 2);
    assert.equal(data.sources.git.withoutNumber, 1);
    assert.equal(data.sources.git.nested, 1);
    assert.deepEqual(data.uncertainties, []);
  });

  it("attaches real diff/file evidence from the merge commit", async () => {
    const { data } = await harvest();
    const pr = data.prs.find((entry) => entry.number === 2816);
    assert.equal(pr.additions, 10);
    assert.equal(pr.deletions, 2);
    assert.deepEqual(pr.files, ["apps/desktop/src/features/composer/Composer.tsx"]);
    assert.equal(pr.diff.source, "git");
    assert.deepEqual(pr.areas, ["feature:composer"]);
    assert.deepEqual(pr.diff.hunks, [
      { path: "apps/desktop/src/features/composer/Composer.tsx", start: 41, end: 52 },
    ]);
  });
});

describe("buildHarvest — failures fail closed", () => {
  it("marks the run partial when the page cap is hit", async () => {
    const { data } = await harvest({ options: { maxPages: 1 } });
    assert.equal(data.status, STATUS.PARTIAL);
    assert.equal(data.verified, false);
    assert.ok(data.uncertainties.some((entry) => /--max-pages 1/.test(entry)));
  });

  it("marks the run partial when a detail fetch fails, but keeps the row", async () => {
    const github = fakeGithub({
      pages: [[row(2816, "mrg00001")]],
      pulls: { 2816: pull(2816, { merge_commit_sha: "mrg00001" }) },
      fail: [2817],
    });
    const { data } = await harvest({ github, options: { perPage: 5 } });
    assert.equal(data.status, STATUS.PARTIAL);
    assert.equal(data.verified, false);
    assert.equal(data.prs.length, 2);
    const failed = data.prs.find((pr) => pr.number === 2817);
    assert.ok(failed.error);
    assert.match(failed.title, /#2817/);
    assert.ok(data.uncertainties.some((entry) => /detail fetch failed/.test(entry)));
  });

  it("keeps a PR whose membership cannot be proven, unverified, and says so", async () => {
    // A shallow clone has no complete range set, so membership falls back to
    // per-commit checks; a commit that is not present locally stays unknown.
    const github = fakeGithub({
      pages: [[row(2816, "mrg00001")], [row(2900, "ghost001")], []],
      pulls: { 2816: pull(2816, { merge_commit_sha: "mrg00001" }), 2900: pull(2900, { merge_commit_sha: "ghost001" }) },
    });
    const { data } = await harvest({ github, state: repoState({ shallow: true }), options: { perPage: 1 } });
    assert.equal(data.status, STATUS.PARTIAL);
    const ghost = data.prs.find((pr) => pr.number === 2900);
    assert.equal(ghost.verified, false);
    assert.equal(ghost.membership, "unknown");
    assert.ok(data.uncertainties.some((entry) => /#2900/.test(entry)));
  });

  it("degrades to offline when --no-gh is used", async () => {
    const git = fakeGit(repoState());
    const data = await buildHarvest({
      base: BASE_TAG,
      deps: { git, github: null },
      options: { perPage: 2 },
    });
    assert.equal(data.status, STATUS.OFFLINE);
    assert.equal(data.verified, false);
    assert.equal(data.sources.github, null);
    assert.ok(data.uncertainties.some((entry) => /fast-forward/.test(entry)));
    assert.ok(data.prs.every((pr) => pr.inGitRange));
  });

  it("degrades to offline when the listing throws", async () => {
    const github = fakeGithub({ listError: "HTTP 502" });
    const { data } = await harvest({ github, options: { perPage: 5 } });
    assert.equal(data.status, STATUS.OFFLINE);
    assert.match(data.sources.github.error, /502/);
    assert.ok(data.uncertainties.some((entry) => /GitHub listing failed/.test(entry)));
  });

  it("never lets a git subject outrank an out-of-range merge SHA", async () => {
    // #2817 is in the range as a squash subject, but GitHub says its merge
    // commit landed on a branch that never reached head. The subject must not
    // rescue it: exclude it, record the conflict, and drop the run to partial.
    const github = fakeGithub({
      pages: [[row(2816, "mrg00001")]],
      pulls: {
        2816: pull(2816, { merge_commit_sha: "mrg00001" }),
        2817: pull(2817, { merge_commit_sha: "far00001" }),
      },
    });
    const { data } = await harvest({ github, options: { perPage: 5 } });
    assert.equal(data.status, STATUS.PARTIAL);
    assert.equal(data.verified, false);
    assert.ok(!data.prs.some((pr) => pr.number === 2817), "#2817 is not in the window");
    const excluded = data.filtered.find((entry) => entry.number === 2817);
    assert.equal(excluded.conflict, true);
    assert.match(excluded.reason, /not in /);
    assert.ok(data.uncertainties.some((entry) => /#2817.*not trusted/.test(entry)));
    assert.equal(data.sources.github.conflicts, 1);
  });

  it("treats a missing merge SHA online as unverified, not as a git-range hit", async () => {
    const github = fakeGithub({
      pages: [[row(2816, "mrg00001")]],
      pulls: {
        2816: pull(2816, { merge_commit_sha: "mrg00001" }),
        2817: pull(2817, { merge_commit_sha: null }),
      },
    });
    const { data } = await harvest({ github, options: { perPage: 5 } });
    assert.equal(data.status, STATUS.PARTIAL);
    const kept = data.prs.find((pr) => pr.number === 2817);
    assert.equal(kept.verified, false);
    assert.equal(kept.membership, "unknown");
    assert.match(kept.membershipReason, /no merge commit/);
  });

  it("refuses a base that is not an ancestor of head", async () => {
    const state = repoState({ ancestors: [["mrg00001", HEAD]] });
    await assert.rejects(
      () =>
        buildHarvest({
          base: BASE_TAG,
          deps: { git: fakeGit(state), github: null },
          options: { perPage: 2 },
        }),
      (error) => error.code === "wrong-window",
    );
  });
});

/* ------------------------------------------------------------------ render */

describe("harvest.md", () => {
  it("states the status and lists every PR exactly once", async () => {
    const { data } = await harvest();
    const md = renderHarvestMd(data);
    assert.match(md, /Status: complete · verified/);
    assert.match(md, /3 pull requests in the window/);
    for (const number of [2816, 2817, 2818]) {
      const rows = md.split("\n").filter((line) => line.startsWith(`| #${number} |`));
      assert.equal(rows.length, 1, `#${number} has exactly one table row`);
    }
    assert.ok(md.includes("| #2700 |"), "filtered PRs are listed with their reason");
  });

  it("does not claim completeness for a partial run", async () => {
    const { data } = await harvest({ options: { maxPages: 1 } });
    const md = renderHarvestMd(data);
    assert.match(md, /Status: partial · not verified/);
    assert.doesNotMatch(md, /Status: complete/);
  });

  it("carries no stale fixed totals", async () => {
    const { data } = await harvest();
    const md = renderHarvestMd(data);
    for (const stale of ["150+", "~70", "~330", "six to eight", "four to eight"]) {
      assert.ok(!md.includes(stale), `harvest.md must not contain "${stale}"`);
    }
    const lines = summaryLines(data, "/tmp/out");
    assert.ok(lines.some((line) => /^status   complete \(verified\)/.test(line)));
  });
});
