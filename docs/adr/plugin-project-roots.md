# ADR: Process-local project directory grants

- Status: Proposed

## Context

The single `userSelected` root in ADR 0088 cannot represent independent projects. Replacing it could redirect a running watcher or transaction. Accepting raw panel paths would instead let UI content choose filesystem authority.

## Decision

Main issues [independent, revocable grants](../spec/07-plugins/plugin-project-roots.md) from host workspace state or the native picker only, scoped to one loaded plugin process. Require both read and write declarations and grants. Workspace acquisition is an explicit exception to needing a picker, not a change to ordinary file APIs.

## Consequences

No persisted grant migration is required. Identity checks detect replacement but do not lock the directory between operations. Plugins remain responsible for safe descendant access and transaction boundaries.
