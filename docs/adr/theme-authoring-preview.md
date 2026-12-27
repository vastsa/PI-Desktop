# Isolated theme authoring and time-limited trials

Status: proposed for integration. Related: ADR 0260.

A token-only replica cannot predict the cascade on real tool rows. Letting a plugin inspect a live chat would also expose unrelated user content. Instead the desktop owns a hidden sandboxed renderer with no application preload. It renders synthetic scenes with production components. The plugin receives catalog IDs, geometry, matched CSS and optional captures, never a window handle. This costs one bounded renderer per active author; serialize requests and release idle renderers and unloaded owners.

Preview and registration share CSS validation. A screenshot can reveal local bytes, so preview limits file references to the calling plugin's data directory and forwards only the addresses resolved for that request. Existing theme installation and selection remain compatible. Selection via a trial changes only the presentation until the user accepts in a separate window, not styled by the theme. A failed or cancelled trial must leave the previous preference intact. Layout focus is opt-in per view; the shell owns the snapshot. A visible view can offer a short design reference with composer.suggest; the user decides whether to accept and send it.

Older hosts can omit the new methods. Consumers must not substitute a permanent theme change when a trial is unavailable. The editor, migration and project formats stay outside the desktop.
