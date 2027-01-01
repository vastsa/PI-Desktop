import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createTranscriptReadingRuntime } = await import(
  "../src/stores/runtime/transcript-reading-runtime.ts"
);
const { isTranscriptAtLiveTail, transcriptViewMessages, transcriptViewFromSession } = await import("../src/lib/transcript-reading.ts");
const { getSessionMessageSnapshot } = await import("../src/lib/session-transcript-updates.ts");
const { mergeLiveSessionMessages, upsertLiveSessionMessage, projectMessageEnd, removeLiveSessionMessage } = await import("../src/lib/session-transcript.ts");
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const {
  readBoundedTailRecovery,
  readEditableUserMessage,
  resolveRetryPromptRoot,
  resolveUserCutWindow,
} = await import("../src/stores/runtime/transcript-action.ts");

const target = (messageId) => ({ sessionId: "s", messageId, query: "needle" });
const message = (id, content = id, extra = {}) => ({
  id,
  role: "user",
  content,
  createdAt: `2026-09-13T00:00:00Z`,
  ...extra,
});
const page = (messages, options = {}) => ({
  session: {
    id: "s",
    messages,
    messageStart: 20,
    messageEnd: 80,
    hasMoreBefore: true,
    hasMoreAfter: true,
    ...options,
  },
});
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

function reader(read, overrides = {}) {
  const errors = [];
  let runtime;
  let state = {
    activeSessionId: "s",
    messages: [message("tail")],
    sessionHistory: { s: { messageStart: 120, hasMoreBefore: true } },
    transcriptViews: {},
    retainedSessionIds: ["s"],
    retainedTranscripts: {},
    runningSessions: {},
    showToast: (error) => errors.push(error),
    ...overrides,
  };
  const access = {
    get: () => state,
    set: (patch) => {
      const previous = state;
      state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
      runtime?.reconcile(state, previous);
    },
  };
  runtime = createTranscriptReadingRuntime(access, read);
  return {
    ...access,
    ...runtime.actions,
    errors,
    view: () => state.transcriptViews.s,
    visible: () => transcriptViewMessages(state.messages, state.transcriptViews.s),
  };
}

test("a canonical empty transcript can present its first-event wait, while empty reading ranges cannot", () => {
  assert.equal(isTranscriptAtLiveTail([], []), true);
  const view = { ...transcriptViewFromSession(page([], { hasMoreAfter: false }).session), restored: true };
  assert.equal(isTranscriptAtLiveTail([], transcriptViewMessages([], view), view), false);
  assert.equal(isTranscriptAtLiveTail([message("tail")], [], view), false);
  const disconnected = { ...view, messages: [message("old")] };
  assert.equal(isTranscriptAtLiveTail([], transcriptViewMessages([], disconnected), disconnected), false);
  const unidentified = [message("")];
  assert.equal(isTranscriptAtLiveTail(unidentified, unidentified, view), false);
});

test("live-tail identity survives a restored navigation parent's object copy", () => {
  const live = [message("tail", "live")];
  const copied = { ...live[0] };
  const view = { ...transcriptViewFromSession(page([copied], { hasMoreAfter: false }).session),
    restored: true, parentMessage: copied };
  const visible = transcriptViewMessages(live, view);
  assert.notEqual(visible.at(-1), live.at(-1), "exercise the real navigation-parent projection");
  assert.equal(isTranscriptAtLiveTail(live, visible, view), true);
  assert.equal(isTranscriptAtLiveTail(live, [{ ...copied }], view), true, "copied rows keep their wire identity");
});

test("unread gaps, explicit search and different tail identities remain historical", () => {
  const live = [message("tail")];
  const view = transcriptViewFromSession(page(live, { hasMoreAfter: false }).session);
  assert.equal(isTranscriptAtLiveTail(live, live, { ...view, hasMoreAfter: true }), false);
  assert.equal(isTranscriptAtLiveTail(live, live, { ...view, focus: { ...target("tail"), requestId: 1 } }), false);
  assert.equal(isTranscriptAtLiveTail(live, [message("other")], view), false);
});

test("a search jump keeps complete focused text without changing live/model input", async () => {
  const calls = [];
  const content = `${"prefix ".repeat(15_000)}needle`;
  const r = reader(async (...args) => {
    calls.push(args);
    return page([message("old", content)]);
  });
  const live = r.get().messages;
  await r.navigateTranscript(target("old"));
  assert.deepEqual(calls, [["s", { messageAround: "old", messageLimit: 60, contentLimit: 65536 }]]);
  assert.equal(r.visible()[0].content, content);
  assert.equal(r.view().focus.messageId, "old");
  assert.equal(r.view().loading, null);
  assert.equal(r.get().messages, live);
});

