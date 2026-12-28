import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveRunSystem } from "../electron/main/plugin-run-context.ts";

const noHost = { call: () => assert.fail("Unexpected host call") };
const identity = { pluginId: "demo", runId: "job", token: "fixture" };
const live = () => {};

async function projectFixture(t) {
  const tmp = await mkdtemp(join(await realpath(tmpdir()), "plugin-run-context-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const project = join(tmp, "project");
  await mkdir(project);
  return { tmp, project };
}

test("no opt-in preserves the system verbatim and does not load project context", async () => {
  for (const context of [undefined, {}, { projectInstructions: false, memory: false, defaultPrompt: false, skills: [] }]) {
    for (const system of [undefined, "", "  plugin prompt\n"]) {
      assert.equal(await resolveRunSystem({ system, context }, "not an absolute path", noHost, live), system);
    }
  }
});

test("the static default is stable and needs neither a project nor a host read", async () => {
  const context = { defaultPrompt: true };
  const defaultPrompt = await resolveRunSystem({ context }, undefined, noHost, live);
  assert.match(defaultPrompt, /concise, direct, and actionable/);
  assert.doesNotMatch(defaultPrompt, /Bash|ToolSearch|TodoWrite|sessionId|\d{4}-\d{2}-\d{2}/);
  assert.equal(await resolveRunSystem({ context, system: " plugin " }, undefined, noHost, live), `${defaultPrompt}\n\n plugin `);
});

test("memory uses just the authorized project path, with no fallback", async t => {
  const { project } = await projectFixture(t);
  const calls = [];
  const host = { call: async (...args) => {
    calls.push(args);
    return { memory: { content: "  scoped note  ", entries: ["not serialized separately"] } };
  } };
  const result = await resolveRunSystem({ system: "task", context: { memory: true } }, project, host, live, undefined, identity);
  assert.match(result, /Project memory\n\nscoped note\n\ntask$/);
  assert.deepEqual(calls, [["pluginAgent.check", { ...identity, includeMemory: true }]]);
  const context = { memory: true };
  await assert.rejects(resolveRunSystem({ context }, undefined, noHost, live), /project/i);
  await assert.rejects(resolveRunSystem({ context }, "relative/project", noHost, live), /project/i);
  await assert.rejects(resolveRunSystem({ context }, project, { call: async () => ({}) }, live, undefined, identity), /memory/i);
  const failure = new Error("unavailable");
  await assert.rejects(resolveRunSystem({ context }, project, { call: async () => { throw failure; } }, live, undefined, identity), failure);
});

test("revocation while the host read is pending discards loaded context", async t => {
  const { project } = await projectFixture(t);
  let revoked = false;
  let finish;
  const host = { call: () => new Promise(resolve => { finish = resolve; }) };
  const error = new Error("grant revoked");
  const result = resolveRunSystem({ context: { memory: true } }, project, host, () => {
    if (revoked) throw error;
  }, undefined, identity);
  revoked = true;
  finish({ memory: { content: "private content" } });
  await assert.rejects(result, error);
});

test("unsupported skills fail before fetching any other requested context", async t => {
  const { project } = await projectFixture(t);
  for (const id of ["pi-desktop/plugin-development", "pi-desktop/imagegen", "pi-desktop/visualize", "third-party/skill", "../AGENTS.md"]) {
    await assert.rejects(resolveRunSystem({ context: { skills: [id], memory: true } }, project, noHost, live), /skill.*not supported/i);
  }
});

test("project documents use only the run reader and explicitly enabled skills", async t => {
  const { project } = await projectFixture(t);
  const seen = [];
  const row = { id: "review", level: "project", projectPath: project, enabled: true, path: join(project, "review.md") };
  const host = { call: async (method, params) => {
    assert.equal(method, "skills.list");
    assert.deepEqual(params, { level: "project", projectPath: project });
    return { skills: [row] };
  } };
  const read = async path => { seen.push(path); return "body"; };
  const input = { context: { skills: ["review"], projectInstructions: true } };
  assert.match(await resolveRunSystem(input, project, host, live, read), /Project skill: review/);
  assert.deepEqual(seen, ["review.md", "AGENTS.md"]);
  for (const change of [{ enabled: false }, { enabled: true, level: "global" }, { level: "project", path: join(project, "..", "other.md") }]) {
    Object.assign(row, change);
    await assert.rejects(resolveRunSystem(input, project, host, live, read), /skill/i);
  }
  assert.equal(seen.length, 2);
});
