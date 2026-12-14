# Selection — what earns a card, and what proves it

A card costs the reader attention. The stack opens by itself on first launch, so
every card is a small tax on every user of that release. Spend the budget on
changes they would notice on their own.

Two questions get asked in order, and the first one is mechanical:

1. **Is this a candidate at all?** (`scripts/harvest-select.mjs`, hard filter)
2. **Was it actually read, and does the claim rest on the diff?** (evidence gate)

Only then is anything scored. A pull request that fails either gate cannot be
promoted by its type, its file names, its line count, or its PR description.

## The test

> Could a user, without reading anything, notice this within a week of normal
> use?

If no, it is not a card. If yes, it is a candidate.

**In:**

- A new capability on a surface people already use (composer, chat, sidebar,
  settings, browser, files, plugins, scheduled tasks).
- A change to how an existing capability behaves: a new default, a new limit, a
  new interaction, a layout that moved, a control that now exists.
- A new setting, or a setting that now actually does something.
- A plugin or bundled-extension release that changes what the plugin can do.
- A performance or latency change the user *feels* (visible counters, faster
  first paint on a screen they stare at) — not an internal optimization.
- An accessibility or keyboard change that adds a way to act.

**Out:**

- Bug fixes that restore intended behavior. This is the user's explicit rule:
  修了某些 bug 不展示. The one exception is a `credit.note` ("修好了 #2690")
  attached to the feature card that made the fix visible.
- Refactors, renames, file moves, type tightening, spec/docs/test/CI/build
  changes, dependency bumps, release version bumps.
- Internal architecture, protocol plumbing, log lines, error-message wording.
- Anything visible only in a dev build, a debug flag, or the code.
- Tooling for contributors (scripts, harnesses, agent skills, worktree changes).

**Borderline, decide explicitly:**

| Case | Call |
| --- | --- |
| A perf PR that adds a visible number to the UI | IN — the number is the feature |
| A fix that changes behavior users had come to expect (a default flips) | IN, written as a change, credited to the PR that did it, with a written `override` reason |
| A "chore" that ships a bundled plugin version | IN via the plugin card |
| A change to 9 locales' copy only | OUT (no card) unless it changes what a button does |
| Security hardening with no visible surface | OUT — but mention it in the delivery notes, not the cards |
| A feature behind a flag nobody can reach yet | OUT until it is reachable |

## The gate that actually decides

Run the selection against the harvest:

```bash
node .agents/skills/release-update-cards/scripts/harvest-select.mjs --prs <out>/prs.json --decisions <out>/decisions.json
```

It writes `triage.md` and `selection.json` next to the harvest. `decisions.json`
is yours and holds, per pull request, the thing no script can infer — **where you
read the diff**:

```json
{
  "2816": {
    "theme": "composer-metrics",
    "read": { "file": "apps/desktop/src/features/composer/Composer.tsx",
              "lines": "40-78",
              "note": "status row renders TTFT before the sample rate" },
    "claims": [
      { "name": "action",   "evidence": { "file": "apps/desktop/src/features/composer/Composer.tsx", "lines": "40-78" } },
      { "name": "default",  "evidence": { "file": "apps/desktop/src/features/settings/settings-store.ts", "lines": "22-31" } },
      { "name": "persistence", "evidence": { "file": "crates/host-core/src/sessions.rs", "lines": "180-202" } }
    ],
    "dims": { "reach": 5, "novelty": 4, "value": 4, "presentation": 5 }
  }
}
```

`read` is the proof of inspection. `claims` are the sentences the card will
make. Every one of them is resolved against the hunks `harvest.mjs` recorded for
that pull request:

- the cited file must be in the diff;
- the cited line range must intersect a hunk the pull request **added or
  rewrote**;
- a file name with no line range proves nothing, and is rejected;
- a claimed default, persistence change, or new action needs its own location —
  they are not interchangeable, and a claim without one is dropped rather than
  softened.

Dropped claims are listed in `triage.md` under "Claims dropped for lack of a
cited location". Do not describe them in the copy. If every claim for a
candidate is dropped, the candidate is OUT.

No decisions file means no candidates: an unread pull request cannot become a
card, no matter how obviously it belongs. That is the point.

## Scoring, after the gate

Surviving candidates are scored on four 1–5 dimensions:

| dimension | weight | what it asks |
| --- | --- | --- |
| reach | .30 | how many users touch that surface in a normal session: chat/composer > sidebar > settings > browser/files > plugins |
| novelty | .25 | something they could not do before beats a better version of something they already have |
| value | .25 | how much changes for them when they use it |
| presentation | .20 | can the review show the real surface for it? |

`score = .30·reach + .25·novelty + .25·value + .20·presentation`, so 1.0–5.0.

The script fills in a plain seed from the read location; `dims` in the decision
file replaces it with your reading. The score **orders** cards that already
passed the gate. It never admits one.

## Count and order

- **At most 8 cards. Typical 4–6. No minimum.** A quiet release may ship two
  cards, or none, and say so.
- If more than 8 pass, the top 8 by score stay and the rest are marked
  "over the 8-card cap" with their rank — name them when reporting.
- Order: strongest, most-used surface first; the first card is the one every
  user sees. Plugin and niche surfaces last, and avoid describing the same
  surface twice in a row when it can be avoided.

## Grouping

One card = one user-visible story, even when several PRs made it:

- Feature + its settings default: one card.
- Feature + the fix that made it usable: one card, fix in `credit.note`.
- Three PRs building one flow: one card, credit the primary PR, list the others
  in `note` (`来自 #1995 与 #1856`).
- A plugin version bump plus the two changes inside it: one card, credit the
  plugin release.

Do not merge unrelated changes just to hit a number; two thin cards read better
than one card that says two things.

## The audit trail

`triage.md`, next to `harvest.md`, is generated from `prs.json` + `decisions.json`:

```
| PR | verdict | theme | read | score (r/n/v/p) | reason |
| #2816 | IN  | composer-metrics | `…/Composer.tsx:40-45` | 4.50 (5/4/4/5) | inspected; claims backed by the diff |
| #2830 | OUT | — | — | — | bug fix |
| #2831 | OUT | — | — | — | no inspected location recorded (decisions[].read) |
```

Rules the file enforces:

- **Every PR from `prs.json` appears exactly once.** A table missing rows is worse
  than no table, because it hides the gap.
- `OUT` reasons are one clause and specific ("bug fix", "refactor only", "CI",
  "docs", "no inspected location recorded").
- `IN` rows name the theme, so grouping is visible before any copy exists.
- Below the table: the notes (cap, count vs. typical), the dropped claims, and
  any pull request whose membership the harvest could not verify.

`triage.md` starts with a harvest line. It reads "complete · verified — the audit
can be quoted" only when the harvest itself was complete and verified, every
harvested PR has a row, and every selected card carries an inspected location
plus at least one evidence-backed claim. Anything else reads "NOT verified" with
the reason, and `--require-verified` makes that exit code `3`.
