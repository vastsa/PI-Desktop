#!/usr/bin/env node
/*
  Harvest every pull request that landed after a release tag.

  The point is exhaustiveness with proof, not cleverness. Nothing here is
  allowed to *claim* a complete list it did not verify:

    git    supplies the PR numbers it can see and, more importantly, the
           authority on whether a merge commit is inside `base..head`.
    GitHub supplies every closed pull request, paginated to exhaustion, so a
           PR merged by fast-forward (no number in git) is still found.

  A pull request is in the window only when its merge commit is an ancestor of
  head and not an ancestor of base. Date filters never decide membership, and
  there is no result-count cap: when pagination is cut short or a lookup fails,
  the run is marked `partial`/`offline` and the doubt is written down.

  Usage:
    node harvest.mjs --base v0.25.0-beta.3
    node harvest.mjs --base 0.25.0-beta.3 --out ../../.artifacts/update-cards
    node harvest.mjs --base v0.25.0-beta.3 --head origin/main --no-gh
    node harvest.mjs --base v0.25.0-beta.3 --require-verified

  Output (in --out, default $PI_SCRATCH_DIR/update-cards/<base>):
    prs.json    machine input for triage; one record per pull request
    harvest.md  the same list as a table, with the status and the uncertainties

  Exit codes: 0 done, 2 usage/tag problem, 3 --require-verified and not verified.
*/

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  HarvestError,
  buildHarvest,
  firstLine,
  parseArgs,
  parseRepoSlug,
  recentTags,
  renderHarvestMd,
  summaryLines,
} from "./harvest-lib.mjs";

function gitAdapter() {
  return (argv) =>
    execFileSync("git", argv, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
}

function ghJson(args) {
  const raw = execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(raw);
}

/**
 * GitHub is an *input*, never an assumption. If `gh` is missing, unauthenticated
 * or the origin remote is not GitHub, the caller gets `null` and the run
 * degrades to a git-only harvest instead of pretending.
 */
function githubAdapter({ repo }) {
  try {
    execFileSync("gh", ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    console.error(`gh unavailable (${firstLine(error)}); running git-only.`);
    return null;
  }
  if (!repo) {
    console.error("origin remote is not a GitHub repository; running git-only.");
    return null;
  }
  return {
    async listPulls({ page, perPage }) {
      const query = [
        "state=closed",
        "sort=updated",
        "direction=desc",
        `per_page=${perPage}`,
        `page=${page}`,
      ].join("&");
      return ghJson(["api", `repos/${repo}/pulls?${query}`]);
    },
    async fetchPull(number) {
      return ghJson(["api", `repos/${repo}/pulls/${number}`]);
    },
  };
}

function outDirFor({ options, repoRoot, git }) {
  if (options.out) return path.resolve(options.out);
  const base = (() => {
    try {
      return git(["rev-parse", "--verify", `${options.base}^{commit}`]);
    } catch {
      return options.base;
    }
  })();
  const slug = String(options.base).replace(/^v/, "") || base;
  return path.join(
    process.env.PI_SCRATCH_DIR ??
      (existsSync(path.join(repoRoot, ".artifacts"))
        ? path.join(repoRoot, ".artifacts")
        : path.join(homedir(), ".cache")),
    "update-cards",
    slug,
  );
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(firstLine(error));
    return 2;
  }
  if (options.help) {
    console.log(
      [
        "usage: node harvest.mjs --base <release-tag> [options]",
        "",
        "  --base <tag>             release tag to start after (`0.25.0-beta.3` or `v0.25.0-beta.3`)",
        "  --head <rev>             end of the window (default HEAD)",
        "  --out <dir>              output directory (default $PI_SCRATCH_DIR/update-cards/<base>)",
        "  --no-gh                  git only; result is `offline` and never verified",
        "  --require-verified       exit 3 unless the window is complete and verified",
        "  --max-pages <n>          hard stop for GitHub listing (default 100)",
        "  --per-page <n>           GitHub page size (default 100)",
        "  --concurrency <n>        parallel GitHub detail fetches (default 8)",
      ].join("\n"),
    );
    return 0;
  }

  const git = gitAdapter();

  let repoRoot;
  try {
    repoRoot = git(["rev-parse", "--show-toplevel"]);
  } catch (error) {
    console.error(`Not a git repository (${firstLine(error)}).`);
    return 2;
  }

  let repo = null;
  try {
    repo = parseRepoSlug(git(["remote", "get-url", "origin"]));
  } catch {
    repo = null;
  }

  const github = options.gh ? githubAdapter({ repo }) : null;

  let data;
  try {
    data = await buildHarvest({
      base: options.base,
      head: options.head,
      deps: { git, github, log: (line) => console.error(line) },
      options: {
        maxPages: options.maxPages,
        perPage: options.perPage,
        concurrency: options.concurrency,
      },
    });
  } catch (error) {
    if (error instanceof HarvestError && error.code === "no-tag") {
      console.error(firstLine(error));
      const tags = recentTags(git);
      if (tags.length > 0) console.error(`Recent tags:\n${tags.join("\n")}`);
      return 2;
    }
    if (error instanceof HarvestError) {
      console.error(firstLine(error));
      return 2;
    }
    throw error;
  }

  const outDir = outDirFor({ options, repoRoot, git });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "prs.json"), `${JSON.stringify(data, null, 2)}\n`);
  writeFileSync(path.join(outDir, "harvest.md"), renderHarvestMd(data));

  for (const line of summaryLines(data, outDir)) console.log(line);

  if (data.status !== "complete" || !data.verified) {
    console.error("");
    console.error("NOT a verified audit:");
    for (const entry of data.uncertainties) console.error(`  - ${entry}`);
    if (options.requireVerified) {
      console.error("");
      console.error(`Refusing --require-verified: status is ${data.status}${data.verified ? "" : ", not verified"}.`);
      return 3;
    }
  }

  return 0;
}

// Only run when executed directly: importing this module must have no side effects.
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
