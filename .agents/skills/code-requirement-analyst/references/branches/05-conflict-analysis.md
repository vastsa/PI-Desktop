# Branch 05 — Conflict analysis

## Trigger

Use when the requested behavior appears inconsistent with existing code, contracts, business rules, or operational constraints.

## Conflict categories

- semantic: two requirements define incompatible behavior;
- domain invariant: requested state or operation violates a business rule;
- API contract: request/response shape or behavior breaks consumers;
- data: schema, integrity, retention, migration, or historical records conflict;
- security/permission: request bypasses authorization, trust boundary, or privacy rule;
- architecture: dependency direction, ownership, or platform constraint is violated;
- compatibility: supported versions, clients, plugins, or integrations are affected;
- operational: performance, reliability, deployment, or observability constraint.

## Procedure

1. Quote/paraphrase the user's requested outcome precisely.
2. Identify the existing constraint and its evidence.
3. Explain whether the conflict is real, apparent, or unverified.
4. Identify affected consumers and failure modes.
5. Determine whether a compatible design exists.
6. Offer options with trade-offs.
7. Ask for a decision only if the choice changes product policy, compatibility, risk acceptance, or scope.

## Conflict report format

| Item | Finding |
|---|---|
| Requested behavior | ... |
| Existing constraint | ... |
| Evidence | path/symbol/test/contract |
| Impact | ... |
| Can coexist? | yes / no / unknown |
| Options | ... |
| Recommendation | ... |
| User decision required | yes / no |

## Guardrails

Do not call a difference a conflict without evidence. Do not assume existing implementation is correct merely because it exists. Distinguish a deliberate invariant from a bug or accidental legacy behavior.
