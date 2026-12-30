/**
 * Pure rules for the release update-card stack — the surface that replaced the
 * release announcement dialog.
 *
 * A stack is one release's worth of cards. The user walks forward with the
 * down button; the same button turns into Close once the last card is reached,
 * so a stack can only be retired after it has actually been read. Nothing else
 * (links, Settings, plugin pages) closes it.
 */
import type { SettingsTabId } from "../../lib/settings-search";

/** Where a card's call to action takes the user. */
export type UpdateCardLink =
  /** Settings is a modal: the stack hides behind it and returns when it closes. */
  | { kind: "settings"; tab: SettingsTabId; anchor?: string }
  /** A built-in page. */
  | { kind: "page"; page: "chat" | "scheduled" | "plugins" }
  /** A plugin page, addressed as `<pluginId>/<viewId>`. */
  | { kind: "plugin"; ref: string }
  /** The system browser; only `https:` reaches it. */
  | { kind: "external"; url: string };

export type UpdateCardPreviewKind =
  | { topic: import("./content/stable-0252").StableTopic; zh: boolean }
  | "usage"
  | "archive"
  | "context"
  | "preview"
  | "cookies"
  | "composer"
  | "thinking"
  | "goal"
  | "recent"
  | "browser"
  | "files"
  | "memoryNew"
  | "memoryBuiltin"
  | "none";

/** Attribution for the change a card describes. */
export type UpdateCardCredit = {
  /** GitHub handle including the leading `@`. */
  author: string;
  authorUrl: string;
  /** e.g. `PR #2816`. */
  label: string;
  url: string;
  /** Optional trailing note, e.g. the issue it closed. */
  note?: string;
};

export type UpdateCard = {
  id: string;
  /** Category chip, e.g. `新增 · 对话`. */
  tag: string;
  title: string;
  /** Short paragraphs; the card lays them out with a measure limit. */
  paragraphs: readonly string[];
  credit?: UpdateCardCredit;
  action?: { label: string; target: UpdateCardLink };
  preview: UpdateCardPreviewKind;
  /**
   * The crop needs more room than a description paragraph is worth: the card
   * keeps its size and gives the taller stage the space instead.
   */
  roomy?: boolean;
};

export type UpdateCardStack = {
  /** Release id, e.g. `0.25.0-beta.3`. Each id is shown at most once. */
  id: string;
  cards: readonly UpdateCard[];
};

/** Release ids whose stack this renderer has already shown. */
export type UpdateCardRecord = {
  shownIds: readonly string[];
};

/** Older releases can never be shipped again; keep the record bounded. */
export const UPDATE_CARD_HISTORY_LIMIT = 20;

/** A release ships its stack once, and only when it actually has cards. */
export function shouldShowUpdateCards(
  stack: UpdateCardStack | null,
  record: UpdateCardRecord,
): boolean {
  return stack !== null && stack.cards.length > 0 && !record.shownIds.includes(stack.id);
}

export function updateCardsShown(
  stack: UpdateCardStack,
  record: UpdateCardRecord,
): UpdateCardRecord {
  if (record.shownIds.includes(stack.id)) return record;
  return {
    shownIds: [...record.shownIds, stack.id].slice(-UPDATE_CARD_HISTORY_LIMIT),
  };
}

export type UpdateCardNav = {
  index: number;
  count: number;
  /** Nothing above the first card, so Up is disabled there. */
  canGoUp: boolean;
  /** Walks forward; at the last card this is the Close action instead. */
  canGoDown: boolean;
  /** Close unlocks only on the last card. */
  canClose: boolean;
  /** Cards left after the current one. */
  remaining: number;
};

export function clampUpdateCardIndex(index: number, count: number): number {
  if (!Number.isFinite(index) || count <= 0) return 0;
  return Math.min(Math.max(Math.trunc(index), 0), count - 1);
}

/** The state of the two-button rail for the current card. */
export function updateCardNav(index: number, count: number): UpdateCardNav {
  const at = clampUpdateCardIndex(index, count);
  return {
    index: at,
    count,
    canGoUp: at > 0,
    canGoDown: at < count - 1,
    canClose: count > 0 && at === count - 1,
    remaining: Math.max(count - at - 1, 0),
  };
}

/** Step one card; out-of-range steps clamp instead of wrapping. */
export function stepUpdateCard(index: number, count: number, direction: -1 | 1): number {
  return clampUpdateCardIndex(index + direction, count);
}

/** Only `https:` links may leave the app; anything else is refused. */
export function safeExternalUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}