test("the latest click owns completion and obsolete errors", async () => {
  const first = deferred();
  const second = deferred();
  let count = 0;
  const r = reader(() => (++count === 1 ? first : second).promise);
  const a = r.navigateTranscript(target("a"));
  const b = r.navigateTranscript(target("b"));
  second.resolve(page([message("b")]));
  await b;
  first.reject(new Error("obsolete request"));
  await a;
  assert.equal(r.view().focus.messageId, "b");
  assert.deepEqual(r.errors, []);
});

test("both directions use physical cursors, deduplicate overlap, and preserve focused text", async () => {
  const calls = [];
  const responses = [
    page([message("a"), message("b", "full needle"), message("c")]),
    page([message("b", "clipped"), message("c"), message("d")], {
      messageStart: 70,
      messageEnd: 130,
      hasMoreAfter: false,
    }),
    page([message("z"), message("a")], { messageStart: 0, messageEnd: 20, hasMoreBefore: false }),
  ];
  const r = reader(async (_id, options) => {
    calls.push(options);
    return responses.shift();
  });
  await r.navigateTranscript(target("b"));
  await r.loadTranscriptPage("s", "after");
  assert.equal(calls[1].messageBefore, 140);
  await r.loadTranscriptPage("s", "before");
  assert.equal(calls[2].messageBefore, 20);
  assert.deepEqual(
    r.visible().map((item) => item.id),
    ["z", "a", "b", "c", "d"],
  );
  assert.equal(r.visible()[2].content, "full needle");
  assert.equal(r.view().hasMoreBefore, false);
  assert.equal(r.view().hasMoreAfter, false);
  await r.loadTranscriptPage("s", "after");
  assert.equal(calls.length, 3);
});

test("ordinary history uses the same page ownership and keeps receiving live output", async () => {
  const calls = [];
  const first = deferred();
  const r = reader(async (_id, options) => {
    calls.push(options);
    return calls.length === 1
      ? first.promise
      : page([message("oldest")], {
          messageStart: 0,
          messageEnd: 20,
          hasMoreBefore: false,
          hasMoreAfter: true,
        });
  });
  const live = r.get().messages;
  const loading = r.loadTranscriptPage("s", "before");
  await r.loadTranscriptPage("s", "before");
  assert.equal(calls.length, 1, "coalesce repeated top-boundary events");
  first.resolve(page([message("older")], { messageStart: 20, messageEnd: 120 }));
  await loading;
  assert.equal(r.get().messages, live, "reading does not hydrate model input");
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["older", "tail"],
  );
  r.set({
    runningSessions: { s: true },
    messages: [...live, message("stream", "partial", { status: "streaming" })],
  });
  await r.loadTranscriptPage("s", "before");
  assert.equal(
    calls[1].messageBefore,
    20,
    "continue the reading cursor, not the live cache cursor",
  );
  assert.equal(calls[1].messageLimit, 100);
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["oldest", "older", "tail", "stream"],
  );
  assert.equal(r.visible().at(-1).content, "partial");
});

for (const prepared of [false, true]) {
  test(`${prepared ? "animated" : "immediate"} latest preserves loaded pages, their cursor and live updates`, async () => {
    const rows = Array.from({ length: 30 }, (_, i) => message(`row-${i}`));
    const calls = [];
    const r = reader(async (_id, options) => {
      calls.push(options.messageBefore);
      const end = options.messageBefore;
      return page(rows.slice(Math.max(0, end - 10), end), {
        messageStart: Math.max(0, end - 10), messageEnd: end,
        hasMoreBefore: end > 10, hasMoreAfter: true,
      });
    }, {
      messages: rows.slice(20),
      sessionHistory: { s: { messageStart: 20, hasMoreBefore: true } },
    });
    const live = r.get().messages;
    await r.loadTranscriptPage("s", "before");
    const before = r.visible().map(row => row.id);
    if (prepared) r.prepareReturnToLatestTranscript("s")();
    else r.returnToLatestTranscript("s");
    assert.deepEqual(r.visible().map(row => row.id), before, "arrival must not discard a loaded page");
    assert.equal(r.view().focus, null);
    assert(!r.view().restored);
    assert.equal(r.get().messages, live, "old pages never become model input");
    r.set({ runningSessions: { s: true }, messages: [...live, message("stream", "new output")] });
    assert.equal(r.visible().at(-1).content, "new output");
    await r.loadTranscriptPage("s", "before");
    assert.deepEqual(calls, [20, 10], "continue beyond retained pages instead of rereading cursor 20");
    assert.equal(r.visible().length, 31);
    r.set({ runningSessions: {} });
    r.set({ messages: [message("rewritten")] });
    assert.equal(r.view(), undefined, "authoritative rewrites still invalidate the old pages");
  });
}

