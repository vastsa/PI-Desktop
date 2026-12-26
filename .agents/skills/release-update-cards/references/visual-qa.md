# Visual QA is a release-review gate

From the worktree, after building the standalone page:

    node .agents/skills/release-update-cards/scripts/visual-qa.mjs <cards-review.html> <scratch-qa-dir>

Requires Node 22+ and local Chromium (set CHROME_BIN when not discoverable). The runner launches a disposable profile with external requests blocked. It never attaches to Electron or your browser. It plays every card in both locales with normal/reduced motion, exercises navigation/replay, captures settled JPEG frames and writes qa.json. Nonzero exit or incomplete runs are not a pass. Browser binaries and generated bundles need not be vendored in the skill.

Then **open the deliverable and read it at normal speed**. Watch once without the notes. From the full frame alone, can you explain where to start, what happened, and where to read the result? Switch locale, theme and a narrower window; replay the same card and navigate away during input. Compare against the component's actual behavior. Keep failed observations in your report until a new build passes.

| Check | Pass condition |
|---|---|
| Position & crop | Actual target is visible in the stage and viewport; text is complete in both locales, including wrapped lines. Measure after committed state changes; no stale rect from card entry. |
| Continuity | One intentional transition at a time; no bounce to wide, repeated reset during render, jitter on resize or pointer on a neighboring control. |
| Input & reading | Partial prefixes are visible in order, final text readable before submit. Reading hold starts after text and camera finish. |
| State & action | Check the real control's changed attribute, destination, output or bound text. A marker, fixture number, label or click count by itself is not evidence of real behavior. |
| Ending | Motion stops on the promised relationship/result. Check it again after a hold; a looping product preview needs a suitable static adapter if its result drifts. |
| Isolation | A new card/locale/replay starts from its initial state; late callbacks, pointers, transforms and text do not cross over. |
| Reduced motion | Same takeaway at first paint after initialization; no animated route, simulated click, prefix typing, stale intro, or disappearing result. |

Record the exact product revision, skill revision or source fingerprint, file, viewport and browser; summarize number of completed runs, failed cards/beats, screenshot and trace paths. Separate browser-proven facts from editorial judgments and real host actions not tested. If the environment cannot render, deliver a **draft**, not a visually approved page. The reviewer responsible for sign-off watches the result; a fixture author's assurance is not a substitute.
