# ADR 0352: Active session directory discovery for plugins

- Status: Accepted
- Date: 2026-12-20
- Related: ADR 0124, ADR 0263, ADR 0331

## Context

Local sessions own scratch directories even when bound to a project. A
plugin that follows chat links cannot infer the scratch root from a single
absolute filename, and a temporary chat has no project to query.

## Decision

Expose a no-argument, optional plugin-process query for the selected local
session. Main checks workspace read permission and project activation, uses
host-core metadata and scratch resolution, rejects linked directories, and
checks selection revision across asynchronous work. The query does not
broadcast paths to all subscribers or accept plugin-supplied session IDs.

## Alternatives and consequences

Adding scratch to registered project roots would widen filesystem access and
change the meaning of a project. Deriving paths inside each plugin would tie
them to a private data layout. Instead, directory discovery costs a host
lookup and may create an empty session directory. It does not grant a new
filesystem capability. Existing plugins, projects, persisted preferences,
session cleanup and hosts without the optional query need no migration.