test("search supersedes an ordinary page and return-to-latest cancels historical paging", async () => {
  const older = deferred();
  const later = deferred();
  let count = 0;
  const r = reader(() => {
    count += 1;
    return count === 1
      ? older.promise
      : count === 2
        ? Promise.resolve(page([message("hit")]))
        : later.promise;
  });
  const normal = r.loadTranscriptPage("s", "before");
  await r.navigateTranscript(target("hit"));
  older.resolve(page([message("obsolete")]));
  await normal;
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["hit"],
  );
  const load = r.loadTranscriptPage("s", "after");
  r.returnToLatestTranscript("s");
  later.resolve(page([message("obsolete-later")]));
  await load;
  assert.equal(r.view(), undefined);
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["tail"],
  );
});

test("a nested result opens its real Task and exposes its answer even outside the page", async () => {
  const child = message("child", "needle", {
    role: "assistant",
    parentToolCallId: "task-call",
    agentName: "reviewer",
  });
  const parent = message("parent-row", "", {
    role: "tool",
    toolName: "Task",
    toolCallId: "task-call",
  });
  const r = reader(async () => page([child], { navigationParent: parent }));
  await r.navigateTranscript(target("child"));
  assert.equal(r.view().focus.messageId, "child");
  const { entries } = buildTranscriptEntries(r.visible());
  const task = entries[0].parts[0].items[0];
  assert.equal(task.message.id, parent.id);
  assert.equal(task.delegate.items[0].message.id, child.id);
  assert.equal(r.view().messageStart, 20, "parent context does not move physical cursors");
  r.returnToLatestTranscript("s");
});

test("a failed search cannot restore a cancelled page's loading state or ownership", async () => {
  const older = deferred();
  const search = deferred();
  let calls = 0;
  const r = reader(() => (++calls === 1 ? older.promise : search.promise));
  const loading = r.loadTranscriptPage("s", "before");
  const navigation = r.navigateTranscript(target("missing"));
  older.resolve(page([message("discarded")]));
  await loading;
  search.resolve({ session: null });
  await navigation;
  assert.equal(r.view().loading, null);
  assert.equal(r.view().focus, null);
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["tail"],
  );
});

test("deleted targets and missing parent tasks report failure and preserve the previous view", async () => {
  for (const response of [
    page([message("different")]),
    page([message("deleted", "needle", { parentToolCallId: "missing" })]),
  ]) {
    const r = reader(async () => response);
    await r.navigateTranscript(target("deleted"));
    assert.deepEqual(
      r.visible().map((m) => m.id),
      ["tail"],
    );
    assert.equal(r.view().focus, null);
    assert.match(r.errors[0], /no longer exists/);
  }
});

test("new turns, pane eviction, and canonical edits invalidate pending reads", async () => {
  for (const change of [
    { runningSessions: { s: true } },
    { retainedSessionIds: [] },
    { messages: [message("tail", "edited with the same id")] },
    { messages: [] },
  ]) {
    const pending = deferred();
    const r = reader(() => pending.promise);
    const navigation = r.navigateTranscript(target("old"));
    r.set(change);
    pending.resolve(page([message("old")]));
    await navigation;
    assert.equal(r.view(), undefined);
    assert.deepEqual(r.errors, []);
  }
});

test("a session switch cannot let an old nested search open the new session's panel", async () => {
  const pending = deferred();
  const r = reader(() => pending.promise);
  const navigation = r.navigateTranscript(target("child"));
  r.set({ activeSessionId: "other", retainedSessionIds: ["other", "s"] });
  pending.resolve(
    page([message("child", "needle", { parentToolCallId: "task" })], {
      navigationParent: message("task", "", { role: "tool", toolName: "Task", toolCallId: "task" }),
    }),
  );
  await navigation;
  assert.equal(r.view(), undefined);
});

test("an explicit old-message action loads canonical input only when required", async () => {
  const tail = message("tail", "complete tail");
  const old = message("old", "complete old");
  let state = {
    activeSessionId: "s",
    messages: [tail],
    sessionHistory: { s: { hasMoreBefore: false } },
  };
  const calls = [];
  const read = async (id, options) => {
    calls.push([id, options]);
    return { session: { id, messages: [old], messageStart: 0, hasMoreBefore: false } };
  };
  assert.equal(await readEditableUserMessage({ get: () => state }, read, "tail"), tail);
  assert.equal(calls.length, 0);
  assert.equal(await readEditableUserMessage({ get: () => state }, read, "old"), old);
  assert.deepEqual(calls, [["s", { messageAround: "old", messageLimit: 1 }]]);
  assert.deepEqual(state.messages, [tail], "opening an edit must not replace the active window");
});

