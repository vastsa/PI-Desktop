# ADR 0180: Custom global UI type scale

- Status: Accepted (amended 2026-12-20: the interface and reply type scales are
  separate axes)
- Date: 2026-09-08
- Related: D343, ADR 0083, `04-ux/06-settings-ia.md`

## Context

The `--text-*` ramp is a frozen set of product sizes, and Zoom In / Zoom Out scale
the whole window including layout and controls, so a user who wants denser or
larger type had no remembered preference that keeps body, chrome, and headings in
proportion. An earlier draft remapped only the transcript and composer from a px
value, which left other surfaces at product size.

The original decision scaled every consumer of the ramp from one root control.
Reading comfort is a per-surface preference, though: enlarging menus and buttons
must not resize the AI reply, and enlarging the reply must not move chrome.

## Decision

1. **Settings → Appearance** has two rows over one control (four cup presets:
   Tall 85% / Grande 100% / Venti 115% / Trenta 125%, above a percentage slider;
   valid values 80%–150% in 2.5% steps, absent means 100%):
   **Interface text size** owns the interface ramp, **Reply text size** owns the
   reply ramp.
2. **Persistence** is the optional `AppSettings.fontScale` for the interface axis
   and `AppSettings.fontScaleReply` for the reply axis, both rejected at the
   renderer edge on invalid writes and clamped through `normalizeFontScale` on
   read, with no protocol or schema version bump. Every settings write records
   `typographyAxesVersion`, so the legacy pin below applies only to documents
   written before the split.
3. **Application** is per axis:
   - the interface axis sets `--font-scale` on `document.documentElement`; every
     `--text-*` token and `--leading-row` becomes
     `calc(<product px> * var(--font-scale))`, and shared Lucide wrappers scale
     glyphs the same way;
   - the reply axis sets `--font-scale-reply`. A custom property substitutes its
     `var()` references on the element that declares it, so `--text-*` computed
     on `:root` cannot be re-resolved by rebinding `--font-scale` on a
     descendant: the reply scope (`.prose-chat` and the prompt bubble) therefore
     re-declares the whole ramp against `--font-scale-reply` in
     `styles/tokens.css`. The reply body, the code inside it, and the prompt
     bubble follow only the reply axis.
4. **Migration.** A document without `typographyAxesVersion` that stored only
   `fontScale` (or the retired px field) rendered its transcript at that scale;
   settings normalization pins the same value into `fontScaleReply` once on
   read, keeping that installation's transcript size without re-coupling the
   axes. Documents with the marker are never pinned, so a restored backup,
   config-sync import, or partial Host write is not mistaken for legacy data.
5. **Zoom stays independent** and composes with both scales.

## Consequences

- Two controls scale the frozen ramp per surface while keeping relative steps;
  an interface scale change never resizes the transcript.
- Users choose a scale, never a px number that only matches `--text-base`.
- Compact chrome grows too, so rows with a fixed px height may feel tighter; the
  150% cap bounds that.
- Portable config sync and backups carry `replyFontFamily`, `fontScaleReply`,
  and `typographyAxesVersion` with the interface typography fields; a bundle
  captured before the split carries none of them and is applied as legacy data,
  so the receiving build pins it from that bundle's interface scale.

## Alternatives

- Remap only `.thread-wrap` and `.composer-dock` — rejected: two type sizes in one
  window, and a px number is still required.
- Use Zoom In/Out as the type preference — rejected: it scales layout with text.
- Re-declare the reply ramp by rebinding `--font-scale` alone — rejected: the
  root-computed `--text-*` steps stay at the interface factor.
- Infer the legacy split from field absence without a persisted marker —
  rejected: a restore or partial write would be pinned to the interface scale.
