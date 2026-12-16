# ADR: Trusted extensions can project a session request

- Status: Proposed (#2879)
- Related: ADR 0064, ADR 0214, ADR 0215

## Context

An ordinary context hook runs after the native budget decision. A long transcript
can therefore trigger a checkpoint even when its projected request would fit.
Cancelling a checkpoint does not solve this ordering problem.

## Decision

One trusted extension per Desktop session may explicitly own the request
projection. The runtime still owns the hard limit, the journal, cancellation,
tool permissions and manual checkpoints. The projection is not written to the
transcript. Extension metadata lives in the existing Host Core key-value store,
not in plugin-owned copies of the conversation. The private host proxy binds
access to the launched session and module. No new renderer or SQLite access.

## Consequences

Ordinary hooks keep their original semantics without an owner. Opting in
requires fresh estimation because the previous provider usage may describe
different history. After a failed transform, the original request must still
fit before dispatch, including later plugin context and provider-request
rewrites. Extensions can query whether their strategy is still in force so a
retired strategy does not keep advertising folds the host no longer applies. Metadata can be discarded on history changes without
losing original messages. Older builds ignore the extra keys; extensions must
feature-detect registration. A provider proxy alone cannot implement the
pre-dispatch decision, and bundling a specific algorithm would tie Desktop
releases to one extension's storage and compression policy.
