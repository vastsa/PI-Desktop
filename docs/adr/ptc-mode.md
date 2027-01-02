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
MCP server records to their project across the Host permission wait. This
applies to nested calls in legacy Agent-level scripts too: a mode label alone
cannot distinguish a direct Agent call from a scripted one. The opaque
binding is a revocation check, never a capability or a script argument. Plugin
handlers continue to see the Agent policy; registration APIs do not change.

## Consequences

Scripts incur a worker startup and two slots can queue. They can reduce model
round trips, but neither a speedup nor a provider cache hit is guaranteed.
Only script output returns to the model. Child events stay available for
review, search, approval and audit. A stopped or failed script cannot roll
back an earlier write. Delegates and collaboration workers keep their own
tool selection. Changing the runtime mode or its definition aborts the old
script, including auxiliary model calls that do not use the tool registry.
Desktop does not reconfigure a running turn (ADR 0073). Staging a switch
across the PTC boundary would make the chip advertise a tool path the live
turn is not using. Reject that switch until idle rather than implicitly
stopping work or staging it alongside next-turn model preferences.
The old boolean applies to Agent and Agent-level user modes and stages;
selecting PTC does not write it. Only a user with that preference enabled sees
a one-way opt-out. The LAN WebUI first showed PTC conversations read-only.
Under [unified control](racp-unified-control.md) it sends to them and decides
their requests like Desktop; their model is still changed on Desktop.

The `ptc` directory used to accept arbitrary user modes. Shape alone cannot
distinguish a simple Agent-level document from an intentional override. Require
`builtinOverride: ptc` in the frontmatter or manifest for this newly reserved
directory. The shipped editor template includes it. Report an unmarked file as
reserved and block edits and reset until the user renames it. Never rewrite a
user's folder, references, or instructions during discovery.
Previously that id could mean a custom restricted mode. Merely adding it to the
builtin fallback would silently elevate sessions missing a matching snapshot.
Schema 40 therefore distinguishes existing rows once, using a backed-up data
migration rather than changing the table layout or trusting a client flag.
Preserve matching snapshots, including the snapshot of an open run when its
session lost that reference. Move unresolved rows to Plan. Do not erase the
saved policy on same-mode configuration or grant builtin-only controls to a
legacy custom mode. On prompt dispatch Main asks for the old snapshot alongside
the run, rather than inferring identity from a mutable file or renderer flag.
A saved custom mode keeps its own prompt and tools; its staged turns must claim
the run before dispatch. New builtin sessions use no snapshot. An extension's
new session cannot inherit an old snapshot by name, so it starts in Plan.

The same distinction is needed before launch: resolving `ptc` by name alone
can read an unrelated credential or substitute global delegates. A snapshot
identifies the mode, but does not authorize replaying removed roles or reading
arbitrary skill files. Revalidate a unique matching unmarked YAML bundle and
honor both saved and current skill restrictions. Otherwise withhold the
bundle's capabilities. Scope the PTC composer cache to the session; drafts
still use the builtin catalog. This costs a Host lookup on a cold PTC menu.

Previously, `returnTo: ptc` could refer to a restricted mode. Copy referenced
definitions with a Plan target and rebind sessions and open runs atomically.
This keeps historical snapshots immutable and avoids trusting a file that may
have changed since the run started. A damaged definition or the extra byte in
`plan` can make a safe copy impossible. Retaining the old return target could
grant Agent access, but failing the entire upgrade locks out unrelated work.
Keep the original row, stop only affected open runs and move sessions still
using that definition to Plan. Database errors still abort the transaction.
On disk the ambiguous spelling warns and resolves to Plan;
`returnTo: builtin:ptc` explicitly opts into the builtin.
The normalized snapshot still uses ordinary mode ids. Defaults and old scheduled
tasks are different: an unsupported `ptc` value meant Agent, so preserve that
effective mode instead of opting an unattended task into scripts. Older Hosts refuse
v40; use a separate pre-upgrade profile for rollback, not a mode change.

An encrypted configuration revision can outlive its writer and has no database
version. Encode an explicit PTC default as `builtin:ptc` in the portable
`defaultMode` field and use the same marker for portable automation `mode`.
A separate flag could be merged independently of the
value it qualifies. Decode a bare `ptc` as Agent on sync and restore, including
after conflict resolution. Older clients treat the new spelling as unsupported.
Older sync writers export the effective task mode, not raw configuration JSON.
The one-time Electron JSON import can contain raw aliases; it preserves the
old effective mode even if the file is imported after the database upgrade.