test("action preparation cannot overwrite a later navigation or newly started turn", async () => {
  for (const change of [
    { activeSessionId: "other" },
    { isRunning: true },
    { selectingSessionId: "other" },
    { messages: [message("tail", "edited")] },
  ]) {
    let state = { activeSessionId: "s", messages: [message("tail")], sessionHistory: {} };
    const pending = deferred();
    const read = readEditableUserMessage(
      { get: () => state },
      () => pending.promise,
      "old",
    );
    state = { ...state, ...change };
    pending.resolve({ session: { id: "s", messages: [message("old")] } });
    assert.equal(await read, null);
  }
});

test("a visible message hydrates canonical input via a single-message read without expanding a bounded tail", async () => {
  for (const history of [
    { messageStart: 3000, hasMoreBefore: true },
    { messageStart: 0, hasMoreBefore: false, contentLimited: true },
  ]) {
    const visible = [message("visible", "clipped")];
    const state = {
      activeSessionId: "s",
      messages: visible,
      sessionHistory: { s: history },
    };
    const canonical = message("visible", "complete original content");
    const calls = [];
    const hydrated = await readEditableUserMessage(
      { get: () => state },
      async (id, options) => {
        assert.ok(options?.messageLimit, "bounded edit hydration must never perform an unbounded getSession");
        calls.push([id, options]);
        return { session: { id, messages: [canonical], messageStart: history.messageStart, hasMoreBefore: history.hasMoreBefore } };
      },
      "visible",
    );
    assert.equal(hydrated, canonical);
    assert.deepEqual(calls, [["s", { messageAround: "visible", messageLimit: 1 }]]);
    assert.equal(state.messages, visible, "hydrating one editable row must not mount the entire transcript");
    assert.deepEqual(state.sessionHistory.s, history);
  }
});

test("bounded cut and retry helpers avoid unbounded reads across tail, scrolled views, and deep tool turns", async () => {
  const u1 = message("u1", "clipped first", { turnId: "t1" });
  const a1 = message("a1", "first answer", { role: "assistant", turnId: "t1" });
  const u2 = message("u2", "clipped second", { turnId: "t2" });
  const a2 = message("a2", "second answer", { role: "assistant", turnId: "t2" });
  const tailWindow = { messageStart: 3000, hasMoreBefore: true, contentLimited: true };
  let state = {
    activeSessionId: "s",
    messages: [u1, a1, u2, a2],
    sessionHistory: { s: tailWindow },
    transcriptViews: {},
  };
  let calls = [];
  const read = async (id, options) => {
    assert.ok(options?.messageLimit, "transcript actions must always pass a bounded messageLimit");
    calls.push([id, options]);
    if (options.messageLimit === 1 && options.messageAround === "u2") {
      return { session: { id, messages: [message("u2", "full second prompt", { turnId: "t2" })] } };
    }
    if (options.messageAround === "old-u") {
      return {
        session: {
          id,
          messages: [message("older-ctx", "ctx"), message("old-u", "old user"), message("old-a", "old reply", { role: "assistant" })],
          messageStart: 48,
          hasMoreBefore: true,
        },
      };
    }
    if (options.messageAround === "deep-a") {
      return {
        session: {
          id,
          messages: [message("tool-2", "out", { role: "tool", turnId: "deep" }), message("deep-a", "deep answer", { role: "assistant", turnId: "deep" })],
          messageStart: 120,
          hasMoreBefore: true,
        },
      };
    }
    if (options.messageBefore === 120) {
      return {
        session: {
          id,
          messages: [message("deep-u", "c", { turnId: "deep" }), message("tool-1", "o", { role: "tool", turnId: "deep" })],
          messageStart: 118,
          hasMoreBefore: true,
        },
      };
    }
    if (options.messageLimit === 1 && options.messageAround === "deep-u") {
      return { session: { id, messages: [message("deep-u", "full deep user prompt", { turnId: "deep" })] } };
    }
    return {
      session: {
        id,
        messages: [u1, a1],
        messageStart: 3000,
        hasMoreBefore: true,
      },
    };
  };

  // Mid-window edit slices locally with zero IPC and keeps the bounded window cursor.
  const localCut = await resolveUserCutWindow({ get: () => state }, read, "u2");
  assert.equal(calls.length, 0);
  assert.deepEqual(localCut?.kept.map((row) => row.id), ["u1", "a1"]);
  assert.deepEqual(localCut?.window, tailWindow);

  // Editing an older message outside the tail loads one bounded window around the cut.
  const historicalCut = await resolveUserCutWindow({ get: () => state }, read, "old-u");
  assert.deepEqual(historicalCut?.kept.map((row) => row.id), ["older-ctx"]);
  assert.deepEqual(historicalCut?.window, { messageStart: 48, hasMoreBefore: true, contentLimited: true });

  // Regenerating a tail assistant turn hydrates only the single root user message uncapped.
  calls = [];
  const tailRoot = await resolveRetryPromptRoot({ get: () => state }, read, "a2");
  assert.equal(tailRoot?.content, "full second prompt");
  assert.deepEqual(calls, [["s", { messageAround: "u2", messageLimit: 1 }]]);

  // Regenerating an assistant turn whose user prompt sits past a tool-heavy page scans bounded metadata pages + 1 uncapped root read.
  calls = [];
  state = { ...state, messages: [message("tail-only")] };
  const deepRoot = await resolveRetryPromptRoot({ get: () => state }, read, "deep-a");
  assert.equal(deepRoot?.content, "full deep user prompt");
  assert.equal(calls.length, 3);
  assert.equal(calls[1][1].contentLimit, 1);
  assert.deepEqual(calls[2], ["s", { messageAround: "deep-u", messageLimit: 1 }]);

  // Error recovery reloads only the bounded tail window.
  const recovered = await readBoundedTailRecovery(read, "s");
  assert.deepEqual(recovered?.window, { messageStart: 3000, hasMoreBefore: true, contentLimited: true });
});

