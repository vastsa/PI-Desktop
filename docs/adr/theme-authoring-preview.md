# ADR: Isolated theme authoring and time-limited trials

- Status: Proposed
- Related: [Runtime theme APIs](0260-plugin-runtime-theme-apis.md)

## Context

A token-only replica cannot predict how the CSS cascade affects real tool rows.
Letting a plugin inspect a live chat would expose unrelated user content. A
trial theme could also hide the controls needed to undo it.

## Decision

The desktop renders synthetic scenes with production components in a hidden,
sandboxed renderer without the application preload. The plugin receives catalog
IDs, geometry, matched CSS and optional captures, never a window handle.
Preview and registration share CSS validation. Because a capture can reveal
local file contents, preview limits file references to the calling plugin's
data directory and forwards only addresses resolved for that request.

A [trial](../spec/07-plugins/plugin-theme-trial.md) changes presentation only.
The host asks for confirmation in a separate window that the theme cannot style.
Only confirmation commits the preference. Failure, cancellation or expiration
leaves the previous preference intact.

Layout focus is opt-in per view; the shell owns the layout snapshot. A visible
view can offer a short design reference with `composer.suggest`; the user decides
whether to accept and send it.

## Consequences

Each active author needs a bounded renderer. The host serializes requests and
releases idle renderers and those whose owners unload. Existing installation
and selection remain compatible. Older hosts may omit the new methods; plugins
must not substitute a permanent theme change for an unavailable trial. The
editor, project formats and migrations remain outside the desktop.
