/**
 * Inline icons for the settings panel.
 *
 * A plugin view is sandboxed with no network and no asset pipeline of its own,
 * and the build inlines one HTML file, so a sprite or an icon font would mean
 * shipping a second format for fourteen glyphs. Inline SVG with
 * `currentColor` is the whole cost: the glyph inherits the surrounding ink,
 * including the muted and hover tones.
 *
 * They are 16px, 1.5px stroke, round caps — the weight the host's own chrome
 * uses. `size` exists only for the two places that need a different optical
 * weight (the nav rail and an empty-state illustration).
 */

import React from "react";

const PATHS = {
  // Capabilities
  sparkles: "M8 2.2 9.2 5.6 12.6 6.8 9.2 8 8 11.4 6.8 8 3.4 6.8 6.8 5.6z M12.6 10.5l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6z",
  wand: "M4 12 10.2 5.8 M8.6 3.2l.5 1.4 1.4.5-1.4.5-.5 1.4-.5-1.4-1.4-.5 1.4-.5z M11.4 8.2l.4 1 1 .4-1 .4-.4 1-.4-1-1-.4 1-.4z M13.2 2.4v1.8 M12.3 3.3h1.8",
  tag: "M3.4 8.1V4.2a.8.8 0 0 1 .8-.8h3.9c.2 0 .4.1.6.2l4.3 4.3a.9.9 0 0 1 0 1.3l-3.6 3.6a.9.9 0 0 1-1.3 0L3.6 8.7a.9.9 0 0 1-.2-.6Z M5.8 5.8h.9",
  brain: "M6.6 3.1a2 2 0 0 0-2 2c-.9.3-1.5 1.1-1.5 2 0 .5.2 1 .5 1.4-.3.4-.5.9-.5 1.4 0 1 .8 1.9 1.8 2.1.2 1 1.1 1.8 2.2 1.8.5 0 1-.2 1.4-.5V3.6a2.1 2.1 0 0 0-1.9-.5Z M9.4 3.1a2 2 0 0 1 2 2c.9.3 1.5 1.1 1.5 2 0 .5-.2 1-.5 1.4.3.4.5.9.5 1.4 0 1-.8 1.9-1.8 2.1-.2 1-1.1 1.8-2.2 1.8-.5 0-1-.2-1.4-.5",
  // Actions
  refresh: "M13 6.4A5 5 0 1 0 13 9.6 M13 3.2v3.2h-3.2",
  close: "M4 4l8 8 M12 4l-8 8",
  pencil: "M10.6 3.4a1.4 1.4 0 0 1 2 2L6.3 11.7l-2.6.6.6-2.6z",
  trash: "M3.4 5.2h9.2 M6.6 5.2V3.8h2.8v1.4 M4.6 5.2l.6 7.1c0 .5.4.9.9.9h3.8c.5 0 .9-.4.9-.9l.6-7.1 M6.8 7.6v3.2 M9.2 7.6v3.2",
  plus: "M8 3.6v8.8 M3.6 8h8.8",
  search: "M7.2 11.8a4.6 4.6 0 1 0 0-9.2 4.6 4.6 0 0 0 0 9.2Z M10.6 10.6l2.6 2.6",
  reset: "M3 6.4A5 5 0 1 1 3 9.6 M3 3.2v3.2h3.2",
  // Navigation
  sliders: "M3.2 5.2h4.4 M10.4 5.2h2.4 M3.2 10.8h2.4 M8.4 10.8h4.4 M9.4 3.6v3.2 M7.4 9.2v3.2",
  book: "M3.4 3.6h3a1.8 1.8 0 0 1 1.6 1v8a1.4 1.4 0 0 0-1.2-.8H3.4z M12.6 3.6h-3A1.8 1.8 0 0 0 8 4.6v8a1.4 1.4 0 0 1 1.2-.8h3.4z",
  shield: "M8 2.6 12.6 4.4v3.2c0 2.6-1.7 4.6-4.6 5.8-2.9-1.2-4.6-3.2-4.6-5.8V4.4z M6.2 7.8 7.6 9.2l2.6-2.6",
  info: "M8 11.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z M8 7.2v2 M8 5.5v.5",
  dot: "M8 10.4a2.4 2.4 0 1 0 0-4.8 2.4 2.4 0 0 0 0 4.8Z",
  folder: "M2.8 5.2V4.1c0-.5.4-.9.9-.9h2.6l1.2 1.4h4.8c.5 0 .9.4.9.9v6.3c0 .5-.4.9-.9.9H3.7a.9.9 0 0 1-.9-.9z",
  check: "M3.6 8.4 6.4 11.2l6-6.4",
  // Disclosure
  chevron: "M6.2 3.8 10.4 8l-4.2 4.2",
  alert: "M8 2.9 14 13H2z M8 6.4v3.2 M8 11.2v.5",
};

export function Icon({ name, size = 16, className, strokeWidth = 1.5 }) {
  const path = PATHS[name];
  if (!path) return null;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      {path.split(" M").map((segment, index) => (
        <path key={index} d={index === 0 ? segment : `M${segment}`} />
      ))}
    </svg>
  );
}
