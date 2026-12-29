# Branch 09 — Quality review

## Purpose

Audit the analysis or supplied specification before handing it back.

## Review gates

### Goal fidelity
- Does the report preserve the user's actual outcome?
- Has the agent added unrequested behavior?
- Are non-goals clear?

### Evidence quality
- Are current-state claims supported by inspected code/tests/contracts?
- Are facts separated from inference and assumptions?
- Are paths/symbols accurate?
- Are limitations disclosed?

### Completeness
- Is the relevant call chain understood?
- Are important consumers and boundaries included?
- Are relevant failure states considered?
- Are acceptance criteria observable and testable?

### Decision discipline
- Were repository-resolvable questions answered without asking?
- Are true product decisions surfaced?
- Are conflicts evidenced rather than guessed?
- Are assumptions low-risk and explicit?
- Are there more than three blocking questions in one round?

### Scope and feasibility
- Is the proposal proportionate?
- Does it fit project conventions?
- Are compatibility/data/security impacts considered where relevant?
- Is implementation readiness accurately stated?

## Final quality result

Choose:
- `PASS`: grounded and sufficient for the requested mode;
- `PASS_WITH_ASSUMPTIONS`: usable with explicit low-risk assumptions;
- `BLOCKED`: a material decision or evidence gap prevents a safe specification;
- `REVISE`: analysis contains unsupported claims, omissions, or contradictions.

Fix the report before presenting it when practical.