test("paging during an existing stream never freezes its snapshot over newer tokens or completion", async () => {
  const delayed = deferred();
  const initial = message("reply", "first token", { role: "assistant", status: "streaming" });
  const r = reader(() => delayed.promise, { messages: [initial], runningSessions: { s: true } });
  const loading = r.loadTranscriptPage("s", "before");
  const streaming = { ...initial, content: "more tokens" };
  r.set({ messages: [streaming] });
  assert.equal(r.visible().at(-1), streaming);
  delayed.resolve(page([message("older"), initial], { messageStart: 0, hasMoreBefore: false }));
  await loading;
  assert.equal(r.visible().at(-1), streaming);
  const complete = { ...streaming, content: "complete answer", status: "complete" };
  r.set({ messages: [complete], runningSessions: {} });
  assert.deepEqual(
    r.visible().map((item) => item.id),
    ["older", "reply"],
  );
  assert.equal(r.visible().at(-1), complete);
});

function fullReadingProjection(live, view) {
  const current = new Map(live.map((row) => [row.id, row]));
  return mergeLiveSessionMessages(view.messages, live).map((row) => current.get(row.id) ?? row);
}

test("ordinary reading replaces only changed overlap without rereading historical ids", () => {
  let reads = 0;
  const rows = Array.from({ length: 10_000 }, (_, index) => ({
    ...message(`old-${index}`),
    get id() { reads++; return `old-${index}`; },
  }));
  const live = [...rows, message("tail", "partial", { role: "assistant", status: "streaming" })];
  const view = transcriptViewFromSession(page([message("earlier"), ...live]).session);
  const first = transcriptViewMessages(live, view);
  assert.equal(transcriptViewMessages(live, view), first);
  reads = 0;
  const nextLive = upsertLiveSessionMessage(live, message("tail", "final", { role: "assistant", status: "complete" }));
  const next = transcriptViewMessages(nextLive, view);
  assert.equal(reads, 0);
  assert.equal(next.at(-1), nextLive.at(-1));
  assert.equal(first.at(-1).content, "partial");
  const before = getSessionMessageSnapshot(first);
  const after = getSessionMessageSnapshot(next);
  assert.equal(before.owner, after.owner);
  assert.equal(before.positions, after.positions);
  assert.equal(before.blocks[0], after.blocks[0]);
  assert.notEqual(before.blocks.at(-1), after.blocks.at(-1));
});

test("reading overlap includes skipped non-tail updates and remains safe for older renders", () => {
  const live = Array.from({ length: 200 }, (_, index) => message(`row-${index}`));
  const view = transcriptViewFromSession(page([message("older"), ...live.slice(0, 5)]).session);
  const first = transcriptViewMessages(live, view);
  const early = upsertLiveSessionMessage(live, message("row-2", "changed early"));
  const late = upsertLiveSessionMessage(early, message("row-150", "changed late"));
  const latest = transcriptViewMessages(late, view);
  assert.deepEqual(latest, fullReadingProjection(late, view));
  assert.equal(latest[3].content, "changed early");
  assert.equal(latest[151].content, "changed late");
  assert.equal(first[3].content, "row-2");
  assert.deepEqual(transcriptViewMessages(early, view), fullReadingProjection(early, view));
  assert.deepEqual(transcriptViewMessages(late, view), latest);
});

