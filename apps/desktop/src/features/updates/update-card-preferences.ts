import type { UpdateCardRecord } from "./update-card-model";

/*
 * Renderer-local memory for the release update cards.
 *
 * Whether this window already showed a release's cards is presentation state,
 * so it stays in localStorage next to the startup-guide marker and never in
 * host-owned settings. A blocked or corrupt store degrades to "not shown".
 */

/**
 * Legacy key: the record first shipped with the release announcement. Keeping
 * the key means a release already seen as an announcement is not repeated as
 * cards after upgrading.
 */
export const UPDATE_CARDS_STORAGE_KEY = "pi.desktop.announcement";

function storage(): Storage | null {
  try {
    return typeof globalThis !== "undefined" && "localStorage" in globalThis
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}

function read(key: string): unknown {
  try {
    const value = storage()?.getItem(key);
    return value ? JSON.parse(value) : undefined;
  } catch {
    return undefined;
  }
}

function write(key: string, value: unknown): void {
  try {
    storage()?.setItem(key, JSON.stringify(value));
  } catch {
    // A full or blocked store only means the cards may show again.
  }
}

export function loadUpdateCardsRecord(): UpdateCardRecord {
  const value = read(UPDATE_CARDS_STORAGE_KEY);
  const ids =
    value && typeof value === "object"
      ? (value as { shownIds?: unknown }).shownIds
      : undefined;
  return {
    shownIds: Array.isArray(ids)
      ? ids.filter((id): id is string => typeof id === "string")
      : [],
  };
}

export function saveUpdateCardsRecord(record: UpdateCardRecord): void {
  write(UPDATE_CARDS_STORAGE_KEY, { shownIds: record.shownIds });
}
