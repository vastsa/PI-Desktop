/**
 * The merged `/` command source (builtin + template + plugin + extension + MCP
 * + skill) behind one short TTL cache, shared by the composer menu and the
 * send-time resolver.
 *
 * The cache lives outside React so the launch pre-warm (#1543) can seed it
 * before the user types the first `/`: the host assembles that list from a cold
 * MCP/skill read, so paying for it on the keystroke is what made the menu feel
 * absent on a fresh launch.
 */
import { GEN_UI_SKILL_ID, type ComposerCommand } from "@pi-desktop/shared";
import { api } from "./api";

/**
 * The menu's view of the workspace list for one session. Session-specific
 * omissions happen here rather than in the source: a remote session cannot
 * render inline visualizations, so its runtime never receives the visualize
 * skill and the menu must not offer it either.
 */
export function commandsForSession(
  commands: ComposerCommand[],
  { remote }: { remote: boolean },
): ComposerCommand[] {
  if (!remote) return commands;
  return commands.filter(
    (command) => !(command.kind === "skill" && command.skillId === GEN_UI_SKILL_ID),
  );
}

/** Menu and resolver share one window; both re-read after it lapses. */
const SOURCE_TTL_MS = 10_000;
/** Attempts spend their wait on a booting sidecar, so keep the cadence short. */
const PREWARM_RETRY_MS = 2_000;
const PREWARM_MAX_ATTEMPTS = 10;

/**
 * Cache identity. A mode switch must not be served the previous mode's skill
 * list, so the mode is part of the key rather than a filter applied afterwards
 * (issue #2544 §3: the stale selection can never be offered again).
 */
type CommandTarget = { sessionId?: string; remote: boolean };
type CommandCache = { key: string; at: number; commands: ComposerCommand[] };

let cache: CommandCache | null = null;

export function cachedSkillTitle(key: string, mode: string, skillId: string, sessionId?: string): string | undefined {
  if (cache?.key !== cacheKey(key, mode, sessionId)) return undefined;
  return cache.commands.find(command => command.kind === "skill" && command.skillId === skillId)?.title;
}

let inFlight: { key: string; promise: Promise<ComposerCommand[]> } | null = null;
/** Read order of the last cache write, so a late answer cannot win. */
let cacheWriteSeq = 0;

const cacheKey = (key: string, mode: string, sessionId?: string): string =>
  JSON.stringify([key, mode, mode === "ptc" ? sessionId : undefined]);

/**
 * The warm list for `key`, or `null` when the cache is cold, holds another
 * workspace, or was read for a different mode. Callers treat `null` as "read
 * the source".
 */
export function readComposerCommandsCache(
  key: string,
  now = Date.now(),
  mode = "",
  sessionId?: string,
): ComposerCommand[] | null {
  if (!cache || cache.key !== cacheKey(key, mode, sessionId) || now - cache.at >= SOURCE_TTL_MS) {
    return null;
  }
  return cache.commands;
}

/**
 * Read the source, sharing one RPC between concurrent callers (the pre-warm and
 * a typed `/` can overlap). A failed read leaves the cache cold, so the next
 * attempt re-reads instead of serving an empty menu forever. `mode` asks the
 * host for that mode's private skills as well.
 */
export function fetchComposerCommands(key: string, mode = "", target?: CommandTarget): Promise<ComposerCommand[]> {
  // A remote Host can disconnect, reconnect or change its catalog without a
  // renderer event. Share overlapping requests only, never a settled result.
  const cached = target?.remote ? null : readComposerCommandsCache(key, Date.now(), mode, target?.sessionId);
  if (cached) return Promise.resolve(cached);
  const entry = cacheKey(key, mode, target?.sessionId);
  const identity = JSON.stringify([entry, target?.sessionId, target?.remote]);
  if (inFlight && inFlight.key === identity) return inFlight.promise;
  const seq = ++cacheWriteSeq;
  const tracked = api
    .composerCommands(target?.sessionId ? { mode, sessionId: target.sessionId } : mode ? { mode } : undefined)
    .then((res) => {
      // A read that started later owns the cache: a late answer for a previous
      // workspace or mode must not re-cold the current one.
      if (!target?.remote && cacheWriteSeq === seq) {
        cache = { key: entry, at: Date.now(), commands: res.commands };
      }
      return res.commands;
    })
    .finally(() => {
      // Identity, not key: an older read for the same key must not clear the
      // newer one that replaced it in `inFlight`.
      if (inFlight?.promise === tracked) inFlight = null;
    });
  inFlight = { key: identity, promise: tracked };
  return tracked;
}

/**
 * Seed the cache while the app starts, so the first `/` of a session opens
 * without a host round trip (#1543). A launch races a booting sidecar, so a
 * failed attempt retries on a short cadence; the lazy menu path stays the
 * fallback and the host list is re-read once the TTL lapses either way.
 *
 * A remote target is never warmed: its answer is not cached (the remote Host
 * can change without a renderer event), so a warm read would be discarded and
 * the menu would scan the remote workspace again anyway.
 *
 * @returns the cancel handle for the caller's effect cleanup.
 */
export function prewarmComposerCommands(key: string, mode = "", target?: CommandTarget): () => void {
  if (target?.remote) return () => {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelled = false;
  let attempts = 0;
  const attempt = (): void => {
    void fetchComposerCommands(key, mode, target).catch(() => {
      // Expected while the host is still booting; the menu re-reads on demand.
      if (cancelled || attempts >= PREWARM_MAX_ATTEMPTS) return;
      attempts += 1;
      timer = setTimeout(attempt, PREWARM_RETRY_MS);
    });
  };
  if (!readComposerCommandsCache(key, Date.now(), mode, target?.sessionId)) attempt();
  return () => {
    cancelled = true;
    if (timer !== null) clearTimeout(timer);
  };
}

/** Test seam: forget the TTL window, any tracked read and the write order. */
export function resetComposerCommandCache(): void {
  cache = null;
  inFlight = null;
  cacheWriteSeq = 0;
}
