# ADR 0349: Bind delegated scratch writes to the current session

- Status: Accepted
- Date: 2026-12-16
- Related: D114, [ADR 0062](0062-bounded-subagents-behind-a-task-tool.md), issues #2815 and #2820

## Context

A project delegate could write temporary files in session scratch until the
parent narrowed its writes with `Task.scope.write`. A workspace-only scope
forced the parent to stage the report in the project instead. Treating every
absolute scope entry as a trusted root would bypass host containment.

## Decision

Host-core binds a second, independent set of grants to the session scratch
directory derived from the host data directory and the durable session ID.
Only explicit absolute entries can select it. A workspace grant never flows
into a managed root, even if the project contains the data directory.

Resolve the advertised path against the canonical data directory without
following or creating the scratch entries. Use the same checked address for
review and recheck it at mutation. The pinned, no-follow directory walk may
initialize the scratch base and session directory only for an authorized
creation. It cannot create arbitrary parents outside the grant.

## Consequences

Parents can read a delegated report without a project change. Scratch review
evidence is not reversible. Scoped moves stay within one root: a scratch
source must not exempt a workspace destination from its permission prompt.
No new tool field, persisted grant, change of role or remote capability is
required. A special scratch token was rejected because the parent already
knows the absolute address and can name an individual file.
