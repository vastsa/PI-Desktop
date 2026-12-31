import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { recordActiveBackgroundSubagents } = await import("../electron/main/runtime/background-subagent-registry.ts");
const { readPrivateSubagentSkill } = await import("../electron/main/runtime/subagent-private-skills.ts");

const identity = { owner: "worker", turnId: "t", delegationId: "d" };
const skill = { id: "subagent:abc", name: "My notes", baseDir: "/private/abc", body: "PRIVATE_BODY" };
function fixture() {
  const calls = [];
  const sidecar = {};
  const state = { sidecar, host: { async call(method, params) { calls.push({ method, params }); return { skill }; } } };
  recordActiveBackgroundSubagents(state, { sessionId: "s", subagents: [
    { delegationId: "d", taskTurnId: "t", agentName: "worker", status: "running" },
    { delegationId: "other", taskTurnId: "t", agentName: "other", status: "running" },
  ] });
  const read = (privateSkill, sessionId = "s") => readPrivateSubagentSkill(state, sidecar, {
    sessionId, privateSkill, signal: new AbortController().signal,
  }, skill.id);
  return { read, calls, state };
}

test("private reads require the live delegation, role, turn and session", async () => {
  const { read, calls } = fixture();
  for (const wrong of [undefined, { ...identity, owner: "other" }, { ...identity, delegationId: "other" }, { ...identity, turnId: "old" }]) {
    assert.equal((await read(wrong)).ok, false);
  }
  assert.equal((await read(identity, "other")).ok, false);
  assert.equal(calls.length, 0);
  const result = await read(identity);
  assert.equal(result.ok, true);
  assert.match(result.content, /PRIVATE_BODY/);
  assert.deepEqual(calls, [{ method: "agents.readPrivateSkill", params: { id: "worker", skillId: skill.id } }]);
});

test("private reads reject late results and do not disclose lookup errors", async () => {
  for (const revoke of [state => { state.sidecar = {}; }, state => {
    recordActiveBackgroundSubagents(state, { sessionId: "s", subagents: [] });
  }, () => { throw new Error("PRIVATE_PATH"); }]) {
    const { state, read } = fixture();
    state.host.call = async () => { revoke(state); return { skill }; };
    const result = await read(identity);
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|My notes/);
  }
});
