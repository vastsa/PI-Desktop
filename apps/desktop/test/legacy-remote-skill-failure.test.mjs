import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createUserSkillResolver } = await import("../electron/main/runtime/user-skill-resolver.ts");
const { createSessionSkillScopes } = await import("../electron/main/runtime/session-skill-scopes.ts");
const { userSkillsForSkillFailure } = await import("../electron/main/runtime/skill-failure-catalog.ts");

const LEGACY_PATH = "/srv/legacy-repo";
const LOCAL_PROJECT_SKILL = {
  id: "local-secret",
  name: "local-secret",
  level: "project",
  enabled: true,
  path: `${LEGACY_PATH}/.agents/skills/local-secret.md`,
};
const GLOBAL_LINT = {
  id: "lint",
  name: "lint",
  level: "global",
  enabled: true,
  path: "/home/u/.agents/skills/lint.md",
};

function catalogHost({ session, remote, skillsList, skillsActive }) {
  const calls = [];
  return {
    calls,
    isAvailable: () => true,
    async call(method, params) {
      calls.push([method, params]);
      if (method === "session.get") return { session };
      if (method === "skills.list") return { skills: skillsList };
      if (method === "skills.active") return { skills: skillsActive };
      assert.fail(`unexpected Host RPC ${method}`);
    },
    remote,
  };
}

test("a legacy remote Skill failure lists globals and never scans the remote path locally", async () => {
  const sessionId = "L";
  const remote = { hostKey: "A", path: LEGACY_PATH };
  const sessionProjects = new Map([[sessionId, LEGACY_PATH]]);
  const skillScopes = createSessionSkillScopes();
  const host = catalogHost({
    session: { id: sessionId, projectPath: LEGACY_PATH, remoteWorkspace: remote },
    remote,
    skillsList: [GLOBAL_LINT],
    skillsActive: [LOCAL_PROJECT_SKILL, GLOBAL_LINT],
  });
  const resolver = createUserSkillResolver({ host }, sessionProjects, { app() {} }, skillScopes);
  resolver.prepareLaunch(sessionId, remote)(
    LEGACY_PATH,
    await resolver.activeUserSkills(LEGACY_PATH, remote),
  )("turn-l");
  host.calls.length = 0;

  const listed = await userSkillsForSkillFailure({
    sessionId,
    projectPath: LEGACY_PATH,
    skillScopes,
    host,
    activeUserSkills: resolver.activeUserSkills,
  });
  assert.deepEqual(listed.map((skill) => skill.id), ["lint"]);
  assert.equal(
    host.calls.some(([method, params]) => method === "skills.active" && params?.projectPath === LEGACY_PATH),
    false,
  );
  assert.deepEqual(host.calls, [["skills.list", { level: "global", projectPath: LEGACY_PATH }]]);
});

test("a legacy remote Skill failure still avoids a local scan after the turn scope is gone", async () => {
  const sessionId = "L";
  const remote = { hostKey: "A", path: LEGACY_PATH };
  const sessionProjects = new Map([[sessionId, LEGACY_PATH]]);
  const skillScopes = createSessionSkillScopes();
  const host = catalogHost({
    session: { id: sessionId, projectPath: LEGACY_PATH, remoteWorkspace: remote },
    remote,
    skillsList: [GLOBAL_LINT],
    skillsActive: [LOCAL_PROJECT_SKILL],
  });
  const resolver = createUserSkillResolver({ host }, sessionProjects, { app() {} }, skillScopes);

  const listed = await userSkillsForSkillFailure({
    sessionId,
    projectPath: LEGACY_PATH,
    skillScopes,
    host,
    activeUserSkills: resolver.activeUserSkills,
  });
  assert.deepEqual(listed.map((skill) => skill.id), ["lint"]);
  assert.equal(host.calls.some(([method]) => method === "skills.active"), false);
  assert.deepEqual(host.calls, [
    ["session.get", { id: sessionId, messageLimit: 1 }],
    ["skills.list", { level: "global", projectPath: LEGACY_PATH }],
  ]);
});

test("an unclassified Skill failure does not scan a filesystem project path", async () => {
  const sessionId = "L";
  const sessionProjects = new Map([[sessionId, LEGACY_PATH]]);
  const skillScopes = createSessionSkillScopes();
  const host = {
    calls: [],
    isAvailable: () => true,
    async call(method, params) {
      this.calls.push([method, params]);
      if (method === "session.get") throw new Error("session unavailable");
      if (method === "skills.active") {
        return { skills: params?.projectPath === LEGACY_PATH ? [LOCAL_PROJECT_SKILL] : [GLOBAL_LINT] };
      }
      assert.fail(`unexpected Host RPC ${method}`);
    },
  };
  const resolver = createUserSkillResolver({ host }, sessionProjects, { app() {} }, skillScopes);
  const listed = await userSkillsForSkillFailure({
    sessionId,
    projectPath: LEGACY_PATH,
    skillScopes,
    host,
    activeUserSkills: resolver.activeUserSkills,
  });
  assert.deepEqual(listed.map((skill) => skill.id), ["lint"]);
  assert.equal(
    host.calls.some(([method, params]) => method === "skills.active" && params?.projectPath === LEGACY_PATH),
    false,
  );
  assert.deepEqual(host.calls, [
    ["session.get", { id: sessionId, messageLimit: 1 }],
    ["skills.active", { projectPath: null }],
  ]);
});

test("a local Skill failure still lists the project's active Skills", async () => {
  const sessionId = "P";
  const projectPath = "/repo/local";
  const sessionProjects = new Map([[sessionId, projectPath]]);
  const skillScopes = createSessionSkillScopes();
  const local = { ...LOCAL_PROJECT_SKILL, path: `${projectPath}/.agents/skills/local-secret.md` };
  const host = catalogHost({
    session: { id: sessionId, projectPath },
    skillsList: [],
    skillsActive: [local, GLOBAL_LINT],
  });
  const resolver = createUserSkillResolver({ host }, sessionProjects, { app() {} }, skillScopes);
  const listed = await userSkillsForSkillFailure({
    sessionId,
    projectPath,
    skillScopes,
    host,
    activeUserSkills: resolver.activeUserSkills,
  });
  assert.deepEqual(listed.map((skill) => skill.id), ["local-secret", "lint"]);
  assert.deepEqual(host.calls, [
    ["session.get", { id: sessionId, messageLimit: 1 }],
    ["skills.active", { projectPath }],
  ]);
});
