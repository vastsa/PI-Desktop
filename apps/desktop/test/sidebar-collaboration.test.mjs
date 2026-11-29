import assert from "node:assert/strict";
import test from "node:test";
import {
  collaborationAttention,
  eligibleCollaborationSessionIds,
  indexSidebarCollaborations,
  projectSessionCollaborationSidebarRows,
} from "../src/lib/session-collaboration-sidebar.ts";

const globalPlugin = { enabled: true, sessionCollaborationSidebar: true };
const session = (id, projectPath = "/repo", extra = {}) => ({ id, projectPath, ...extra });
const ref = (sessionId, available) => ({ sessionId, available });
const parent = (sessionId, ...ids) => ({ sessionId, createdSessions: ids.map((id) => ref(id)) });
const worker = (sessionId, creator) => ({ sessionId, createdBySession: ref(creator) });
const ids = (items) => items.map(({ id }) => id);
function project(sessions, records, plugins = [globalPlugin], meta = {}) {
  const eligible = eligibleCollaborationSessionIds(plugins, [sessions], meta);
  const rows = projectSessionCollaborationSidebarRows(sessions, indexSidebarCollaborations(records, eligible));
  assert.deepEqual(rows.flatMap(({ session, children }) => [session.id, ...ids(children)]).sort(), ids(sessions).sort(),
    "Every session is represented exactly once on this page");
  return rows.map(({ session, children }) => [session.id, ...ids(children)]);
}

test("the live opt-in and each row's own project determine eligibility", () => {
  const sessions = [session("local", "/Repo/pkg"), session("elsewhere", "/Repo-other"), session("temp", " "),
    session("archived"), session("pinned"), session("import", "/repo", { source: "pi-native" }),
    session("native-pi:n"), session("remote:r"), session("host", "/repo", { source: "remote" })];
  const meta = { pinned: { pinned: true }, archived: { archived: true } };
  const eligible = (...plugins) => [...eligibleCollaborationSessionIds(plugins, [sessions], meta)];
  assert.deepEqual(eligible({ enabled: true, id: "pi.session-orchestrator", status: "ready" }), []);
  assert.deepEqual(eligible({ ...globalPlugin, enabled: false }), []);
  assert.deepEqual(eligible({ ...globalPlugin, scope: { mode: "projects", projects: ["/repo"] } }), ["local"]);
  assert.deepEqual(eligible(globalPlugin), ["local", "elsewhere", "temp"]);
});

test("nest only reciprocal on-page edges in sorted order; never pull the parent across sections", () => {
  const w = session("w"), p = session("p"), idle = session("idle"), other = session("other"), foreign = session("foreign", "/other");
  const rows = [w, other, p, foreign, idle];
  const info = [worker("w", "p"), worker("idle", "p"), parent("p", "idle", "foreign", "w"), worker("foreign", "p")];
  assert.deepEqual(project(rows, info), [["other"], ["p", "w", "idle"], ["foreign"]]);
  assert.deepEqual(project(rows.slice(0, 2), info), [["w"], ["other"]]);
  for (const reason of [{ pinned: true }, { archived: true }]) {
    assert.deepEqual(project(rows, info, [globalPlugin], { p: reason }), rows.map(({ id }) => [id]));
  }
});

test("one-sided, unavailable, deep and cyclic references do not swallow rows", () => {
  const sessions = ["p", "w", "grandchild", "lost", "unknown", "one-way", "cycleA", "cycleB"].map((id) => session(id));
  const records = [
    { sessionId: "p", createdSessions: [ref("w"), ref("lost", false), ref("unknown")] },
    { ...worker("w", "p"), createdSessions: [ref("grandchild")] }, worker("grandchild", "w"), worker("lost", "p"),
    { sessionId: "unknown", createdBySession: ref("p", false) }, worker("one-way", "p"),
    { ...worker("cycleA", "cycleB"), createdSessions: [ref("cycleB")] },
    { ...worker("cycleB", "cycleA"), createdSessions: [ref("cycleA")] },
  ];
  assert.deepEqual(project(sessions, records), [["p", "w"], ["grandchild"], ["lost"], ["unknown"], ["one-way"], ["cycleA"], ["cycleB"]]);
});

test("workers beyond eight references or the hundred-session host window remain ordinary rows", () => {
  const workers = Array.from({ length: 9 }, (_, i) => `w${i}`);
  const rows = [session("p"), ...workers.map((id) => session(id))];
  const records = [parent("p", ...workers), ...workers.map((id) => worker(id, "p"))];
  assert.deepEqual(project(rows, records), [["p", ...workers.slice(0, 8)], ["w8"]]);
  const fillers = Array.from({ length: 99 }, (_, i) => ({ sessionId: `other${i}` }));
  assert.deepEqual(project(rows, [...fillers, ...records]), rows.map(({ id }) => [id]));
});

test("live work supersedes stale failure and a pending permission is counted only as waiting", () => {
  assert.equal(collaborationAttention("failed", true, true), "permission");
  assert.equal(collaborationAttention("waiting_permission", false, false), "permission");
  assert.equal(collaborationAttention("failed", false, false), "failed");
  assert.equal(collaborationAttention("failed", false, true), undefined);
  assert.equal(collaborationAttention("completed", false, false), undefined);
});
