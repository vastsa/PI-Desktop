# Branch 07 — Specification and acceptance

## Purpose

Turn the analyzed outcome into testable behavior without silently adding scope.

## Specification structure

For each requirement, define:
- ID;
- actor/context;
- precondition;
- trigger;
- expected behavior;
- resulting state/data;
- error/empty/loading behavior;
- permissions where relevant;
- acceptance criteria;
- evidence or assumption.

## Independent outcomes

For complex `SPECIFY` requests, group behavior by independently verifiable user outcomes across layers. Give each outcome its acceptance check and only the prerequisites without which it cannot work. Distinguish required starting data from a dependency on another feature. Keep this in the analysis, not an issue backlog.

For mechanical migrations instead, describe compatibility during expansion, consumer migration and removal. Identify what proves old readers no longer need the old form.

## Acceptance criteria

Prefer observable Given/When/Then statements.

Example:

Given a request is in progress,
When the user submits another message,
Then the input behavior follows the existing queue/disable policy identified in the repository.

Do not use vague criteria such as “works normally”, “is user-friendly”, or “handles errors properly”.

## Boundary cases

Select cases relevant to the feature:
- empty and missing values;
- invalid input;
- duplicate action or repeated event;
- slow, failed, or partial network response;
- cancellation and retry;
- permission denied;
- stale or concurrent state;
- refresh/restart persistence;
- old client or schema compatibility;
- keyboard, accessibility, and localization.

Do not include every edge case mechanically. Explain why a case matters.

## Non-goals

List plausible adjacent features explicitly excluded from this request when scope creep is likely.

## Traceability

Map each acceptance criterion to the requirement and, when possible, to the relevant code/test area. Avoid claiming a test exists unless inspected.
Ground each expected result in a confirmed decision, contract or preserved invariant independent of the proposed implementation. If none exists, flag the assumption or unresolved decision. For test design use [verification planning](08-impact-and-verification.md#verification-planning).
