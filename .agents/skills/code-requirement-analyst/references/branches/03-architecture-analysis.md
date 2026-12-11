# Branch 03 — Architecture analysis

## Trigger

Use for cross-module changes, shared state, new services, data flow changes, architectural decisions, or when the owner of behavior is unclear.

## Questions

- Which layer owns the domain rule?
- Which module is the source of truth?
- What are the module boundaries and dependency directions?
- Is there an existing extension point, event, interface, adapter, or abstraction?
- Which modules consume the affected contract?
- Does the proposed change create a dependency cycle or duplicate responsibility?
- Is the behavior client-side, server-side, local, remote, or distributed?
- Are there lifecycle, concurrency, caching, retry, or synchronization implications?

## Procedure

1. Sketch only the relevant module graph.
2. Identify ownership and source-of-truth boundaries.
3. Trace the data/control flow across boundaries.
4. Compare the requested behavior with existing architectural conventions.
5. Identify coupling and blast radius.
6. Separate local implementation choices from decisions that alter architecture.
7. Recommend the least disruptive design that meets the user outcome.

## Output

- affected modules and responsibilities;
- current dependency/data-flow summary;
- architectural constraints;
- proposed ownership and integration point;
- risks and alternatives;
- decisions that require user/stakeholder approval.

## Guardrails

Do not recommend a rewrite merely because the current code is imperfect. Do not assume a pattern is desirable solely because it appears once. Confirm whether a convention is consistent and relevant.
