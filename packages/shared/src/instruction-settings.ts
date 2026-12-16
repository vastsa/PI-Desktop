/** Default and bounds for the configurable global instruction byte limit. */
export const DEFAULT_MAX_GLOBAL_INSTRUCTION_BYTES = 32 * 1024;
export const MIN_MAX_GLOBAL_INSTRUCTION_BYTES = 1024;
export const MAX_MAX_GLOBAL_INSTRUCTION_BYTES = 1024 * 1024;

/**
 * Normalize the user-configured global instruction limit at the settings edge.
 * Invalid values read as the shipped 32 KiB default.
 */
export function normalizeMaxGlobalInstructionBytes(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < MIN_MAX_GLOBAL_INSTRUCTION_BYTES ||
    value > MAX_MAX_GLOBAL_INSTRUCTION_BYTES
  ) {
    return DEFAULT_MAX_GLOBAL_INSTRUCTION_BYTES;
  }
  return value;
}
