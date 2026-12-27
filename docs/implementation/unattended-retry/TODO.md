# Unattended recovery checklist

See [PLAN.md](PLAN.md) for scope and acceptance IDs. Mark items only after checking the behavior, not when code is written.

- [x] Establish an isolated branch from `origin/main` (`c2590a253`) and confirm the previous mixed-response repro.
- [x] T04: the real adapter failed the mixed fetch/503/fetch regression before the fix and passed after clearing the streak on response.
- [x] T01–T02, T05–T07, T14, T18: the main/delegate recovery flow and outage suites pass, including a real adapter hour, a virtual day, 402 deadlines and reset after a tool response.
- [x] T03: `node scripts/e2e-provider-retry-concurrent.mjs` ran three sessions in one sidecar. One recovered on the fifth fetch, one stopped at its first 429, and the healthy session completed two requests, including a stream held across a pool rebuild.
- [x] T08–T10, T13: controlled-clock tests cover ten staggered waiters, duplicate hints, cancellation, OS sampling/resume and cleanup.
- [x] T11–T12: `compaction-summary-retry`, `compaction-convergence` and delegate suites passed (165 tests across eight suites). The failed chunk alone retries; the completed tool and successful checkpoint each occur once. Finite delegate fallback still exhausts each model's budget.
- [x] T15–T17: 18 desktop tests passed, including local log rotation and redaction, live status and recovery, network observation and settings interaction. Verified the four new keys and placeholders in all nine compiled catalogs.
- [x] Updated runtime, error, IPC, logging, UX and E2E specs, ADR 0206, user guidance and changelog. `pnpm docs:check` passed.
- [x] Reproduced overdue timers after sleep and missing delegate transport recovery as two failing tests. Both passed after sharing per-caller transport health and re-arming expired network waits on wake.
- [x] Reviewed the runtime, sidecar, renderer and contracts. Agent runtime: 2,914 passed, 1 skipped. Shared and i18n suites, runtime build and bundle, desktop typecheck, lint, architecture and whitespace checks passed.
- [x] Refreshed the branch and exercised the isolated Windows build. Sidecar checks passed for concurrent recovery, rule changes, idle timeouts and compaction. The Electron fixture now checks exactly one `error` on exhaustion or `agent_end` on success, matching the desktop contract. All five scenarios passed, including Continue, eleven real Reads and redacted provider logs. The PR description records the final candidate and base revisions.

Environment: the shared install was incompatible (different root manifest, lockfile and patched pi-ai). A frozen offline install reused the local package store; no changes to the primary install.
