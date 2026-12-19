# ADR 0193: Last-request occupancy in the context inspector

- Status: Accepted (amended 2026-12-15 to separate usage scopes from capacity)
- Date: 2026-09-09
- Amends: D103, D184, D244, D347, ADR 0047, ADR 0103, ADR 0184
- Related: D355, E2E-060d, US-UI-61

## Context

The inspector mixed two token scopes: remaining capacity and used/window counts
came from the newest assistant message, while turn totals and cache figures came
from the summed visual turn, so a 55k window sat beside a 377k turn total and
looked like a leak.

## Decision

Occupancy, remaining capacity and used/window counts read from the newest usage-bearing assistant
message, with occupancy computed as `input + output + cacheRead + cacheWrite`,
where `output` already carries reasoning tokens so `reasoningTokens` is never
added again. Completed-turn speed and the aggregate tool row still describe the
visual turn, host rollups keep additive billing, and a streaming turn without
totals does not steal the previous usage-bearing turn. Explicitly labeled
request, visual turn and session views share the same token composition and
model-call statistics. Only the request is a capacity signal. Physical call
measurements accompany the existing usage records rather than a second event
stream: this preserves request identity across replay and does not require
storing prompt content, a new database schema or another history scan.

## Consequences

- Cache read stays on the same scale as the context window, so a tool-heavy turn
  no longer looks like an overflow.
- Session statistics cover settled top-level transcript calls, not every
  billable background or delegated operation. Billing retains its own ledger.
- Older records cannot establish first-token timing or a stop reason. Show
  only observed samples, never infer either from tool rows or network timing.

## Alternatives

- Combining cumulative usage and capacity into a single percentage would
  recreate the original contradiction.
