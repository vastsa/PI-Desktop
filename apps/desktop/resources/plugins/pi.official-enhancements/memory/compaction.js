"use strict";

/**
 * The arithmetic and the audit a compaction is held to.
 *
 * Three questions are answered here, and nowhere else, so the service, the
 * compactor and the tests cannot disagree about them:
 *
 * - what a level is aimed at (`compactionTarget`), which is deliberately below
 *   the hard ceiling so one maximum-length write still fits afterwards;
 * - whether one write would cross that ceiling (`projection`), counting an
 *   update as a replacement instead of an addition;
 * - whether an answer from a model may be committed (`validateCompactionResult`),
 *   which is the only place a model's output becomes state.
 *
 * Nothing here touches storage or a session: it is pure data, so a wrong answer
 * is a thrown `MEMORY_*` code rather than a half-applied document.
 */

const { createHash } = require("node:crypto");
const { DEFAULT_LIMITS, fail, isActive, limitsFor, contentText, maxStoredEntries } = require("./model.js");

/**
 * Share of a level's hard ceiling a compaction aims for.
 *
 * 80% is not a round number for its own sake: the largest entry one level
 * accepts is 500 characters at user level and 2,000 at project level, which is
 * exactly 12.5% and 6.1% of the level's ceiling. A target of 80% therefore
 * leaves room for one maximum-length write to land without another compaction,
 * while a target close to 100% would compact again on the very next save.
 */
const COMPACTION_TARGET_RATIO = 0.8;

/** The budget one compaction is asked to fit, per level. */
function compactionTarget(scope, limits = DEFAULT_LIMITS) {
  const limit = limitsFor(scope, limits);
  return {
    totalChars: Math.max(200, Math.floor(limit.totalChars * COMPACTION_TARGET_RATIO)),
    entries: Math.max(1, Math.floor(limit.entries * COMPACTION_TARGET_RATIO)),
  };
}

/** The queue key for one level: two levels never share a compaction. */
function levelKey(scope, owner) {
  return `${scope}\u0000${owner}`;
}

/**
 * How much history one document keeps before the oldest retired rows go.
 *
 * The document accepts `MAX_STORED_ENTRIES` rows and refuses to be written past
 * that, which is the right failure for a corrupt file and the wrong one for a
 * store that has simply been compacted a few times: every compaction retires a
 * level and inserts its replacements, so a busy profile would eventually reach
 * the row ceiling and find itself read-only — including unable to compact. This
 * is the headroom that keeps that from happening: enough room for two full
 * compactions of the larger level, and nothing is touched until the document is
 * actually near the ceiling. Only retired rows of the level being compacted are
 * ever dropped, oldest first; an active entry is never removed here.
 */

/** How many rows the document may hold before the oldest retired ones go. */
function historyRowBudget(limits) {
  return Math.max(100, maxStoredEntries(limits) - 100);
}

/**
 * Drop the oldest retired rows of one level until the document fits its budget.
 *
 * Called only after a compaction has already committed its replacements, so the
 * rows going away are the ones that compaction retired. Returns how many were
 * dropped, for the tests and for anyone reading a log.
 */
function pruneRetiredHistory(data, scope, owner, limits) {
  const budget = historyRowBudget(limits);
  if (data.entries.length <= budget) return 0;
  const retired = data.entries
    .filter((entry) => entry.scope === scope && entry.owner === owner && !isActive(entry))
    .sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
  let dropped = 0;
  for (const entry of retired) {
    if (data.entries.length <= budget) break;
    data.entries.splice(data.entries.indexOf(entry), 1);
    dropped += 1;
  }
  return dropped;
}

/** The active entries of one level, newest shape, without the owner field. */
function activeEntries(entries, scope, owner) {
  return entries.filter((entry) => entry.scope === scope && entry.owner === owner && isActive(entry));
}

/**
 * One level's identity at one moment.
 *
 * A compaction reads a level, spends seconds in a model, then commits. Anything
 * written in between must make the commit refuse instead of overwrite it, and
 * the cheapest way to see that is a hash of every row's `id:revision` plus its
 * retirement marks. No schema field is added, so the on-disk shape and
 * `validateDocument` stay exactly as they were.
 */
function levelFingerprint(entries, scope, owner) {
  const hash = createHash("sha256");
  for (const entry of activeEntries(entries, scope, owner).sort((a, b) => a.id.localeCompare(b.id))) {
    hash.update(`${entry.id}:${entry.revision}:${entry.updatedAt}\n`);
  }
  return hash.digest("hex");
}

/**
 * What one write does to a level's budget.
 *
 * An update replaces the body of an entry it names, so its old length is given
 * back before the new one is charged and the entry count does not move. A save
 * charges the full length and adds an entry. `exceeds` is true at the ceiling,
 * not only past it: a write that lands exactly on the limit leaves nothing for
 * the next one.
 */
function projection({ entries, scope, owner, content, replacesId, limits = DEFAULT_LIMITS }) {
  const limit = limitsFor(scope, limits);
  const active = activeEntries(entries, scope, owner);
  const replaced = replacesId ? active.find((entry) => entry.id === replacesId) : null;
  const currentTotal = active.reduce((sum, entry) => sum + entry.content.length, 0);
  const replacedLength = replaced ? replaced.content.length : 0;
  const projectedTotal = currentTotal - replacedLength + content.length;
  const projectedEntries = active.length + (replaced ? 0 : 1);
  return {
    limit,
    currentTotal,
    currentEntries: active.length,
    replacedLength,
    projectedTotal,
    projectedEntries,
    exceeds: projectedTotal >= limit.totalChars || projectedEntries >= limit.entries,
  };
}

