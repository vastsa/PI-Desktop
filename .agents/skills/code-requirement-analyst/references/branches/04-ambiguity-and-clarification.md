# Branch 04 — Ambiguity and clarification

## Purpose

Minimize needless questions while preventing consequential guesses.

## Five uncertainty classes

### 1. RESOLVABLE_FROM_REPO

The answer exists in implementation, tests, docs, configuration, schemas, history, or repository conventions.

Action: investigate. Do not ask the user.

Examples:
- Which component owns the input state?
- How is the active request represented?
- What API is already used for this operation?
- Which test command is standard?

### 2. INFERABLE_FROM_CONVENTION

A consistent project convention makes one choice low-risk and predictable.

Action: follow the convention. Record the inference if it materially affects behavior.

Examples:
- Use the existing shared loading indicator.
- Follow the established API error shape.
- Place a new field beside equivalent fields in the same schema.

### 3. USER_DECISION_REQUIRED

Two or more plausible product interpretations remain, and the choice materially changes behavior.

Action: ask a focused question after investigating available evidence.

Examples:
- Should a draft be automatically saved or only saved on explicit action when no existing policy applies?
- Should a permission failure hide the action or show it disabled when product behavior is not established?
- Does “recent” mean the last 24 hours or the last 30 days when the metric definition matters?

### 4. SYSTEM_CONFLICT

The requested outcome contradicts a verified invariant, contract, dependency, or compatibility requirement.

Action: explain the conflict and options; request a decision before specifying a risky change.

Examples:
- A request removes a field still required by a supported API consumer.
- A new lifecycle transition violates a domain invariant.
- A UI-only change would bypass server-side authorization.

### 5. EXTERNAL_UNKNOWN

The answer depends on unavailable external behavior, stakeholder policy, vendor contract, production telemetry, or environment.

Action: determine whether it blocks the specification. Seek repository evidence first. Ask only the appropriate party if a decision or evidence is truly required.

## Materiality test

Ask a question only if all are true:
1. There are at least two plausible answers.
2. The repository and available context cannot reliably distinguish them.
3. The answers lead to materially different behavior, risk, cost, or compatibility.
4. Choosing incorrectly would be more costly than interrupting the user.

If any condition is false, do not ask. Make a low-risk assumption or record a non-blocking unknown.

## Risk-weighted decision

Assess:
- impact: user-visible, data, security, compatibility, operational;
- reversibility: easy to change vs destructive/expensive;
- confidence: strength of repository evidence;
- scope: local vs cross-system.

High-impact or hard-to-reverse decisions need stronger evidence and often human confirmation. Low-impact, reversible details can follow conventions.

## Question budget

- Maximum three blocking questions per round.
- Prioritize questions by impact and dependency.
- Combine questions only when they concern one coherent decision.
- Do not ask a question merely to make the report look complete.
- If the user answers partially, incorporate what they answered and ask only what remains genuinely blocking.
- If no blocking question remains, say so and provide the readiness state.

## Question quality

A good question includes:
- what was investigated;
- what is already known;
- the precise unresolved decision;
- why code cannot answer it;
- recommended option and rationale;
- concise alternatives.

Bad: “How should this work?”

Good: “The repository supports both per-session and global preferences, but no existing setting defines this feature. Should the new preference be per-session (recommended to avoid changing other sessions) or global?”

## Never ask about

- names, file placement, or routine code style;
- implementation details already established by repository patterns;
- behavior directly demonstrated by tests or code;
- choices that do not affect the user's requested outcome;
- speculative edge cases with no meaningful product or technical consequence.
