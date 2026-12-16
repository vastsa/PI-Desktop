import assert from "node:assert/strict";
import test from "node:test";
import { getVisibleProjectSessions } from "../src/lib/sidebar-project-sessions.ts";
import { getVisibleRecentSessions } from "../src/lib/sidebar-recent-sessions.ts";
import {
  collaborationAttention,
  collaborationRefreshKey,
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

test("the tenth Recent and Projects root carries its complete creator family outside the quota", () => {
  const peers = Array.from({ length: 9 }, (_, index) => session(`recent-${index}`, "/repo", {
    updatedAt: new Date(10_000 - index * 100).toISOString(),
  }));
  const creator = session("creator", "/repo", { updatedAt: new Date(0).toISOString() });
  const nextRoot = session("next-root", "/repo", { updatedAt: new Date(-1).toISOString() });
  const workers = Array.from({ length: 6 }, (_, index) => session(`worker-${index}`, "/repo", {
    updatedAt: new Date(1 + index).toISOString(),
  }));
  const candidates = [...peers, creator, nextRoot, ...workers];
  const records = [parent(creator.id, ...ids(workers)), ...workers.map(({ id }) => worker(id, creator.id))];
  const eligible = eligibleCollaborationSessionIds([globalPlugin], [candidates], {});
  const rows = projectSessionCollaborationSidebarRows(candidates, indexSidebarCollaborations(records, eligible));
  const roots = rows.map(({ session }) => session);
  const recent = getVisibleRecentSessions(roots, 10);
  const projects = getVisibleProjectSessions(roots, false);

  for (const [name, page] of [["Recent", recent.visibleSessions], ["Projects", projects.visibleSessions]]) {
    assert.equal(page.length, 10);
    assert.equal(page.at(-1).id, creator.id, `${name} includes the creator as its tenth root`);
    const family = rows.find((row) => row.session.id === page.at(-1).id);
    assert.deepEqual(family.children.map(({ id }) => id), ids(workers));
    assert.equal(page.length + family.children.length, 16, `${name} shows nine peers and all six workers`);
  }
  assert.equal(recent.nextPageCount, 1);
  assert.equal(projects.hiddenCount, 1);
  assert.equal(rows.length, 11, "workers do not consume root slots or shift the next page");
});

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

test("all 23 reciprocal workers nest; rows outside the hundred-session host window remain ordinary rows", () => {
  const workers = Array.from({ length: 23 }, (_, i) => `w${i}`);
  const rows = [session("p"), ...workers.map((id) => session(id))];
  const records = [parent("p", ...workers), ...workers.map((id) => worker(id, "p"))];
  assert.deepEqual(project(rows, records), [["p", ...workers]]);
  const fillers = Array.from({ length: 99 }, (_, i) => ({ sessionId: `other${i}` }));
  assert.deepEqual(project(rows, [...fillers, ...records]), rows.map(({ id }) => [id]));
});

test("the collaboration refresh key tracks only eligible session updates", () => {
  const eligible = new Set(["worker"]);
  const worker = session("worker", "/repo", { updatedAt: "2026-01-01T00:00:00.000Z" });
  const bystander = session("bystander", "/repo", { updatedAt: "2026-01-01T00:00:00.000Z" });
  const key = collaborationRefreshKey([worker, bystander], eligible);
  assert.equal(
    collaborationRefreshKey([worker, { ...bystander, updatedAt: "2026-01-02T00:00:00.000Z" }], eligible),
    key,
    "an ineligible session update keeps the snapshot",
  );
  assert.notEqual(
    collaborationRefreshKey([{ ...worker, updatedAt: "2026-01-02T00:00:00.000Z" }, bystander], eligible),
    key,
    "an eligible session update refreshes the collaboration list",
  );
  assert.notEqual(collaborationRefreshKey([bystander], eligible), key, "removing an eligible row refreshes");
});

test("live work supersedes stale failure and a pending permission is counted only as waiting", () => {
  assert.equal(collaborationAttention("failed", true, true), "permission");
  assert.equal(collaborationAttention("waiting_permission", false, false), "permission");
  assert.equal(collaborationAttention("failed", false, false), "failed");
  assert.equal(collaborationAttention("failed", false, true), undefined);
  assert.equal(collaborationAttention("completed", false, false), undefined);
});
