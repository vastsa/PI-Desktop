"use strict";

const { randomUUID } = require("node:crypto");
const { createStore } = require("./store.js");
const {
  fail, fields, settingsPatch, settingsFrom, limitsFor, contentText, scopeOwner, MIN_LIMITS,
  visibleEntries, publicEntry, sameContext, isActive, recall, overview, normalizeProjectPath, projectOwner,
} = require("./model.js");
const {
  compactionTarget, activeEntries, levelFingerprint, projection, pruneRetiredHistory, validateCompactionResult,
} = require("./compaction.js");

/** Normalizing the title gives a stable key for same-key supersession. */
function normalizeKey(title) {
  return String(title ?? "").normalize("NFKC").trim().toLowerCase();
}

function titleText(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > 200 || value.includes("\0")) {
    fail("INVALID_INPUT", "Memory title must be at most 200 characters without null bytes.");
  }
  return value.trim();
}

/**
 * @param api host API surface (`plugin`, `session`, `workspace`).
 * @param options.compress optional model-backed compactor: given one level's
 *   active entries, the write that is waiting, and the budget it must fit,
 *   return the entries that may replace them. Without it a full level refuses
 *   the write, which is what the unit tests exercise.
 *
 * Two queues, on purpose. `serial` is the commit queue: reading the document,
 * applying a change and renaming the file happen inside it, so no two writes can
 * ever interleave. `withLevel` is the slower queue in front of it: it holds one
 * memory level while that level is being compacted, so a model call cannot block
 * a recall, a panel refresh, or the other level, but also cannot have its own
 * snapshot rewritten underneath it. Order is always level first, commit second;
 * nothing inside `serial` asks for a level, so the two cannot deadlock.
 */
