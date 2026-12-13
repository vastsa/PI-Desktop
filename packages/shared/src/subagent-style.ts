import type { SubagentStyle } from "./types/settings.js";

/** The retired composer avatar row; stored values still read as `rows`. */
const LEGACY_BAR_STYLE = "bar";

export function isSubagentStyle(value: unknown): value is SubagentStyle {
  return value === "transcript" || value === "rows";
}

/** Older or unknown settings retain the topology; nothing is written back. */
export function resolveSubagentStyle(settings?: { readonly subagentStyle?: unknown } | null): SubagentStyle {
  const style = settings?.subagentStyle;
  return style === "rows" || style === LEGACY_BAR_STYLE ? "rows" : "transcript";
}
