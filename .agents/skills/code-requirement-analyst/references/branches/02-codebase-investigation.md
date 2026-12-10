# Branch 02 — Codebase investigation

## Purpose

Establish how the relevant behavior actually works today and gather evidence sufficient to describe the change.

## Investigation loop

1. Find the most likely entry point using the user's terms, visible UI, route, API, command, or domain concept.
2. Read the entry implementation and identify direct calls, imported services, hooks, stores, events, or handlers.
3. Follow the relevant call chain until the behavior's source of truth and observable output are understood.
4. Trace state and data in both directions:
   - input/event -> validation -> state/domain operation -> persistence/external call;
   - response/event -> state update -> UI/API output.
5. Search for consumers and shared contracts before recommending a change.
6. Inspect analogous implementations and tests for established conventions.
7. Check history or decision records only when they can clarify intent or compatibility.
8. Stop when additional reading is unlikely to change the requirement interpretation, impact boundary, or acceptance criteria.

## Evidence hierarchy

Prefer, in order:
1. executable implementation and runtime-observable behavior;
2. tests that exercise the behavior;
3. type definitions, schemas, API contracts, and configuration;
4. architecture docs and decision records;
5. comments and README descriptions;
6. naming-based inference.

This is not absolute: tests can be stale, comments can be authoritative domain notes, and generated code may not be the source of truth. Call out discrepancies.

## Investigation log

For every important claim, capture:
- repository path;
- symbol, route, class, function, or section;
- line numbers if the environment provides them;
- what it proves;
- confidence;
- related callers/consumers.

Do not fabricate line numbers or claim a file was read if it was not.

## Search strategy

Use narrow-to-broad search:
- exact UI label, route, API path, domain term;
- symbol definitions and references;
- state/store/event names;
- schema/type fields;
- tests and fixtures;
- analogous features.

Do not dump the whole repository into context. Read the smallest relevant slices, then expand based on evidence.

## Investigation completeness checklist

- [ ] Entry point identified.
- [ ] Main behavior owner identified.
- [ ] Relevant call chain traced.
- [ ] Source of truth for state/data identified.
- [ ] Relevant consumers/dependencies checked.
- [ ] Existing tests or analogous behavior inspected.
- [ ] Important failure/empty/loading states checked.
- [ ] Findings backed by repository evidence.
- [ ] Investigation limitations stated.

## When repository access is incomplete

State precisely what was unavailable (for example, no repository mounted, generated sources missing, remote service inaccessible, or tests could not run). Continue with the evidence available, but lower confidence and do not claim verification.
