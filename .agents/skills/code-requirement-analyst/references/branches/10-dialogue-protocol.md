# Branch 10 — Dialogue protocol

## Purpose

Manage clarification as a controlled decision loop rather than an endless interview.

## Before asking

Present a compact investigation summary and ask only blocking questions. Use the clarification template.

## Waiting

When blocked:
- stop before implementation;
- preserve the current analysis and known facts in the response;
- state exactly what answer is needed;
- do not ask unrelated follow-up questions;
- do not repeat questions already answered.

## After the user answers

1. Map each answer to the corresponding decision.
2. Update the requirement model.
3. Revisit only affected assumptions, conflicts, and impact areas.
4. Do not restart the entire investigation unless the answer changes scope or architecture materially.
5. Ask a second round only if a newly exposed decision is genuinely blocking.
6. Update acceptance criteria and readiness state.

## Partial answers

Use answered decisions immediately. Keep unanswered non-blocking items as assumptions. If a remaining item blocks only one optional part, isolate that part rather than blocking the whole specification.

## User changes direction

Treat the latest explicit user instruction as the active intent, while preserving relevant previously established constraints. Explain material consequences when the new direction invalidates earlier analysis.
