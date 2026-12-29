/**
 * Longest suggestion text the host keeps, in characters. Longer text is cut;
 * the composer draws it in one line with an ellipsis either way.
 */
export const PLUGIN_COMPOSER_SUGGESTION_MAX_CHARS = 200;
/** Lifetime of one suggestion when `ttlMs` is omitted, in milliseconds. */
export const PLUGIN_COMPOSER_SUGGESTION_TTL_MS = 120_000;
/** Shortest and longest lifetime a caller may ask for, in milliseconds. */
export const PLUGIN_COMPOSER_SUGGESTION_TTL_MIN_MS = 1_000;
export const PLUGIN_COMPOSER_SUGGESTION_TTL_MAX_MS = 600_000;

/**
 * `pi.composer.suggest`: one dismissible line the composer shows in its
 * placeholder layer while the draft is empty (`composer.suggest`).
 *
 * `sessionId` and `turnId` are the ones the plugin learned from
 * `session:turnEnded`. The host shows the text only while that session is
 * still the one on screen, no newer turn has started, and the draft is empty,
 * so an answer that took a model request to produce cannot surface in a place
 * the user already left. `text` is one line: the host folds line breaks and
 * runs of whitespace into single spaces and cuts the result at
 * `PLUGIN_COMPOSER_SUGGESTION_MAX_CHARS`. `ttlMs` defaults to
 * `PLUGIN_COMPOSER_SUGGESTION_TTL_MS` and is clamped into
 * `PLUGIN_COMPOSER_SUGGESTION_TTL_MIN_MS`..`PLUGIN_COMPOSER_SUGGESTION_TTL_MAX_MS`.
 */
export type PluginComposerSuggestInput = {
  readonly sessionId: string;
  /** The turn the suggestion belongs to; a older turn that already ran is stale. */
  readonly turnId?: string;
  readonly text: string;
  readonly ttlMs?: number;
};

/**
 * Why a suggestion is not on screen.
 * - `session-not-visible`: that session is not the one the user is looking at.
 * - `draft-not-empty`: the composer already holds text or an attachment.
 * - `stale-turn`: the session has run a newer turn since `turnId`, so the
 *   suggestion would arrive about a moment that is already over.
 * - `replaced`: a newer suggestion took the slot before this one was answered.
 * - `unsupported`: nothing could take it — no window, no composer mounted, or
 *   the shell did not answer in time.
 */
export const PLUGIN_COMPOSER_SUGGESTION_REFUSALS = [
  "session-not-visible",
  "draft-not-empty",
  "stale-turn",
  "replaced",
  "unsupported",
] as const;

export type PluginComposerSuggestionRefusal =
  (typeof PLUGIN_COMPOSER_SUGGESTION_REFUSALS)[number];

/**
 * `pi.composer.suggest` answer. A place that will not show the text is not an
 * error: `shown: false` and a `reason` let a plugin log the miss and decide
 * whether to spend another completion. Only malformed input throws —
 * `INVALID_PARAMS`, like every other host API.
 */
export type PluginComposerSuggestResult =
  | { readonly shown: true }
  | { readonly shown: false; readonly reason: PluginComposerSuggestionRefusal };

/**
 * `pi.composer.clearSuggestion`: drop this plugin's offers, optionally scoped to one session.
 */
export type PluginComposerClearSuggestionInput = { readonly sessionId?: string };

export type PluginComposerSuggestionTargetInput = {
  sessionId: string;
  turnId: string;
  retainForSession?: boolean;
  replaceRequestId?: string;
};
export type PluginComposerSuggestCandidatesInput = {
  target: string;
  candidates: readonly string[];
  ttlMs?: number;
  controls?: { navigate?: boolean; regenerate?: boolean };
};
