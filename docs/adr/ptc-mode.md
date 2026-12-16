# ADR: PTC as a built-in execution mode

- Status: accepted
- Date: 2026-12-16
- Related: #2861, [sandbox](codemode-sandbox-boundary.md), [mode definitions](mode-definitions.md), [tool activation](0048-lazy-per-turn-tool-activation.md)

## Context

Offering a script alongside ordinary tools cannot guarantee that a task uses
the script. Removing the ordinary tools from the registry would instead make
the script unable to do the work. Replacing the session agent or approving a
whole script would introduce a second authority for permissions and history.

## Decision

Keep one runtime. Store `ptc` as a simple builtin, not as a flag on Agent or a
new permission level. Agent and PTC share the Agent policy. Host resolves the
durable session, stage and scope independently of any model-supplied input.
Unresolved custom modes remain restricted. The default does not change.

Separate three decisions: Host eligibility, provider declarations and the
script SDK. The PTC provider gets `codemode` and explicit orchestration tools
only. BrowserPreview controls a visible panel; Skill returns instructions that
must reach the model intact. Both stay outside PTC scripts. Skill is excluded
from legacy Agent scripts too. A new task capability is script-only by default.

ToolSearch changes the next SDK snapshot, not the provider's schema. Each
script binds active tool objects once. A stale entry fails instead of resolving
to a replacement by name. Electron also binds plugin registrations and saved
MCP server records to their project across the Host permission wait. The opaque
binding is a revocation check, never a capability or a script argument. Plugin
handlers continue to see the Agent policy; registration APIs do not change.

## Consequences

Scripts incur a worker startup and two slots can queue. They can reduce model
round trips, but neither a speedup nor a provider cache hit is guaranteed.
Only script output returns to the model. Child events stay available for
review, search, approval and audit. A stopped or failed script cannot roll
back an earlier write. Delegates and collaboration workers keep their own
tool selection. The old boolean remains validated and readable by Agent;
selecting PTC does not write it. No database layout or version change is needed.

The `ptc` directory now follows builtin override rules. A conflicting user
document is not deleted: rename the custom mode to retain separate behavior.
An older client that does not know this builtin cannot be relied upon to
enforce its routing; switch sessions and the default to Agent before downgrade.
