# Branch 01 — Requirement understanding

## Purpose

Convert the user's natural-language request into an outcome model without prematurely designing the implementation.

## Procedure

1. Restate the desired outcome in observable terms.
2. Separate:
   - problem / motivation;
   - target users or actors;
   - trigger and preconditions;
   - expected behavior;
   - state changes;
   - constraints and non-goals;
   - success signal.
3. Identify nouns that may represent domain concepts and verbs that imply behavior.
4. Identify hidden dimensions only when relevant: roles, lifecycle states, concurrency, time, localization, permissions, persistence, offline behavior, and failure handling.
5. Compare the user's wording with repository terminology. Do not silently redefine domain terms.
6. Mark absent details as `unknown`; do not automatically turn every unknown into a question.

## Scope discipline

Classify scope as:
- local: one component/function or isolated behavior;
- module: one cohesive feature area;
- cross-module: multiple domains or shared contracts;
- system: architecture, platform, deployment, or broad product behavior.

Use scope to guide investigation depth, not to inflate the report.

## Output

Produce:
- goal statement;
- observable outcomes;
- actors and relevant states;
- explicit constraints/non-goals;
- unresolved product semantics;
- provisional scope.

## Anti-patterns

- Rewriting the request as a list of implementation tasks before understanding the outcome.
- Treating missing UI details as blocking when the project already has a consistent pattern.
- Inventing user roles or business policies.
- Asking the user to choose a framework or file structure.
