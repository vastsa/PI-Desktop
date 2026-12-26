import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createRequestLifecycle } = await import("../electron/main/runtime/request-lifecycle.ts");

function fixture(context) {
  const released = [], errors = [];
  const requests = createRequestLifecycle({
    busy: () => false,
    released: (...args) => released.push(args),
    log: error => errors.push(error),
  });
  context.after(() => requests.dispose());
  return { requests, released, errors };
}

const terminal = turnId => ({ sessionId: "session", turnId, event: { type: "agent_end", messageIds: [] } });
const bash = sourceTurnId => ({ kind: "bash", sourceTurnId, id: "job", host: {} });

test("artifact admission follows one trusted origin across delayed and batched continuations", context => {
  const { requests } = fixture(context);
  requests.bind("session", "first");
  requests.bind("session", "newer");
  assert.equal(requests.continuationRoot("session", { ...bash("first"), ids: ["job", "other"] }), "first");
  requests.bind("session", "resume", bash("first"));
  const batch = { kind: "subagent", deliveries: [{ originTurnId: "resume" }, { originTurnId: "resume" }] };
  assert.equal(requests.continuationRoot("session", batch), "first");
  requests.bind("session", "report", batch);
  assert.equal(requests.continuationRoot("session", bash("report")), "first");
  assert.equal(requests.continuationRoot("session", undefined), undefined);
  assert.equal(requests.continuationRoot("session", { kind: "subagent", deliveries: [] }), undefined);
  assert.equal(requests.continuationRoot("session", { ...batch, deliveries: [...batch.deliveries, { originTurnId: "newer" }] }), undefined);
  requests.settle("session", "report", false);
  assert.equal(requests.bind("session", "late", { ...bash("report"), requestId: "first" }), "first");
  assert.equal(requests.canAnnounce("session", "late"), false);
});

test("a newer settlement leaves a delayed terminal available only until session teardown", context => {
  const { requests } = fixture(context);
  requests.bind("session", "old");
  requests.bind("session", "new");
  requests.defer(terminal("new"));
  requests.defer(terminal("old"));
  assert.equal(requests.settle("session", "new", false)?.turnId, "new");
  assert.equal(requests.settle("session", "old", false)?.turnId, "old");
  requests.defer(terminal("old"));
  requests.forget("session");
  assert.equal(requests.settle("session", "old", false), undefined);
});

test("overlapping turns consume only their own first terminal and preserve the newer wait", context => {
  const { requests } = fixture(context);
  requests.bind("session", "old");
  requests.defer(terminal("old"));
  requests.bind("session", "new");
  requests.defer({ ...terminal("new"), event: { type: "error", message: "failed" } });
  requests.defer(terminal("new"));
  assert.equal(requests.settle("session", "old", false)?.turnId, "old");
  assert.equal(requests.settle("session", "new", true, async () => true)?.event.type, "error");
  assert.equal(requests.settle("session", "old", false), undefined);
  assert.deepEqual(requests.active("session"), ["new"]);
});

test("a duplicate terminal during persistence cannot consume the next request's event", context => {
  const { requests } = fixture(context);
  requests.bind("session", "first");
  requests.defer(terminal("first"));
  assert.equal(requests.settle("session", "first", false).requestPending, false);
  assert.equal(requests.defer(terminal("first")), true);
  requests.bind("session", "second");
  requests.defer(terminal("second"));
  assert.equal(requests.settle("session", "second", false)?.turnId, "second");
});

test("only the originating Goal owns a chain across promotion, cancellation and teardown", async context => {
  const { requests, released } = fixture(context);
  requests.bind("session", "source");
  requests.bindGoal("session", "source", "original");
  requests.bind("session", "report", { kind: "subagent", deliveries: [{ originTurnId: "source" }] });
  requests.bind("session", "promoted");
  requests.bindGoal("session", "promoted", "replacement");
  requests.bind("session", "output", bash("report"));
  assert.equal(requests.goalRunFor("session", "output"), "original");
  assert.equal(requests.ownsPending("session", "output", new Set(["source"])), true);
  assert.equal(requests.ownsPending("session", "promoted", new Set(["report"])), false);
  assert.equal(requests.ownsPending("session", "promoted", new Set()), true);
  requests.settle("session", "output", true, async () => false);
  requests.cancel("session");
  assert.equal(requests.goalRunFor("session", "output"), undefined);
  await requests.reconcile("session");
  assert.deepEqual(released, [["session", "output", new Set(["original", "replacement"])]]);
  requests.bind("session", "late", bash("report"));
  assert.equal(requests.goalRunFor("session", "late"), undefined);
});

