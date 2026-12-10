# Harvest — proving the window is complete

The one unrecoverable mistake in this workflow is missing a feature. A card can
be rewritten; a release that silently drops the thing users were waiting for
cannot. So the harvest is exhaustive by construction, and honest about what it
could not prove.

## Two sources, one authority

```bash
node .agents/skills/release-update-cards/scripts/harvest.mjs --base <tag> [--head <rev>] [--out <dir>] [--no-gh] [--require-verified]
```

| Source | Supplies | Authority |
| --- | --- | --- |
| `git` | the commit list of `base..head`, PR numbers in subjects, each merge commit's diff and hunks | **membership** |
| `gh` | every closed pull request, paginated to exhaustion; title, author, labels, body, URL | discovery and enrichment |

Membership is decided by one question, asked of the merge commit only:

> Is `<merge_sha>` contained in `base..head`?

`harvest.mjs` reads `git rev-list base..head` once into a set and answers from
it, so a listed pull request that is old or never landed costs a set lookup, not
three `git` processes. A number that merely appears inside a subject — a squash
line, a nested `Merge pull request #N` inside another branch — is **not**
evidence that the pull request landed. Online, the GitHub merge SHA wins: if it
is missing or outside the window, the pull request is excluded and the
contradiction is recorded (`sources.github.conflicts`, an uncertainty, and a row
under "Excluded by membership"). It never becomes `verified`.

If the clone is shallow, `git rev-list` cannot prove the range, so membership
falls back to per-commit ancestry checks and an object that is not present
locally stays `unknown` instead of being silently dropped.

## Pagination

Closed pull requests are read newest-activity first, 100 per page, until a page
comes back short. Only a short page proves the listing is exhausted.

Recency never stops the walk. An old pull request — opened months ago, merged
into a topic branch that lands inside this window — has a very old `updated_at`,
and a date cutoff would silently lose it. If `--max-pages` is reached first, the
run is `partial` and says so; it is never quietly truncated.

## Status, and what "verified" means

`prs.json` and `harvest.md` carry one of:

| status | meaning |
| --- | --- |
| `complete` | the listing reached its last page, every candidate was fetched, every kept merge SHA is in `base..head` |
| `partial` | the listing hit `--max-pages`, a detail fetch failed, a merge SHA could not be proven, or two sources disagreed |
| `offline` | `--no-gh`, no `gh`, no GitHub origin, or the listing failed outright |

`verified` is `true` only for `complete`. It is the only state in which the list
may be quoted as an audit. `--require-verified` turns anything else into exit
code `3`; without it the run still writes its files, prints every uncertainty on
stderr, and leaves the audit trail intact.

## Reading the output

`prs.json` (schema 2):

```ts
{
  window: { tag, base, baseDate, head, headSha, headDate, repoRoot, repo, source },
  status, verified,
  sources: { git: { commits, numbered, withoutNumber, nested },
             github: { pages, listed, exhausted, stopReason, fetched, failed, conflicts, error } | null },
  uncertainties: string[],
  filtered: [{ number, title, mergeSha, reason, source, conflict }],
  count,
  prs: [{
    number, title, subject, author, labels, mergedAt, url,
    mergeSha, mergeShape, inGitRange, membership, verified,
    additions, deletions, changedFiles, files[],
    diff: { source, additions, deletions, truncated, hunks: [{ path, start, end }] },
    areas[], type, hint, body
  }]
}
```

`hunks` are the added/rewritten line ranges of the merge commit against its
first parent. They exist so selection can prove a claim points at a line the
pull request actually changed — see `selection.md`.

`harvest.md` is the same list as one table plus the status line, the sources,
the uncertainties, and the excluded PRs with their reasons.

`hint` is **a reading order, not a verdict**:

| hint | meaning | what it usually is |
| --- | --- | --- |
| `feature?` | `feat:`/`feature:`, or an `add/introduce/support/new` verb | the candidate pool |
| `maybe` | `perf:`, `style:` | usually OUT unless the user perceives it |
| `likely-out` | `fix:`, `refactor:`, `revert:` | OUT; occasionally a `fix` hides a behavior change |
| `out` | `chore:`, `docs:`, `test:`, `ci:`, `build:`, `release:`, `deps:` | OUT |
| `unknown` | no prefix | read the diff |

Offline, the merge subject is boilerplate (`Merge pull request #2854 from …`),
so `type` falls back to the branch prefix (`chore/…`, `feat/…`). That keeps a
git-only run readable instead of marking everything `unknown`.

## Verifying completeness

1. **Read the status line.** `partial` or `offline` means the list may be
   missing pull requests; do not answer "did you check everything" from it.
2. **Read the uncertainties.** Each one names a PR number or a source and the
   reason it is in doubt.
3. **Count against the previous cycle.** A window whose commit count looks far
   too small usually means the wrong base tag. The counts printed in
   `harvest.md` are computed for that run; there is no fixed expected number.
4. **Spot-check a suspicious row.** A PR with hundreds of files and an `out`
   hint is worth a title-only read; large PRs are where a feature hides behind
   a chore.

Cross-checking against GitHub by hand is no longer part of the procedure: the
paginated listing *is* the cross-check, and the membership set is what stops it
from over-reporting.

## When `gh` is unavailable

`--no-gh` still produces every PR number and commit that git can see, with real
diff and hunk evidence. What it cannot see is a pull request merged by
fast-forward or pushed straight onto the branch: no number appears in any
subject. The run is therefore `offline`, never verified, and the uncertainty
says exactly that. Triage can still work from subjects and the branch prefix.

`gh` failures never abort the run: a failed listing degrades to `offline`, a
failed detail fetch keeps the row with `error` set, and both end up in
`uncertainties`.

## Traps

- **A tag on the wrong branch.** `git log -1 --format='%cI %d' <tag>` shows what
  the tag points at; beta tags sit on `main`. The script also refuses a base
  that is not an ancestor of head (`wrong-window`).
- **An old topic merged now.** Its `updated_at` is ancient; only the merge SHA
  decides, which is why the walk does not stop on date.
- **Nested merges.** `Merge pull request #2730 …` can appear twice; the first
  sighting is the landed merge commit and the rest are attached as `nested`.
- **Shallow clones.** No range set, so membership is per-commit and an object
  that is not present is reported as unknown, not as out of range.
