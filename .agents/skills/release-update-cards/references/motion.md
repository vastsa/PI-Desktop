# Direct the explanation before timing it

Write the design in the scratch review packet, one row per shot. Someone reading only this table should know what the viewer learns and be able to reject an unnecessary camera move.

| Viewer question / intended takeaway | Entry condition / prior knowledge | Real target & useful surrounding context | Move and why | Action & visible state change | Time to move / operate / read in each locale | Exit evidence / ending |
|---|---|---|---|---|---|---|

Start with a wide view for a complex surface. A tiny control can justify a fast close-up; don't zoom a long paragraph until it fills the frame and clips. Adjacent controls usually need a pan, not wide → zoom → wide again. If a result cannot be read, cut a shot before cutting the reading hold. End wide only when the relationship matters; otherwise stay on the useful result.

## Worked direction: input → reply → first token

1. Establish the empty composer and its position. Exit once input and send are legible together.
2. Push into the input area, then type. Fit **the finished sentence** in both locales. Wait for typing completion, then a separate reading hold.
3. Pan to the actual send control, then operate it, not its enclosing toolbar. Show a visible consequence. Do not send with the last keystroke.
4. Pull out to reveal output in context. A measured latency is not itself the reply. Do not present a fixture as a live provider measurement.
5. After the first output exists, frame the rendered TTFT string. Measure the current line(s), not the empty placeholder; hold for the slower locale.
6. Return wide without erasing the result. Stop. The reader should be able to locate both the place they acted and the evidence of what happened.

## Executable contract

The [schema](../schemas/scene.v1.json) is read by the builder. The examples in [the library](../demos/cards.json) are executable, not pseudocode. No scene = no directed motion. A product preview may still have its own behavior. For a static example use a genuinely static surface.

- `version: 1, purpose, beats, reducedMotion`. Each beat has a unique id, a label for notes, an observable entry/exit description, `moveMs` and `holdMs`. Add a machine-checkable `expect` (stage selector, optional localized text or attribute/value) for consequential outcomes. Descriptions are for editorial review; they are not executable predicates.
- A beat starts only after the preceding beat exits. Optional `at` is a planned offset in milliseconds, never a timer allowed to cut off an earlier operation. Overlaps in either language are rejected. Commit a shallow `state` patch → measure the mounted target → finish the camera move → type or activate → check result → hold → check again. Browser overhead can extend the clock; never catch up by skipping text. A state-changing action that replaces a camera target should frame a stable container or explicitly move to the destination next.
- Omit `camera` to keep framing. `camera: {}` returns wide. Otherwise use a stage-scoped selector, desired scale (0.6–2) and optionally `text: true` to use live text bounds. Missing, hidden or clipped targets fail the browser gate. Range measurement cannot reveal CSS line-clamped content as readable; inspect actual frames too.
- `type: {field, text: {en, "zh-CN"}, unit, intervalMs: {en, "zh-CN"}}` writes a top-level fixture field, starting after the move. Use `grapheme` for Chinese or mixed emoji; `word` for long phrases where word pacing reads better. The engine segments with the current locale, emits `typed` after the complete string appears, then starts the hold. Don't encode prefixes as successive beats.
- `activate` addresses a real, enabled, local stage button. The pointer lands on it after settling. Optional `pointer` or `underline` emphasizes a target; neither proves an action occurred. Never trigger host navigation, network or real settings writes. Verify the outcome, not just the press.
- `reducedMotion: {state, camera?, expect?}` is an independent, meaningful result. No click, animation or typing runs to reach it. If the ordinary preview loops and has no stable result, use a real controlled component with isolated fixture state, or choose a different surface. Never claim that passing an unknown React prop controls a component.
- **Migrating old drafts:** replace `shots` or timestamp-only beats with explicit entry, move, action, read and exit. Replace `reducedMotion: "result"` with a specified state/target. Both embedded plans and sidecar plans use the same validation and notes. Unknown legacy fields are errors, not compatibility playback.

## Driven draft stages

A dry run against a real product component may need state that the shipping preview does not accept. Set the draft card metadata's `stageKey` and explicitly pass `--stage-module path/to/ReviewStage.tsx`. The trusted local module exports `ReviewStage({id,lang,state})`. It mounts real components in the stack, supplies only fixture data at host/provider edges, and exposes the declared field through the real control. JSON cannot name executable files. Library-only examples use `demoStage: true` instead. Neither adapter is an implicit extension of the shipped product API.

## Timing is a hypothesis

Choose timings from the actual content. A short label may need only a few hundred milliseconds to settle; count reading time **after** input and camera movement finish. For a sentence, read it aloud at an unhurried pace in both languages and use the slower hold. Preserve the relation between label and number, not just the number. Inspect the real stage size, wraps, controls, text balance and inner overflow. Change crop or split a sentence before shrinking a target below legibility.

The examples are starting points, not universal speed or scale defaults. Record verified viewport, locale, target, requested/actual scale, move and uninterrupted reading hold in the QA packet; keep only tested settings in the [field notes](framing-notes.md).
