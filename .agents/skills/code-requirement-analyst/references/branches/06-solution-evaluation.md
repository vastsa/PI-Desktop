# Branch 06 — Solution evaluation

## Purpose

Compare implementation approaches only after the goal and current system are understood.

## Candidate approaches

Consider only relevant options:
- reuse an existing capability;
- extend an existing component/service/contract;
- add a focused module or adapter;
- replace a current mechanism;
- defer or split the requirement.

## Evaluation dimensions

- fit to user outcome;
- consistency with architecture;
- reuse and duplication;
- coupling and complexity;
- compatibility;
- data migration;
- testability;
- operational cost;
- reversibility;
- security/privacy implications.

## Recommendation rules

1. Prefer the smallest coherent change, not necessarily the fewest lines.
2. Prefer an existing abstraction only if it is the correct owner and does not distort its purpose.
3. Avoid speculative generalization for hypothetical future needs.
4. Do not introduce dependencies or new infrastructure without a clear requirement.
5. State trade-offs and confidence.
6. Separate the recommended technical approach from product decisions.

## Output

Provide a short option comparison when alternatives are meaningful. If one approach is clearly established by the repository, state it and explain why a comparison is unnecessary.
