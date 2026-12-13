# ADR: Paged session context restoration

- Status: Accepted
- Date: 2026-11-26
- Amends: ADR 0030 (context checkpoint restoration), ADR 0049 (retained-tail recovery)

## Context

Display paging already bounded the conversation view while cold Agent launch
reconstructed every historical body. A single response could exceed the
JavaScript string limit and poison the shared Host stdout reader. Existing
full-history and archive callers depend on complete projections.

## Decision

Keep complete transcripts under Rust ownership. Restore the active checkpoint,
its boundary carrier, and the subsequent model context through lossless pages
from one transcript generation. Archived Task history loads on demand. The
Host response reader detects the native JavaScript string ceiling, correlates
errors by request ID, and resumes at the next LF boundary. Read-only consumers
can retry over-ceiling pages with a smaller window. Preserve normal provider
context limits, checkpoint compaction, and the existing Host stdin guard.

## Consequences

Cold restore body reads depend on active context rather than the size of the
compacted prefix. First-time indexing and explicit full-history reads retain
their proportional cost. Individual rows that exceed the engine's maximum
string size report a scoped error. The change keeps the persisted schema and
existing session and plugin data ownership.

## Alternatives

Hard history byte or row limits reject or omit previously valid content.
Reading all historical bodies eagerly defeats checkpoint-based restoration.
Raising a fixed frame cap leaves the JavaScript string failure present.
