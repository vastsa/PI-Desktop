# Field notes: what has been measured

A zoom number by itself is not reusable. Record the product revision, stage, viewport, locale, target, maximum scale, full-text width/height, transition and **uninterrupted** hold. Keep a result only when its normal and reduced versions both pass. A new label or narrower window invalidates a previous fit.

## Reproducible geometry probe

The real Chromium test in `tests/camera.browser.test.mjs` uses a 360 × 200 viewport inside the page, a 130 px line box, 16/22 px text and a requested scale of 1.6. It first focuses the rendered bounds of “Hi”, then replaces the text with a longer Chinese sentence. It checks that wrapping increases the measured height, that the new text stays centered to within one CSS pixel, and that clipping and target removal fail the check. **Reuse the measurement technique, not 1.6 as a default.** This probe is not evidence for the legibility of a release card.

## Production reference frames

Use the actual beats in `demos/cards.json` with the run notes in the gallery. Prefer the **lowest** scale that distinguishes an icon from its neighbors. Frame the result with its unit or label, not a naked number. For controls near a corner, leave the adjacent control visible if it explains state; for multiline copy, pan or stay wide rather than cutting the last line. Never extrapolate hold times from a shorter translation.
