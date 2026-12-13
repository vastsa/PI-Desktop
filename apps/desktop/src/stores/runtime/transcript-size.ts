import type { UiMessage } from "@pi-desktop/shared";

const estimates = new WeakMap<UiMessage[], number>();
const ceiling = 16 * 1024 * 1024;

/**
 * Conservative cache weight for an immutable snapshot, including nested tool
 * data. Count UTF-16 code units without serializing a second copy. Saturate
 * above the largest cache budget on very large or pathological payloads.
 */
export function estimateTranscriptBytes(rows: UiMessage[]): number {
  const known = estimates.get(rows);
  if (known !== undefined) return known;
  let bytes = 0;
  let visited = 0;
  function visit(value: unknown, depth: number): void {
    if (depth > 32 || ++visited > 100_000) {
      bytes = ceiling + 1;
    } else if (typeof value === "string") {
      bytes += 16 + value.length * 2;
    } else if (value === null || typeof value !== "object") {
      bytes += 8;
    } else if (Array.isArray(value)) {
      bytes += 32 + value.length * 8;
      for (const item of value) {
        if (bytes > ceiling) return;
        visit(item, depth + 1);
      }
    } else {
      bytes += 32;
      for (const key in value) {
        if (bytes > ceiling) return;
        if (!Object.hasOwn(value, key)) continue;
        bytes += 16 + key.length * 2;
        visit((value as Record<string, unknown>)[key], depth + 1);
      }
    }
  }
  visit(rows, 0);
  estimates.set(rows, bytes);
  return bytes;
}
