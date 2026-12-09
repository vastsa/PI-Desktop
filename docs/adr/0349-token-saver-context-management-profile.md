# ADR 0349: Token Saver is an opt-in context management profile

- Status: Accepted
- Date: 2026-12-08
- Amends: ADR 0064 and D203
- Related: [decisions-log](../spec/08-meta/decisions-log.md) (D691)

## Context

Automatic context compaction has fixed model-derived thresholds and no user
controls. Some users prefer lower repeated context usage at the cost of
summarizing older details sooner. Replacing the default or exposing raw
thresholds would change existing behavior or create a difficult-to-understand
per-model tuning surface.

## Decision

Add the optional app-wide `AppSettings.contextManagementProfile` setting.
Absent and `standard` preserve the current behavior. `token-saver` is an
explicit opt-in profile:

- Start automatic compaction at 75% of the derived `hardLimit`, instead of 90%.
- Target a retained recent tail of 10% of `hardLimit`, clamped to 4,000–32,000
  tokens and capped at half the hard limit.
- Cap the active user message retained across compaction at 8,000 tokens,
  capped at half the hard limit.

The model-derived `hardLimit`, request headroom, inline compaction lifecycle,
visible transcript, and manual `/compact` behavior do not change. The selected
profile is shared by the main session, resumed delegates, new subagents, and
fixed tool-declaration budget checks. A profile change applies when the next
turn starts. The setting is portable through application configuration sync;
invalid values are rejected on settings writes and sync imports.

## Consequences

- Standard remains behavior-compatible for existing and new users.
- Token Saver can reduce repeated context tokens but may summarize useful older
  details earlier.
- Settings exposes one named choice, not custom thresholds or per-model tuning.
- Existing settings need no migration; the absent optional field means Standard.

## Alternatives

- Make Token Saver the default: rejected because it would change existing
  compaction and retention behavior.
- Expose numeric thresholds or per-model settings: rejected as unnecessary
  tuning complexity and a second policy surface.
- Apply the profile only to the parent session: rejected because delegates must
  share the same context-budget policy.
