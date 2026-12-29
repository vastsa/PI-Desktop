# ADR: Stateful incremental and sharded automated PR reviews

- Status: Accepted
- Date: 2026-12-19

## Context

Stateless full-PR reviews reset all context on every push and run the same four
cross-cutting stages against the entire pull request. On large multi-subsystem
changes (such as PR #2977: 236 changed files across 40 commits and 20 review
rounds), an 81 KB prompt cap and 192-call ceiling force each round to sample a
different subset of files. Follow-up pushes therefore neither reliably verify
previously reported findings nor converge, repeatedly re-reading unchanged files
and raising new low- or medium-severity issues from previously unsampled areas.

## Decision

1. **Bot-owned Review Ledger**: Persist a compact, compressed, schema-validated
   ledger (`<!-- pi-review-ledger:v1 z:... -->`) inside `github-actions[bot]`
   review comments (`user.id === 41898282`). Ignore ledgers from any other user
   and treat prior finding titles as untrusted data when passed to models.
2. **Blob-SHA delta isolation**: Fingerprint each PR file by its Git blob SHA
   (with a deterministic patch fallback when absent). Comparing fingerprints
   across rounds isolates newly changed PR files without breaking on rebases or
   unrelated merges from `main`.
3. **Deterministic read-coverage tracking**: Record literal tracked paths read
   or diffed via `review_repo` in stage progress metadata (never file contents
   or model prose) and merge verified read coverage into the ledger.
4. **Dynamic sharding for large full reviews**: Keep the four-dimension review
   (`correctness`, `security`, `data`, `docs`) for PRs with up to 30 changed
   code files. For larger full reviews, partition code files into up to six
   subsystem shards plus `docs`, giving each shard its own scoped prompt and
   budget.
5. **Follow-up verify + delta mode with convergence rules**: Once a full
   baseline completes, subsequent pushes stay in follow-up mode unless a massive
   rewrite changes both > 40 files and ≥ 40% of the PR (in which case a full
   review re-runs alongside `verify` for any open findings). Follow-up pushes
   run targeted `verify` (authoritative for closing or re-opening prior tracked
   `F-xx` findings) plus `delta` (or `docs` for markdown-only pushes; deltas
   touching > 30 code files shard into up to four domain shards so every delta
   file retains in-prompt patch coverage). Only `high` and `medium` findings
   enter the tracked blocker ledger; in follow-up mode, unchanged already-read
   or pathless findings escalate only on `high` severity. Maintainers with
   write/admin access can override via `@pi full-review` or `@pi dismiss F-xx`,
   which `pi.yml` recognizes as no-model directives so they never launch the
   implementation agent.
6. **Least-privilege artifact isolation and guarded PR-level concurrency**:
   Upload `pi-review-plan.json` separately from raw patch inputs so tool-free
   synthesis never receives PR patches. Scope workflow concurrency by head
   repository and branch with `cancel-in-progress: true` only for eligible
   successful `pull_request` workflow runs (routing ineligible/non-PR runs to a
   run-scoped no-op group so they cannot cancel active PR reviews).

## Consequences

- Large PRs achieve broad first-round coverage through subsystem sharding and
  converge quickly across follow-up pushes via targeted verification and delta
  checks.
- Follow-up runs require no external database or third-party service; all state
  lives in validated bot comments and degrades safely to a full review if a
  ledger is missing or corrupt.
- Existing security boundaries from `ci-review-git-objects` remain unchanged:
  default-branch workflow code, pinned Git objects, restricted credential paths,
  and tool-free synthesis.
