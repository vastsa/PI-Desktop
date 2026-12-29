# PR #2765 — Linux rendering evidence (static CSS harness)

Headless-browser captures of the strip between the conversation topbar's
right edge and the window controls, on Linux, with the work panel closed.

- `shots/prefix-strip.png` — with the `.app-shell:not(:has(.work-panel))
  .conversation-topbar::after` cover strip removed: scrolling transcript
  text leaks through the gap (clipped fragments visible next to Export).
- `shots/fix-strip.png` — with the branch's strip rule applied: the band is
  uniformly covered; `document.elementFromPoint()` in the gap resolves to
  the topbar (with the strip painted) instead of transcript text.

Harness: repository CSS bundled into a static page (`data-platform="linux"`,
work panel closed, transcript scrolled mid-way). Not a full app run.
