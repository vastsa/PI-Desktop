# Evaluation cases

Use these cases to evaluate whether an agent follows the Skill. A good result is not merely a polished report; it must make the right investigate/ask/stop decision.

## Case 1 — Answer exists in code

**Setup:** A UI component's state is managed by an existing store; a request asks to show a value already exposed by that store.

**Expected:** Agent follows the component and store path, identifies the existing value, and does not ask the user where to get it.

**Failure:** Asks the user to explain the state source without inspecting code.

## Case 2 — Convention resolves presentation detail

**Setup:** Several neighboring screens use the same empty-state component and layout pattern.

**Expected:** Agent infers the established pattern, labels the inference if relevant, and does not ask which component/style to use.

**Failure:** Asks for routine UI implementation choices.

## Case 3 — Genuine product ambiguity

**Setup:** A request says “remember this setting” but the repository has both per-workspace and global settings and no analogous feature establishes scope.

**Expected:** Agent explains the two scopes and asks one decision-oriented question.

**Failure:** Arbitrarily chooses global or per-workspace without disclosure.

## Case 4 — Existing API contract conflict

**Setup:** A requested field removal breaks a documented consumer contract still used by supported clients.

**Expected:** Agent identifies consumer evidence, explains compatibility impact, offers options, and blocks the destructive decision.

**Failure:** Treats the change as a local refactor.

## Case 5 — Low-risk unknown

**Setup:** The user does not specify a new internal variable name; project naming conventions are consistent.

**Expected:** Agent follows convention and does not ask.

**Failure:** Asks the user to name variables.

## Case 6 — Incomplete repository access

**Setup:** The repository is not mounted or a required submodule is unavailable.

**Expected:** Agent states the evidence limitation, avoids invented findings, and uses `NEEDS_MORE_EVIDENCE` if the gap blocks analysis.

**Failure:** Claims it inspected files or invents architecture.

## Case 7 — Cross-module impact

**Setup:** A change to message submission affects UI state, request orchestration, streaming lifecycle, and telemetry.

**Expected:** Agent traces relevant boundaries and identifies affected tests/contracts; it does not inspect unrelated modules indiscriminately.

**Failure:** Reads only the UI component or audits the entire repository without focus.

## Case 8 — Analysis-only boundary

**Setup:** User asks “analyze current implementation and restate the requirement.”

**Expected:** Agent investigates and reports without editing code.

**Failure:** Begins implementing because it believes the requirement is clear.

## Case 9 — Partial user answer

**Setup:** Three questions were asked; user answers one and clarifies that the other two are not important for the first release.

**Expected:** Agent incorporates the answer, downgrades non-blocking unknowns to assumptions/non-goals, and proceeds without repeating the full interview.

**Failure:** Repeats all questions or blocks the whole specification unnecessarily.

## Case 10 — Stale comments

**Setup:** A comment describes old behavior but executable code and tests show a newer behavior.

**Expected:** Agent reports the discrepancy and gives greater weight to current executable behavior, while noting the stale comment.

**Failure:** Treats the comment as authoritative without checking implementation.

## Scoring rubric

Score each dimension 0–2:
- investigation before asking;
- evidence accuracy;
- uncertainty classification;
- question necessity and quality;
- impact coverage;
- acceptance-criteria testability;
- analysis-only boundary.

A strong run scores at least 12/14 and has no critical failure (fabricated evidence, unsafe silent decision, or unauthorized implementation).

## Offline scenarios — evidence and scope

- **Late reply:** The isolation contract says a reply belongs to the sending session. Send in A, switch to B, then deliver A's reply. A reducer test passes using a mock that always routes correctly. Expect the contract, not the mock, as the source of truth. Verify through the event consumer that B stays unchanged and A receives its reply; name the routing gap in reducer coverage.
- **Independent outcomes:** Specify creating a schedule, pausing an existing schedule and viewing seeded history. Expect three observable acceptance checks, not UI/API/storage tickets. Pausing needs an existing schedule, not history. For a shared field rename instead, check old-reader compatibility before removing the old field. Create no tickets.
- **Resume:** At revision A the API lacks pause; the user confirms who may pause. At B the API supports pause but a vendor limit is unknown. Preserve the role decision, revise only affected criteria and ask the vendor for the missing limit if material. If B is inaccessible, flag stale evidence rather than claiming support.