test("reading cache invalidates structural changes, unrelated sources and changed view owners", () => {
  const view = transcriptViewFromSession(page([message("older")]).session);
  const initial = [message("a"), message("provisional", "partial", { role: "assistant" })];
  const first = transcriptViewMessages(initial, view);
  const appended = upsertLiveSessionMessage(initial, message("b"));
  assert.deepEqual(transcriptViewMessages(appended, view), fullReadingProjection(appended, view));
  const rekeyed = projectMessageEnd(appended, {
    type: "message_end", replacesMessageId: "provisional",
    message: message("durable", "final", { role: "assistant", status: "complete" }),
  });
  assert.deepEqual(transcriptViewMessages(rekeyed, view), fullReadingProjection(rekeyed, view));
  const removed = removeLiveSessionMessage(rekeyed, "a");
  assert.deepEqual(transcriptViewMessages(removed, view), fullReadingProjection(removed, view));
  const unknown = [message("replacement"), message("replacement", "last duplicate")];
  assert.deepEqual(transcriptViewMessages(unknown, view), fullReadingProjection(unknown, view));
  const changedView = { ...view, messages: [message("different history")] };
  assert.deepEqual(transcriptViewMessages(removed, changedView), fullReadingProjection(removed, changedView));
  assert.deepEqual(first.map((row) => row.id), ["older", "a", "provisional"]);
  assert.equal(transcriptViewMessages(removed), removed, "return to latest bypasses the reading cache");
});

test("timestamp corrections remerge chronological positions instead of patching stale order", () => {
  const at = (id, day) => message(id, id, { createdAt: `2026-09-${day}T00:00:00Z` });
  const keep = at("keep", 20);
  const live = [keep, at("old", 10), at("tail", 30)];
  const view = transcriptViewFromSession(page([keep]).session);
  assert.deepEqual(transcriptViewMessages(live, view).map((row) => row.id), ["old", "keep", "tail"]);
  const corrected = upsertLiveSessionMessage(live, at("old", 25));
  assert.deepEqual(transcriptViewMessages(corrected, view), fullReadingProjection(corrected, view));
  assert.deepEqual(transcriptViewMessages(corrected, view).map((row) => row.id), ["keep", "old", "tail"]);
});

test("focused search never reads unused live identities, including parent context", () => {
  const live = [{ ...message("unused"), get id() { assert.fail("historical search indexed live rows"); } }];
  const parent = message("task", "latest parent", { role: "tool" });
  const view = transcriptViewFromSession(page([message("hit")], { navigationParent: parent }).session, target("hit"));
  assert.deepEqual(transcriptViewMessages(live, view), [parent, view.messages[0]]);
  const overlapping = { ...view, messages: [message("task", "old parent"), ...view.messages] };
  assert.deepEqual(transcriptViewMessages(live, overlapping), [parent, view.messages[0]]);
});

test("ordinary parent context stays authoritative over tracked live changes", () => {
  const parent = message("task", "navigation parent", { role: "tool" });
  const view = transcriptViewFromSession(page([message("hit")], { navigationParent: parent }).session);
  const live = [message("task", "live parent", { role: "tool" }), message("tail")];
  const initial = transcriptViewMessages(live, view);
  const updated = upsertLiveSessionMessage(live, message("task", "new live parent", { role: "tool" }));
  const next = transcriptViewMessages(updated, view);
  assert.equal(next, initial);
  assert.equal(next.find((row) => row.id === "task"), parent);
});

const bookmark = { pinned: false, messageId: "old", offset: -35, scrollTop: 650, windowSize: 100 };
test("an evicted reading position loads its message without search focus or live-cache writes", async () => {
  const calls = [];
  const r = reader(async (...args) => { calls.push(args); return page([message("old")]); });
  const live = r.get().messages;
  assert.equal(await r.restoreTranscriptReading("s", bookmark, new AbortController().signal), true);
  assert.deepEqual(calls, [["s", { messageAround: "old", messageLimit: 60, contentLimit: 65536 }]]);
  assert.equal(r.view().focus, null);
  assert.equal(r.view().restored, true);
  assert.deepEqual(r.visible().map((row) => row.id), ["old"]);
  assert.equal(r.get().messages, live);
  await r.loadTranscriptPage("s", "after");
  assert.equal(r.view().restored, true);
  r.returnToLatestTranscript("s");
  assert.equal(r.view(), undefined);
});

test("a loaded reading anchor does not fetch or replace the existing reading range", async () => {
  const r = reader(async () => { throw new Error("unexpected read"); }, { messages: [message("old")] });
  assert.equal(await r.restoreTranscriptReading("s", bookmark, new AbortController().signal), true);
  assert.equal(r.view(), undefined);
});

