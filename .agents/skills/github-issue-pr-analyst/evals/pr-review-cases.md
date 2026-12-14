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