function createMemoryService(api, options = {}) {
  const store = createStore(() => api.plugin.getDataPath());
  let tail = Promise.resolve();
  const levelTails = new Map();
  let disposed = false;
  let settingsRevision = 0;

  function check(signal) {
    if (disposed) fail("UNAVAILABLE", "Memory is unavailable after plugin unload.");
    if (signal?.aborted) fail("CANCELLED", "The memory operation was cancelled.");
  }

  function serial(operation, signal) {
    const result = tail.then(async () => { check(signal); return operation(); });
    tail = result.catch(() => {});
    return result;
  }

  /**
   * Hold one level for the length of one operation.
   *
   * The key is the scope, not the scope and its owner: the two are always the
   * same file, a compaction of one project is rare, and a wider lock than the
   * data strictly needs is cheaper to reason about than a lock map that has to
   * be kept in step with the session. A queued operation runs whatever the
   * previous one did — a failed compaction must not wedge the next write.
   */
  function withLevel(scope, operation) {
    const key = String(scope ?? "");
    const previous = levelTails.get(key) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    levelTails.set(key, result.then(() => {}, () => {}));
    return result;
  }

  /**
   * One host read, with its failure translated.
   *
   * A rejected host call is not a memory decision, and its code belongs to the
   * host: letting it through would hand a panel channel or an agent tool a code
   * this plugin never documented.
   */
  async function host(call, what) {
    try {
      return await call();
    } catch (error) {
      fail("UNAVAILABLE", `Memory could not read ${what} (${error?.code ?? error}).`);
    }
  }

  async function context(toolContext) {
    check(toolContext?.signal);
    if (toolContext && (typeof toolContext.sessionId !== "string" || !toolContext.sessionId)) {
      fail("NO_SESSION", "Memory tools require a host-bound session.");
    }
    if (toolContext && typeof api.session.get === "function") {
      const { sessionId, signal } = toolContext;
      const session = await host(() => api.session.get({ sessionId }), "the invoking session");
      check(signal);
      if (session?.sessionId !== sessionId) fail("SESSION_CHANGED", "The invoking session is unavailable.");
      return { sessionId, projectKey: projectOwner(session.projectPath) };
    }
    const active = await host(() => api.session.getActive(), "the selected session");
    if (toolContext && active?.sessionId !== toolContext.sessionId) {
      fail("SESSION_CHANGED", "The invoking session is no longer selected. Retry in that session.");
    }
    if (!active) return { sessionId: null, projectKey: null, projectLabel: null };
    const path = typeof active.projectPath === "string" && active.projectPath ? active.projectPath : null;
    // The owner key is the sidebar's grouping key, so the panel groups projects
    // exactly as the sidebar does. A label is cosmetic and never a key.
    const projectKey = projectOwner(path);
    const workspace = path ? await host(() => api.workspace.get(), "the open folder") : null;
    const after = await host(() => api.session.getActive(), "the selected session");
    check(toolContext?.signal);
    if (active.sessionId !== after?.sessionId || active.projectPath !== after?.projectPath) {
      fail(toolContext ? "SESSION_CHANGED" : "CONTEXT_CHANGED", "The selected session changed. Refresh memories before retrying.");
    }
    const sameFolder = workspace && normalizeProjectPath(workspace.path) === normalizeProjectPath(path);
    const label = sameFolder && workspace.name
      ? workspace.name
      : (path ? path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? path : null);
    return {
      sessionId: active.sessionId,
      projectKey,
      projectLabel: projectKey ? label : null,
    };
  }

  function snapshot(data, bound) {
    return {
      ok: true,
      settings: { ...data.settings },
      context: { ...bound },
      entries: visibleEntries(data.entries, bound).filter(isActive).map(publicEntry),
      limits: {
        user: limitsFor("user", data.settings.limits),
        project: limitsFor("project", data.settings.limits),
        // Floors the panel must not go below; there is no ceiling to echo,
        // because the honest one is the compaction model's input budget.
        minimums: { ...MIN_LIMITS },
      },
    };
  }

  async function guard(bound, toolContext) {
    check(toolContext?.signal);
    const current = await context(toolContext);
    if (!sameContext(bound, current)) {
      fail("CONTEXT_CHANGED", "The selected session or project changed. Refresh memories before retrying.");
    }
  }

  function requireRevision(args, entry) {
    if (!Number.isSafeInteger(args.expectedRevision) || args.expectedRevision !== entry.revision) {
      fail("CONFLICT", "This memory changed. Refresh it before editing or deleting.");
    }
  }

  function findOwned(data, args, owner) {
    return data.entries.findIndex((entry) => isActive(entry) && entry.id === args.id
      && entry.scope === args.scope && entry.owner === owner);
  }

  /** Retire an entry without deleting it, so history and rollback survive. */
  function supersede(entry, byId, now) {
    entry.validUntil = now;
    entry.supersededBy = byId;
    entry.updatedAt = now;
  }

  function change(data, args, bound, source, remove) {
    const owner = scopeOwner(args.scope, bound);
    const limits = limitsFor(args.scope, data.settings.limits);
    if (args.id !== undefined && (typeof args.id !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(args.id))) {
      fail("INVALID_INPUT", "Invalid memory ID.");
    }
    if (remove && !args.id) fail("INVALID_INPUT", "A memory ID is required for deletion.");
    const now = new Date().toISOString();

    if (args.id) {
      const index = findOwned(data, args, owner);
      if (index < 0) fail("NOT_FOUND", "No memory with that ID exists in this scope.");
      const entry = data.entries[index];
      requireRevision(args, entry);
      if (remove) {
        supersede(entry, null, now);
        return { id: entry.id, deleted: true };
      }
      const content = contentText(args.content, args.scope, data.settings.limits);
      const title = args.title === undefined ? entry.title ?? "" : titleText(args.title);
      const duplicate = data.entries.some((other) => other.id !== entry.id && other.scope === args.scope
        && other.owner === owner && isActive(other) && other.content === content);
      if (duplicate) fail("CONFLICT", "This scope already contains that memory.");
      // An update is charged like a save. It used to skip the check, so an edit
      // could push a level past its character ceiling while every save was held
      // to it — a slow, silent way around the same limit.
      const others = data.entries.filter((other) => other.id !== entry.id && other.scope === args.scope
        && other.owner === owner && isActive(other));
      if (others.reduce((sum, other) => sum + other.content.length, 0) + content.length > limits.totalChars) {
        fail("CAPACITY", `This memory level is full (${limits.totalChars} characters). Remove or supersede records first.`);
      }
      const updated = { ...entry, title, content, revision: entry.revision + 1, updatedAt: now, source };
      data.entries[index] = updated;
      return publicEntry(updated);
    }

    if (args.expectedRevision !== undefined) fail("INVALID_INPUT", "A revision requires a memory ID.");
    const content = contentText(args.content, args.scope, data.settings.limits);
    const title = titleText(args.title);
    const key = normalizeKey(title);
    const owned = data.entries.filter((entry) => entry.scope === args.scope
      && entry.owner === owner && isActive(entry));

    // Same key + same body is idempotent; same key + different body supersedes.
    const sameKey = key ? owned.filter((entry) => normalizeKey(entry.title) === key) : [];
    const identical = owned.find((entry) => entry.content === content);
    if (identical && (!key || sameKey.some((entry) => entry.id === identical.id))) return publicEntry(identical);

    const remaining = owned.filter((entry) => !sameKey.includes(entry));
    const totalChars = remaining.reduce((sum, entry) => sum + entry.content.length, 0);
    if (remaining.length >= limits.entries || totalChars + content.length > limits.totalChars) {
      fail("CAPACITY", `This memory level is full (${limits.entries} entries / ${limits.totalChars} characters). Remove or supersede records first.`);
    }

    const entry = {
      id: randomUUID(), scope: args.scope, owner, title, content,
      revision: 1, source, createdAt: now, updatedAt: now,
      validUntil: null, supersededBy: null,
    };
    for (const stale of sameKey) supersede(stale, entry.id, now);
    data.entries.push(entry);
    return publicEntry(entry);
  }

  /**
   * Retire one level's rows behind the compacted replacements.
   *
   * `keepId` is the row an update is about to rewrite. Retiring it would be
   * silently wrong: `change()` would still find the row by id, update it in
   * place, and leave its `validUntil` set, so the caller would get a success
   * while the new text was not in the active level at all. The row keeps its
   * identity and revision instead, and its own length is charged by the update.
   */
  function applyCompaction(data, plan, accepted, keepId) {
    const now = new Date().toISOString();
    for (const entry of data.entries) {
      if (entry.id === keepId) continue;
      if (entry.scope === plan.scope && entry.owner === plan.owner && isActive(entry)) {
        supersede(entry, null, now);
      }
    }
    for (const item of accepted.entries) {
      data.entries.push({
        id: randomUUID(), scope: plan.scope, owner: plan.owner,
        title: item.title, content: item.content,
        revision: 1, source: "ai", createdAt: now, updatedAt: now,
        validUntil: null, supersededBy: null,
      });
    }
    // A level that has been compacted many times accumulates retired rows, and
    // the document refuses to be written past its row ceiling — which would make
    // the store read-only, including unable to compact again. Older history of
    // this level goes first, and only ever when the document is actually near
    // that ceiling; `pruneRetiredHistory` never touches an active entry.
    const dropped = pruneRetiredHistory(data, plan.scope, plan.owner, plan.limits);
    if (dropped) console.log(`[official-enhancements] memory compaction dropped ${dropped} retired rows`);
  }

  /** Apply one change and publish the document atomically. */
  async function commit(data, args, bound, source, remove, ctx) {
    const memory = change(data, args, bound, source, remove);
    await store.write(data, () => guard(bound, ctx));
    return memory;
  }

  /**
   * Spend one completion on one level.
   *
   * Everything that reaches the model is a copy: a snapshot of what was on disk
   * when the level was read, and the write that is waiting. The answer is not
   * believed — `validateCompactionResult` re-checks it, and the pending write is
   * never part of it, so the user's own words cannot be paraphrased away.
   */
  async function compactLevel(plan, signal, beforeRequest) {
    if (typeof options.compress !== "function") {
      fail("COMPACTION_FAILED", "No compactor is configured, so a full memory level cannot be written.");
    }
    check(signal);
    let raw;
    try {
      raw = await options.compress({
        scope: plan.scope,
        targetTotalLength: plan.target.totalChars,
        maxEntries: plan.target.entries,
        entries: plan.active.map(({ id, title, content, revision }) => ({ id, title, content, revision })),
        pendingWrite: { title: plan.pending.title, content: plan.pending.content },
        modelKey: plan.modelKey ?? "",
        beforeRequest,
        signal,
      });
    } catch (error) {
      if (typeof error?.code === "string" && error.code.startsWith("MEMORY_")) throw error;
      fail("COMPACTION_FAILED", `Memory compaction failed (${error?.message ?? error}). Nothing was changed.`);
    }
    check(signal);
    return validateCompactionResult(raw, {
      scope: plan.scope,
      target: plan.target,
      active: plan.active,
      pending: plan.pending,
      limits: plan.limits,
    });
  }

  /**
   * One write, in three turns of two queues.
   *
   * 1. A short turn of the commit queue decides: does this write fit as it is?
   *    If it does, it is applied there and the call is over. If it does not, the
   *    level is snapshotted with a fingerprint and the queue is released.
   * 2. The model runs with no lock held. This is the only step that can take
   *    seconds, and it is why a recall in another session is not made to wait.
   * 3. A second short turn re-reads the level, refuses if the fingerprint moved,
   *    re-checks the session and project, retires the old rows, writes the
   *    compacted set, and then applies the original write to it. One transaction,
   *    added to the file by the same temp-file-and-rename path as every other.
   *
   * The retry after a successful compaction is deliberately not recursive: a
   * second capacity failure is reported as it is, so a model that keeps
   * answering "still too big" cannot loop and cannot spend a completion per
   * attempt.
   */
  async function writeOperation(args, bound, source, remove, ctx) {
    const signal = ctx?.signal;
    const owner = scopeOwner(args.scope, bound);

    const planned = await serial(async () => {
      const data = await store.read();
      const enabled = data.settings.enabled && data.settings[`${args.scope}Enabled`];
      if (ctx && (!enabled || !data.settings.aiWriteEnabled)) fail("DISABLED", "AI memory writes are turned off.");
      if (remove) {
        const memory = await commit(data, args, bound, source, true, ctx);
        return { done: { memory, compressed: false, view: snapshot(data, bound) } };
      }
      // Length is checked before capacity, so an entry the level could never
      // accept is refused without spending a completion on a hopeless compaction.
      const content = contentText(args.content, args.scope, data.settings.limits);
      const title = titleText(args.title === undefined ? "" : args.title);
      const scale = projection({
        entries: data.entries, scope: args.scope, owner, content, replacesId: args.id,
        limits: data.settings.limits,
      });
      if (!scale.exceeds || !enabled) {
        const memory = await commit(data, args, bound, source, false, ctx);
        return { done: { memory, compressed: false, view: snapshot(data, bound) } };
      }
      // The projection is a rule about the level, not about this write: an
      // idempotent save resolves to the entry that is already there and needs no
      // room at all. Ask the writer itself, on a copy, before spending a
      // completion — and let a compaction failure stay out of a write that would
      // have succeeded untouched.
      const probe = structuredClone(data);
      let probeResult = null;
      try {
        probeResult = change(probe, args, bound, source, false);
      } catch (error) {
        if (error?.code !== "MEMORY_CAPACITY") throw error;
      }
      const before = probeResult && data.entries.find((entry) => entry.id === probeResult.id);
      const after = probeResult && probe.entries.find((entry) => entry.id === probeResult.id);
      // Unchanged means the write resolved to an entry that is already exactly
      // this: a repeated save. An update always bumps the revision, so it still
      // compacts when the projection says the level is at its ceiling.
      if (before && after && before.revision === after.revision && before.content === after.content) {
        await guard(bound, ctx);
        return { done: { memory: probeResult, compressed: false, view: snapshot(probe, bound) } };
      }

      const active = activeEntries(data.entries, args.scope, owner).filter((entry) =>
        entry.id !== args.id && (args.id || !title || normalizeKey(entry.title) !== normalizeKey(title)));
      if (!active.length) {
        const memory = await commit(data, args, bound, source, false, ctx);
        return { done: { memory, compressed: false, view: snapshot(data, bound) } };
      }
      return {
        scope: args.scope,
        owner,
        settingsRevision,
        target: compactionTarget(args.scope, data.settings.limits),
        limits: data.settings.limits,
        modelKey: data.settings.compactionModelKey,
        fingerprint: levelFingerprint(data.entries, args.scope, owner),
        active: active.map(publicEntry),
        pending: { title, content },
        scale,
      };
    }, signal);
    if (planned.done) return planned.done;

    const beforeRequest = async () => {
      await guard(bound, ctx);
      if (settingsRevision !== planned.settingsRevision) fail("DISABLED", "Memory settings changed. Retry the write.");
    };
    await beforeRequest();
    const accepted = await compactLevel(planned, signal, beforeRequest);

    return serial(async () => {
      const data = await store.read();
      if (levelFingerprint(data.entries, planned.scope, planned.owner) !== planned.fingerprint) {
        fail("CONFLICT", "This memory level changed while it was being compacted. Refresh memories and retry.");
      }
      await beforeRequest();
      applyCompaction(data, planned, accepted, args.id);
      const memory = await commit(data, args, bound, source, false, ctx);
      return { memory, compressed: true, view: snapshot(data, bound) };
    }, signal);
  }

  async function manual(args, remove) {
    fields(args, remove
      ? ["context", "scope", "id", "expectedRevision"]
      : ["context", "scope", "id", "expectedRevision", "content", "title"]);
    const bound = await context();
    if (!sameContext(args.context, bound)) {
      fail("CONTEXT_CHANGED", "The selected session or project changed. Refresh memories before retrying.");
    }
    const written = await writeOperation(args, bound, "manual", remove);
    return { ...written.view, compressed: written.compressed };
  }

  /**
   * Refuse a ceiling that is already below what a level holds.
   *
   * The document is validated on every write, so a threshold set under the
   * current content would turn the next save — and the next compaction — into a
   * storage error with no explanation. Setting it is the moment to say so, and
   * the message names the number that would have to be removed.
   */
  function assertUsageWithinLimits(entries, limits) {
    for (const entry of entries) {
      if (!isActive(entry)) continue;
      const limit = limitsFor(entry.scope, limits);
      if (entry.content.length > limit.contentChars) {
        fail("INVALID_INPUT", `A ${entry.scope} memory is already ${entry.content.length} characters, longer than the new per-memory limit of ${limit.contentChars}.`);
      }
    }
    const levels = new Map();
    for (const entry of entries) {
      if (!isActive(entry)) continue;
      const key = `${entry.scope}\u0000${entry.owner}`;
      const level = levels.get(key) ?? { scope: entry.scope, count: 0, chars: 0 };
      level.count += 1;
      level.chars += entry.content.length;
      levels.set(key, level);
    }
    for (const level of levels.values()) {
      const limit = limitsFor(level.scope, limits);
      if (level.count > limit.entries || level.chars > limit.totalChars) {
        fail("INVALID_INPUT", `This ceiling is below what this ${level.scope} level already holds (${level.count} of ${limit.entries} entries, ${level.chars} of ${limit.totalChars} characters).`);
      }
    }
  }

  return {
    settings: () => serial(async () => (await store.read()).settings),
    overview: async (ctx) => {
      const revision = settingsRevision;
      const data = await store.read();
      if (!data.settings.enabled || !data.settings.aiReadEnabled) return;
      const bound = await context(ctx);
      const text = overview(data.entries, bound, data.settings);
      await guard(bound, ctx);
      return revision === settingsRevision ? text : undefined;
    },
    state: () => serial(async () => {
      const bound = await context();
      const data = await store.read();
      await guard(bound);
      return snapshot(data, bound);
    }),
    updateSettings: (partial) => serial(async () => {
      settingsPatch(partial);
      const bound = await context();
      const data = await store.read();
      // A partial limits patch changes only the keys it names: the rest of the
      // document's own budget has to survive the merge.
      const merged = { ...data.settings, ...partial };
      if (partial.limits) merged.limits = { ...data.settings.limits, ...partial.limits };
      // One memory can never be longer than its level's total. Reading clamps that
      // contradiction away, so it has to be refused here or it would be accepted
      // and silently rewritten.
      for (const level of ["user", "project"]) {
        if (merged.limits[`${level}ContentChars`] > merged.limits[`${level}TotalChars`]) {
          fail("INVALID_INPUT", "A per-memory limit cannot be larger than its level's total limit.");
        }
      }
      const settings = settingsFrom(merged);
      assertUsageWithinLimits(data.entries, settings.limits);
      data.settings = settings;
      await store.write(data, () => guard(bound));
      settingsRevision++;
      return snapshot(data, bound);
    }),
    save: (args) => withLevel(args?.scope, () => manual(args, false)),
    remove: (args) => withLevel(args?.scope, () => manual(args, true)),
    execute: async (args, ctx) => {
      fields(args, ["action", "scope", "query", "limit", "content", "title", "id", "expectedRevision"]);
      if (!["recall", "save", "delete"].includes(args.action)) fail("INVALID_INPUT", "Unknown memory action.");
      const read = args.action === "recall";
      fields(args, read
        ? ["action", "scope", "query", "limit"]
        : args.action === "save"
          ? ["action", "scope", "content", "title", "id", "expectedRevision"]
          : ["action", "scope", "id", "expectedRevision"]);
      const bound = await context(ctx ?? {});
      const revision = settingsRevision;
      const data = await store.read();
      if (!data.settings.enabled) fail("DISABLED", "Memory is turned off. The user can enable it in Enhancements settings.");
      if (!data.settings[read ? "aiReadEnabled" : "aiWriteEnabled"]) {
        fail("DISABLED", read ? "AI memory recall is turned off." : "AI memory writes are turned off. Use manual memory management instead.");
      }
      if (!read && ctx?.mode && ctx.mode !== "agent") fail("DISABLED", "Memory writes require Agent mode.");
      if (read) {
        const result = recall(data.entries, bound, data.settings, args);
        await guard(bound, ctx);
        if (settingsRevision !== revision) fail("DISABLED", "Memory settings changed. Retry recall.");
        return result;
      }
      scopeOwner(args.scope, bound);
      if (!data.settings[`${args.scope}Enabled`]) fail("SCOPE_DISABLED", "This memory level is disabled.");
      // User memory is written by the assistant like any other level: the entry
      // is in force as soon as it is stored, and the panel lists it for editing
      // or removal. Nothing is left waiting for a confirmation.
      return withLevel(args.scope, async () => {
        const written = await writeOperation(args, bound, "ai", args.action === "delete", ctx);
        return { ok: true, memory: written.memory, ...(written.compressed ? { compressed: true } : {}) };
      });
    },
    dispose: () => { disposed = true; return tail; },
  };
}

module.exports = { createMemoryService };
