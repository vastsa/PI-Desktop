import { APP_VERSION } from "@pi-desktop/shared";
import { stableCards } from "./content/stable-0252";
import beta5En from "./content/beta5-en";
import beta5ZhCN from "./content/beta5-zh-CN";
import en from "./content/en";
import zhCN from "./content/zh-CN";
import type { UpdateCard } from "./update-card-model";

/** One row of the File Manager preview. */
export type UpdateCardFileRow = {
  name: string;
  kind: "folder" | "file";
  /** Only surviving `.env` rows carry it today. */
  note?: "editable";
};

/** Everything a locale contributes to the surface. */
export type UpdateCardLocaleCopy = {
  cards: readonly UpdateCard[];
  preview: {
    composer: { idle: string; running: string; done: string };
    thinking: {
      text: string;
      on: string;
      off: string;
      /** Group caption above the two entries. */
      steps: string;
      /** The finished entry: one excerpt and its folded body. */
      settledExcerpt: string;
      settledBody: string;
      /** Painted inside the body while the live content is hidden. */
      hiddenNote: string;
    };
    /** The goal bar above the composer, plus the code line it ships with. */
    goal: {
      objective: string;
      codeLang: string;
      codeLine: string;
    };
    /** The sidebar's Recent sessions section and its drag handle. */
    recent: {
      /** `{{rows}}`: rows the dragged height shows. */
      height: string;
      folded: string;
      note: string;
      sessions: readonly {
        title: string;
        project?: string;
        time: string;
        source?: string;
        active?: boolean;
      }[];
    };
    browser: {
      audible: string;
      muted: string;
      tabA: string;
      tabB: string;
      title: string;
      subtitle: string;
      tracks: readonly string[];
    };
    files: {
      ready: string;
      root: string;
      editable: string;
      drop: string;
      rows: readonly UpdateCardFileRow[];
    };
    /** The plugin's memory page: list on the left, the read view on the right. */
    memoryNew: {
      panel: string;
      scope: string;
      create: string;
      edit: string;
      entries: readonly { title: string; body: string }[];
    };
    /** The built-in memory policy: a level that fills, then gets compacted. */
    memoryBuiltin: {
      policyTag: string;
      policySource: string;
      level: string;
      model: string;
      usageFull: string;
      usageAfter: string;
      full: string;
      compacted: string;
      limits: string;
      limitsNote: string;
    };
  };
};

/** One release that ships update cards. */
export type UpdateCardRelease = {
  /** The release version; also the content key and the once-per-release id. */
  id: string;
  /** Still ahead of the user: Settings → About marks the row as upcoming. */
  upcoming?: boolean;
};

/**
 * The releases whose cards this build ships, newest first.
 *
 * `[]` keeps the surface off — the normal state. Add an entry only when a
 * release carries user-visible changes worth a card, and give it the release
 * version so each stack is decided once. Older entries stay listed (and
 * re-openable) until they fall out of `UPDATE_CARD_LIST_LIMIT`.
 */
export function stableRelease(version: string): UpdateCardRelease {
  return { id: "0.25.2", upcoming: version.startsWith("0.25.2-") };
}

export const RELEASE_UPDATE_CARDS: readonly UpdateCardRelease[] = [
  stableRelease(APP_VERSION),
  { id: "0.25.0-beta.5" },
  { id: "0.25.0-beta.3" },
];

/**
 * Card copy per release id and locale. English is required and is the
 * baseline; a locale without an entry falls back to it.
 */
const CONTENT: Record<string, Record<string, UpdateCardLocaleCopy>> = {
  "0.25.2": {
    en: { cards: stableCards(false), preview: en.preview },
    "zh-CN": { cards: stableCards(true), preview: zhCN.preview },
  },
  "0.25.0-beta.5": {
    en: { cards: beta5En, preview: en.preview },
    "zh-CN": { cards: beta5ZhCN, preview: zhCN.preview },
  },
  "0.25.0-beta.3": {
    en,
    "zh-CN": zhCN,
  },
};

/** How many releases Settings → About lists. */
export const UPDATE_CARD_LIST_LIMIT = 5;

/**
 * Content locale candidates, most specific first: `zh-TW` → `zh-TW`, `zh`,
 * then English as the release baseline.
 */
export function updateCardLocaleCandidates(language: string | undefined): string[] {
  const candidates: string[] = [];
  const push = (value: string) => {
    if (value && !candidates.includes(value)) candidates.push(value);
  };
  if (language) {
    push(language);
    push(language.split("-")[0] ?? "");
  }
  push("en");
  return candidates;
}

export type ResolvedUpdateCards = {
  id: string;
  upcoming: boolean;
  copy: UpdateCardLocaleCopy;
};

/** The copy this renderer can actually show for a release, or null. */
export function resolveUpdateCards(
  release: UpdateCardRelease | null,
  language: string | undefined,
): ResolvedUpdateCards | null {
  if (!release) return null;
  const byLocale = CONTENT[release.id];
  if (!byLocale) return null;
  const locale = updateCardLocaleCandidates(language).find((candidate) => candidate in byLocale);
  if (!locale) return null;
  const copy = byLocale[locale];
  return copy.cards.length > 0
    ? { id: release.id, upcoming: release.upcoming === true, copy }
    : null;
}

/**
 * The releases Settings → About lists, newest first and capped: a release
 * without cards is skipped instead of leaving an empty row.
 */
export function updateCardReleaseList(
  releases: readonly UpdateCardRelease[],
  language: string | undefined,
  limit: number = UPDATE_CARD_LIST_LIMIT,
): ResolvedUpdateCards[] {
  const listed: ResolvedUpdateCards[] = [];
  for (const release of releases) {
    if (listed.length >= limit) break;
    const resolved = resolveUpdateCards(release, language);
    if (resolved) listed.push(resolved);
  }
  return listed;
}

/**
 * The release a launch should show by itself: the newest one whose cards this
 * renderer has not shown yet. Null once every shipped release was seen, which
 * is the normal state after the first launch of a release.
 */
export function nextUpdateCardRelease(
  releases: readonly UpdateCardRelease[],
  shownIds: readonly string[],
  language: string | undefined,
): ResolvedUpdateCards | null {
  for (const release of releases) {
    if (release.upcoming || shownIds.includes(release.id)) continue;
    const resolved = resolveUpdateCards(release, language);
    if (resolved) return resolved;
  }
  return null;
}

/**
 * What a replay request from Settings → About should open. An id this build no
 * longer ships resolves to null, so the request ends instead of looping.
 */
export function updateCardRequestTarget(
  requested: string | null,
  language: string | undefined,
): ResolvedUpdateCards | null {
  const release = RELEASE_UPDATE_CARDS.find(({ id }) => id === requested);
  return resolveUpdateCards(release ?? null, language);
}