test("a promoted question cannot own the original chain or revive late successes", context => {
  const { requests } = fixture(context);
  requests.bind("session", "first");
  requests.settle("session", "first", true, async () => true);
  assert.equal(requests.bind("session", "second"), "second");
  requests.settle("session", "second", true, async () => true);
  assert.equal(requests.bind("session", "third", bash("first")), "first");
  assert.equal(requests.bind("session", "fourth", { kind: "subagent", deliveries: [{ originTurnId: "third" }] }), "first");
  requests.settle("session", "fourth", false);
  requests.bind("session", "late", bash("first"));
  requests.bind("session", "later", bash("second"));
  assert.equal(requests.canAnnounce("session", "late"), false);
  assert.equal(requests.canAnnounce("session", "later"), false);
  requests.bind("session", "new");
  assert.equal(requests.canAnnounce("session", "new"), true);
});

test("a promoted question leaves only the correct waiting execution groups active", async context => {
  const { requests } = fixture(context);
  const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
  const { activeRequestEntries } = await import("../src/lib/turn-process.ts");
  const { sessionHasPendingBackgroundWork } = await import("../electron/main/runtime/subagent-continuations.ts");
  const sources = new Set();
  const work = await sessionHasPendingBackgroundWork("session", () => ({ call: async () => ({
    hasActiveOrPending: true, pendingTurnIds: ["resume"],
  }) }), () => ({ call: async method => method === "backgroundContinuations.list" ? { pending: [
    { sessionId: "session", sourceTurnId: "third" }, { sessionId: "other", sourceTurnId: "foreign" },
  ] } : { tasks: [] } }), [], sources);
  assert.equal(work, true);
  assert.deepEqual([...sources], ["resume", "third"]);
  requests.bind("session", "first");
  requests.bind("session", "resume", bash("first"));
  requests.bind("session", "third");
  requests.bind("session", "promoted");
  requests.defer(terminal("promoted"));
  const result = requests.settle("session", "promoted", true, async () => true, sources);
  assert.deepEqual(result.requestTurnIds, ["first", "resume", "third"]);
  const { entries } = buildTranscriptEntries(["first", "third", "promoted"].map(turnId => ({
    role: "assistant", turnId, content: turnId, id: turnId, createdAt: new Date().toISOString(),
  })));
  assert.deepEqual([...activeRequestEntries(entries, undefined, result.requestTurnIds)], ["first", "third"]);
  assert.deepEqual(requests.activity().session, result.requestTurnIds);
  requests.forget("session");
  assert.deepEqual(requests.activity(), {});
});

test("a partial pending-work read cannot attribute all work to an unrelated root", async () => {
  const { sessionHasPendingBackgroundWork } = await import("../electron/main/runtime/subagent-continuations.ts");
  const sources = new Set();
  const pending = await sessionHasPendingBackgroundWork("session", () => ({ call: async () => ({
    hasActiveOrPending: true, pendingTurnIds: ["other"],
  }) }), () => ({ call: async () => { throw new Error("Host unavailable"); } }), [], sources);
  assert.equal(pending, true);
  assert.equal(sources.size, 0);
});

test("Stop All blocks late Bash and subagent admissions even after the next question starts", context => {
  const { requests } = fixture(context);
  requests.bind("session", "source");
  requests.cancel("session");
  assert.equal(requests.canAnnounce("session", "source"), false);
  requests.settle("session", "source", false);
  requests.bind("session", "new");
  for (const origin of [
    bash("source"),
    { kind: "subagent", deliveries: [{ originTurnId: "source" }] },
    { kind: "subagent", deliveries: [{ originTurnId: "new" }, { originTurnId: "source" }] },
  ]) {
    assert.throws(() => requests.assertAdmission("session", origin), { errorCode: "PERMISSION_DENIED" });
  }
  requests.assertAdmission("session", bash("new"));
  assert.equal(requests.canAnnounce("session", "new"), true);
});

test("a stale idle probe cannot release a replacement turn or a deleted session", async context => {
  const { requests, released } = fixture(context);
  for (const remove of [false, true]) {
    const read = Promise.withResolvers();
    requests.bind("session", "first");
    requests.settle("session", "first", true, () => read.promise);
    const pending = requests.reconcile("session");
    if (remove) requests.forget("session");
    else requests.bind("session", "next", bash("first"));
    read.resolve(false);
    await pending;
    assert.deepEqual(released, []);
    assert.equal(requests.waiting("session"), !remove);
  }
});

test("a failed read holds only its session and concurrent drain signals release exactly once", async context => {
  const { requests, released, errors } = fixture(context);
  let unavailable = true;
  requests.settle("session", "first", true, async () => {
    if (unavailable) throw new Error("temporarily unavailable");
    return false;
  });
  await requests.reconcile("session");
  assert.equal(errors.length, 1);
  assert.equal(requests.waiting("session"), true);
  assert.equal(requests.waiting("other"), false);
  unavailable = false;
  await Promise.all([requests.reconcile("session"), requests.reconcile("session")]);
  assert.deepEqual(released, [["session", "first", new Set()]]);
});
