# ADR 0048: Lazy per-turn tool activation

- Status: Accepted (amended 2026-09-27: Agent keeps `Glob`/`Grep` in its initial schema)
- Amended 2026-12-18: session activation, direct Skill access and [PTC](ptc-mode.md)
- Date: 2026-08-02

## Context

PI-Desktop registered product tools, plugin tools, skills, and plugin-development
helpers before the first provider request and serialized every JSON schema into
it, even for a greeting, so the first input was disproportionately large. A
turn-boundary context replacement lets only the requested schemas reach the
provider.

## Decision

Keep a complete sidecar-local tool registry. Agent starts with `Read`, `Bash`,
`Edit`, `Write`, `Glob`, and `Grep`; Plan keeps its inspection tools. `Skill`
is available immediately when skills exist (ADR 0230). Agent defers
`BrowserPreview`, plugin tools and plugin-development helpers. A local `ToolSearch` tool
stays active while deferred capabilities exist (ADR 0061 dropped the always-active
`CompactContext` tool; ADR 0064 restores it as `new_context`, active in every
mode), and the base prompt carries a bounded `# On-demand tools` catalog of names
and one-line descriptions, never deferred parameter schemas. The model calls
`ToolSearch` with a name or short capability query; the sidecar ranks matches,
activates at most four, returns them in `addedToolNames`, and rebuilds the context
before the next request. Activation is distinct from declaration: a provider
may already have a fixed set of schemas. In PTC, activation changes the next
script's SDK, not the model's direct tools. `BrowserPreview` is a direct PTC
control, not a script capability.

Activation survives subsequent prompts in the same live session. Otherwise,
compacting away the original search result could disable a tool mid-task.
Rebuilding the catalog prunes removed names. After a restart, legacy on-demand
sessions can restore successful activation evidence from effective context.
PTC restores only a matching declaration snapshot, never an Agent tool list
or nested audit rows. `ToolSearch` performs no workspace operation and bypasses
no permission, workspace containment, timeout, or audit rule.

## Consequences

- Simple first turns stop paying for every optional schema, while core coding
  workflows need no discovery call.
- An ancillary capability costs one explicit `ToolSearch` turn, visible and durable
  as a normal tool activity row.
- Provider compatibility stays centralized in pi-ai: native search is an
  optimization, the active-context fallback covers every adapter.

## Alternatives

- Send every schema on every request: wastes first-turn context and grows with the
  registry.
- Activate from a prompt-text heuristic: wording is no capability classifier, and a
  miss hides a valid tool.
