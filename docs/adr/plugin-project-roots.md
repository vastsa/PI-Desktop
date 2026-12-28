# Process-local project directory grants

The single `userSelected` root in ADR 0088 cannot represent independent projects: replacing it could redirect a running watcher or transaction. Accepting raw panel paths would instead let UI content choose filesystem authority.

Main therefore issues [independent, revocable grants](../spec/07-plugins/plugin-project-roots.md) from host workspace state or the native picker only, scoped to one loaded plugin process. Requiring both read and write declarations and grants limits exposure; workspace acquisition is an explicit exception to needing a picker, not a change to ordinary file APIs. No persisted grant migration is required. Identity checks detect replacement but do not lock the directory between operations; plugins remain responsible for safe descendant access and transaction boundaries.