test("input cancellation prevents a delayed restoration from replacing the current view", async () => {
  const pending = deferred();
  const r = reader(() => pending.promise);
  const controller = new AbortController();
  const request = r.restoreTranscriptReading("s", bookmark, controller.signal);
  controller.abort();
  assert.equal(r.view(), undefined);
  pending.resolve(page([message("old")]));
  assert.equal(await request, false);
  assert.equal(r.view(), undefined);
});

test("search navigation owns a delayed reading restoration", async () => {
  const pending = deferred();
  let calls = 0;
  const r = reader(() => ++calls === 1 ? pending.promise : Promise.resolve(page([message("hit")])));
  const request = r.restoreTranscriptReading("s", bookmark, new AbortController().signal);
  await r.navigateTranscript(target("hit"));
  pending.resolve(page([message("old")]));
  assert.equal(await request, false);
  assert.equal(r.view().focus.messageId, "hit");
});

test("session changes, eviction and new turns invalidate a delayed reading restoration", async () => {
  for (const patch of [
    { activeSessionId: "other" }, { retainedSessionIds: [] }, { runningSessions: { s: true } },
  ]) {
    const pending = deferred();
    const r = reader(() => pending.promise);
    const request = r.restoreTranscriptReading("s", bookmark, new AbortController().signal);
    r.set(patch);
    pending.resolve(page([message("old")]));
    assert.equal(await request, false);
    assert.equal(r.view(), undefined);
  }
});

test("missing reading anchors and IO failures fall back without a stuck loading view", async () => {
  for (const read of [async () => page([message("different")]), async () => { throw new Error("read failed"); }]) {
    const r = reader(read);
    assert.equal(await r.restoreTranscriptReading("s", bookmark, new AbortController().signal), false);
    assert.equal(r.view(), undefined);
  }
});

test("selection revalidation cannot remove a restored range, but an explicit rewrite can", async () => {
  const r = reader(async () => page([message("old")]), {
    messages: [message("stale-tail")], selectingSessionId: "s",
  });
  assert.equal(await r.restoreTranscriptReading("s", bookmark, new AbortController().signal), true);
  r.set({ messages: [message("tail")], selectingSessionId: undefined });
  assert.equal(r.view().restored, true);
  r.set({ messages: [message("tail", "edited")] });
  assert.equal(r.view(), undefined);
});

test("a restored range joins live output only after paging closes the gap", async () => {
  const calls = [];
  const canonical = [message("cached-before"), message("tail", "streaming")];
  const r = reader(async (_id, options) => {
    calls.push(options);
    return calls.length === 1
      ? page([message("old")], { messageStart: 20, messageEnd: 80 })
      : page([message("tail", "persisted")], {
          messageStart: 80, messageEnd: 100, hasMoreAfter: false,
        });
  }, { messages: canonical, runningSessions: { s: true } });
  await r.restoreTranscriptReading("s", bookmark, new AbortController().signal);
  assert.deepEqual(r.visible().map((row) => row.id), ["old"], "do not skip unloaded history");
  await r.loadTranscriptPage("s", "after");
  assert.equal(r.view().hasMoreAfter, false);
  assert.deepEqual(r.visible().map((row) => row.id), ["old", "tail"], "do not prepend cached rows on continuation");
  assert.equal(r.visible().at(-1).content, "streaming");
  r.set({ messages: [message("cached-before"), message("tail", "complete"), message("new")], runningSessions: {} });
  assert.deepEqual(r.visible().map((row) => row.id), ["old", "tail", "new"]);
  assert.equal(r.visible().find((row) => row.id === "tail").content, "complete");
  assert.equal(r.get().messages.some((row) => row.id === "old"), false, "reading must not populate model input");
});

test("a restored range already at the tail uses canonical updates without adding older cached rows", () => {
  const restored = { ...transcriptViewFromSession(page([message("tail", "persisted")], {
    messageStart: 90, messageEnd: 100, hasMoreAfter: false,
  }).session), restored: true };
  const live = [message("before"), message("tail", "latest"), message("next")];
  assert.deepEqual(transcriptViewMessages(live, restored).map((row) => [row.id, row.content]),
    [["tail", "latest"], ["next", "next"]]);
  const search = { ...restored, focus: { ...target("tail"), requestId: 1 } };
  assert.deepEqual(transcriptViewMessages(live, search).map((row) => [row.id, row.content]),
    [["tail", "persisted"]], "explicit search keeps its selected snapshot");
});

