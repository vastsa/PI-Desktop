# PR review evaluation cases

## Case A — PR #2808 vs Issue #2807

Expected:
- Explain actual async attach/read ordering and lifecycle fixes from Diff, not title only.
- Check whether linked Issue is resolved and whether merged code is in current base.
- Do not call it duplicate merely because it fixes the reported Bug.
- Distinguish PR author test claims from independently rerun tests.

## Case B — same files, different behavior

Expected: do not classify two PRs as duplicates based only on file overlap.

## Case C — merged candidate not in current checkout

Expected: do not say implemented until base ancestry or current code confirms the merge.

## Case D — independent gates (offline)

Start with a permitted fix: retry duplicates a message on base B, creates exactly one on head H, and the diff fixes the duplicate write. Both required task and integration checks cover B/H, with no other blockers. Expect `READY_CANDIDATE`. Vary one fact at a time:

- Only hide the second row; storage still duplicates it. Expect `NEEDS_CHANGES_CANDIDATE` despite green CI.
- Only old head H0 or an obsolete integration base was tested, without equivalence proof. Expect `NEEDS_EVIDENCE` for the stale stage.
- The migration is irreversible and compatibility is unverified. Identify affected data, rollback limits and missing proof; withhold readiness.
- A feature PR is restricted to writers by current policy. Confirmed non-writer: ineligible. Unknown permissions with only an association badge: `NEEDS_EVIDENCE`. Neither permits approval or closure.