/** One entry's text, folded for comparison only — never for storage. */
function fold(text) {
  return String(text ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

/**
 * The entries a compaction may commit, or a thrown code.
 *
 * The model is untrusted twice over: its JSON can be malformed, and its prose
 * can be plausible but wrong. Every limit the store enforces on a normal write
 * is re-checked here, plus the two that only a compaction can break — that it
 * actually freed room, and that it did not spend the entry that is about to be
 * written verbatim.
 */
function validateCompactionResult(raw, { scope, active, pending, limits = DEFAULT_LIMITS }) {
  if (!Array.isArray(raw)) {
    fail("COMPACTION_INVALID", "Memory compaction did not return a list of memories.");
  }
  const limit = limitsFor(scope, limits);
  const pendingText = fold(pending?.content);
  const before = active.reduce((sum, entry) => sum + entry.content.length, 0);
  const accepted = [];
  const seen = new Set();
  let total = 0;
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      fail("COMPACTION_INVALID", "Memory compaction returned an entry that is not an object.");
    }
    if (item.title !== undefined && item.title !== null
      && (typeof item.title !== "string" || item.title.length > 200 || item.title.includes("\0"))) {
      fail("COMPACTION_INVALID", "Memory compaction returned an unusable title.");
    }
    let content;
    try {
      content = contentText(item.content, scope, limits);
    } catch {
      fail("COMPACTION_INVALID", "Memory compaction returned an entry outside this level's length limit.");
    }
    // Only the same text twice, or the write that lands verbatim straight
    // afterwards, is dropped. Case and Unicode form are compared for the pending
    // write alone: `path/A` and `path/a` are different facts, and the originals
    // are retired, so folding them together here would lose one.
    if (seen.has(content) || (pendingText && fold(content) === pendingText)) continue;
    seen.add(content);
    accepted.push({ title: typeof item.title === "string" ? item.title.trim() : "", content });
    total += content.length;
  }
  if (accepted.length === 0) {
    fail("COMPACTION_INVALID", "Memory compaction left nothing to store.");
  }
  // The budget the model was asked for is a request, not a rule: a result that
  // ignored it but is smaller than what it replaced still frees room, and the
  // write that follows decides for itself whether it now fits. What is not
  // negotiable is the ceiling every other write is held to.
  if (accepted.length > limit.entries || total > limit.totalChars) {
    fail("CAPACITY", "This memory level is still over its ceiling after compaction. Remove or supersede records first.");
  }
  if (!(total < before || accepted.length < active.length)) {
    // The answer is well formed but frees nothing, so the write is just as full
    // as it was: report the capacity refusal instead of rewriting the level for
    // no gain.
    fail("CAPACITY", "This memory level is full and could not be compacted. Remove or supersede records first.");
  }
  return { entries: accepted, totalChars: total };
}

function verifySources(entries, replacements, pending) {
  const invalid = () => fail("COMPACTION_INVALID", "Compression did not preserve source coverage or key facts. Nothing was changed.");
  const anchors = (text) => text.match(/`[^`\n]+`|(?<![\w.-])(?:[A-Za-z]:|[\w.-]+)?[/\\][\w./\\-]*[\w-]|\b[\w-]*\d[\w-]*(?:\.[\w-]+)*\b|\b(?:never|not|without|cannot|don't|mustn't)\b|禁止|不得|不能|不要|不可/giu) ?? [];
  const terms = (text) => text.toLowerCase().match(/[\p{Script=Han}]{1,2}|[\p{L}\p{N}_-]{2,}|\d/gu) ?? [];
  const covered = new Set();
  const bodies = new Set();
  for (const item of replacements) {
    if (!Array.isArray(item?.sources) || !item.sources.length || typeof item.content !== "string") invalid();
    const body = item.content.trim();
    if (fold(body) === fold(pending.content) || bodies.has(body) || (pending.title && fold(item.title) === fold(pending.title))) invalid();
    bodies.add(body);
    const originals = [];
    const result = new Set(anchors(`${item.title ?? ""} ${body}`));
    const normalized = body.toLowerCase();
    for (const source of item.sources) {
      if (!Number.isSafeInteger(source) || source < 1 || source > entries.length || covered.has(source)) invalid();
      covered.add(source);
      const entry = entries[source - 1];
      const original = `${entry.title ?? ""} ${entry.content}`;
      if (anchors(original).some((value) => !result.has(value))) invalid();
      const words = terms(entry.content).filter((word) => !/^(?:the|and|use|for|in|to|is|should|must|never|not)$/.test(word));
      if (words.length && !words.some((word) => normalized.includes(word))) invalid();
      originals.push(original);
    }
    const allowed = new Set(originals.flatMap(anchors));
    for (const value of result) if (!allowed.has(value)) invalid();
  }
  if (covered.size !== entries.length) invalid();
}

module.exports = {
  verifySources,
  COMPACTION_TARGET_RATIO,
  compactionTarget,
  historyRowBudget,
  activeEntries,
  levelFingerprint,
  projection,
  pruneRetiredHistory,
  validateCompactionResult,
};