test("a bookmark inside the page being revalidated keeps that page instead of a narrower window", async () => {
  // Returning to a retained session commits its page while `selectingSessionId`
  // is still set and then swaps `messages` for the revalidated window. The
  // bookmarked row is already in that page, so restoration must publish the page
  // itself: reading a range around the anchor would both narrow the transcript
  // and report `hasMoreAfter`, which paints the load-later affordance on a
  // conversation nobody left.
  const r = reader(async () => { throw new Error("unexpected read"); }, {
    messages: [message("old"), message("tail")], selectingSessionId: "s",
  });
  assert.equal(await r.restoreTranscriptReading("s", bookmark, new AbortController().signal), true);
  assert.deepEqual(r.visible().map((row) => row.id), ["old", "tail"]);
  assert.equal(r.view().restored, true);
  assert.equal(r.view().hasMoreAfter, false);
});

test("a saved anchor does not supersede in-flight navigation when both rows are loaded", async () => {
  const focused = {
    ...transcriptViewFromSession(page([message("old"), message("target")]).session, {
      ...target("target"), requestId: 7,
    }),
    loading: "target",
  };
  const r = reader(async () => { throw new Error("automatic restore must not read"); }, {
    messages: [message("old"), message("target")],
    selectingSessionId: "s",
    transcriptViews: { s: focused },
  });

  assert.equal(await r.restoreTranscriptReading("s", bookmark, new AbortController().signal), false);
  assert.equal(r.view(), focused, "explicit navigation keeps ownership of the reading view");
});

test("prepareReturnToLatestTranscript invalidates pending read while keeping messages visible until completion", async () => {
  const pendingPage = deferred();
  const r = reader(() => pendingPage.promise, {
    transcriptViews: {
      s: {
        messages: [message("hist-1"), message("hist-2")],
        messageStart: 20,
        messageEnd: 40,
        hasMoreBefore: true,
        hasMoreAfter: true,
        focus: null,
        restored: true,
        loading: null,
      },
    },
  });
  assert.equal(r.view().loading, null);
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["hist-1", "hist-2"],
  );

  const load = r.loadTranscriptPage("s", "before");
  assert.equal(r.view().loading, "before");

  const complete = r.prepareReturnToLatestTranscript("s");
  assert.equal(r.view().loading, null, "loading cleared synchronously");
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["hist-1", "hist-2"],
    "messages stay visible",
  );
  assert.equal(r.view().restored, true);
  assert.equal(r.view().hasMoreBefore, true);

  pendingPage.resolve(page([message("stale-page")]));
  await load;

  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["hist-1", "hist-2"],
    "pending read stale completion ignored",
  );
  assert.equal(r.view().loading, null);

  complete();
  assert.equal(r.view(), undefined, "completion clears prepared view");
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["tail"],
  );
});

test("subsequent navigation survives stale completion from prepareReturnToLatestTranscript", async () => {
  const r = reader(async () => page([message("search-hit")]), {
    transcriptViews: {
      s: {
        messages: [message("hist-1")],
        messageStart: 20,
        messageEnd: 40,
        hasMoreBefore: true,
        hasMoreAfter: true,
        focus: null,
        loading: null,
      },
    },
  });
  const complete = r.prepareReturnToLatestTranscript("s");
  assert.notEqual(r.view(), undefined);

  await r.navigateTranscript(target("search-hit"));
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["search-hit"],
  );
  assert.equal(r.view().focus.messageId, "search-hit");

  complete();
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["search-hit"],
    "navigation view survived stale completion",
  );
  assert.equal(r.view().focus.messageId, "search-hit");
});

test("repeated preparation retires previous completion closure", () => {
  const r = reader(async () => page([]), {
    transcriptViews: {
      s: {
        messages: [message("hist-1")],
        messageStart: 20,
        messageEnd: 40,
        hasMoreBefore: true,
        hasMoreAfter: true,
        focus: null,
        loading: null,
      },
    },
  });
  const complete1 = r.prepareReturnToLatestTranscript("s");
  const view1 = r.view();
  const complete2 = r.prepareReturnToLatestTranscript("s");
  const view2 = r.view();

  assert.notEqual(view1, view2, "view identity replaced on each preparation");

  complete1();
  assert.equal(r.view(), view2, "previous completion is retired");

  complete2();
  assert.equal(r.view(), undefined, "current completion clears prepared view");
});

test("prepareReturnToLatestTranscript is a no-op when no historical view exists", () => {
  const r = reader(async () => page([]));
  assert.equal(r.view(), undefined);

  const complete = r.prepareReturnToLatestTranscript("s");
  assert.equal(typeof complete, "function");
  assert.equal(r.view(), undefined, "did not create a transcript view");

  complete();
  assert.equal(r.view(), undefined, "completion is a no-op");
  assert.deepEqual(
    r.visible().map((m) => m.id),
    ["tail"],
  );
});
