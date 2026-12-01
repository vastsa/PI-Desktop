/**
 * Preset ladders for the model binding's context-window and max-output
 * fields (Settings → Agent → a model's Advanced sheet, #202). Clicking a
 * preset writes the token count into the numeric input; the input stays
 * hand-editable, and the chip matching the current value highlights.
 * The shortcuts cover representative models.dev limits; they are not binding
 * defaults. `k`/`M` use decimal units, and `Ki`/`Mi` use binary units.
 */

export type LimitPreset = { label: string; tokens: number };

export const CONTEXT_WINDOW_PRESETS: readonly LimitPreset[] = [
  { label: "200k", tokens: 200_000 },
  { label: "400k", tokens: 400_000 },
  { label: "1M", tokens: 1_000_000 },
  { label: "1Mi", tokens: 1_048_576 },
  { label: "1.05M", tokens: 1_050_000 },
];

export const MAX_OUTPUT_PRESETS: readonly LimitPreset[] = [
  { label: "8Ki", tokens: 8_192 },
  { label: "64k", tokens: 64_000 },
  { label: "64Ki", tokens: 65_536 },
  { label: "128k", tokens: 128_000 },
  { label: "384Ki", tokens: 393_216 },
];

/** Index of the preset whose token count equals `value`; -1 when none does. */
export function matchPresetIndex(
  presets: readonly LimitPreset[],
  value: number | null | undefined,
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return -1;
  }
  return presets.findIndex((preset) => preset.tokens === value);
}
