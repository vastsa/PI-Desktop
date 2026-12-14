import { builtinModeRuns } from "./helpers/builtin-mode-runs.mjs";
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { setActiveRemoteHostsBoot } = await import("../electron/main/bootstrap/remote-hosts.ts");
const { createSessionSkillScopes } = await import("../electron/main/runtime/session-skill-scopes.ts");
const { createUserSkillResolver } = await import("../electron/main/runtime/user-skill-resolver.ts");
const { createComposerCommandService } = await import("../electron/main/ipc/composer-ipc.ts");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { IPC } = await import("@pi-desktop/shared");

// A running turn reads its Skills from the sources it published at admission.
// These scenarios drive the production prompt/steer handlers, the composer
// catalog and the resolver against one isolated Host and paired workspace.
function fixture(t) {
  const projectPath = "remote-project:fixture";
  const remoteWorkspace = { hostKey: "paired", path: "/srv/repo" };
  const global = { id: "review", name: "review", description: "global", level: "global", enabled: true, path: "/home/u/.agents/skills/review.md" };
  const remoteReview = { id: "review", name: "review", path: ".agents/skills/review.md", sizeBytes: 8 };
  const state = { listed: [], listFails: false, activeTurn: null, nextTurn: 1 };
  const sessionProjects = new Map();
  const skillScopes = createSessionSkillScopes();
  const handlers = new Map();
  const steered = [];
  const appended = [];
  const finished = [];
  const host = {
    isAvailable: () => true,
    async call(method, params) {
      if (method === "skills.remoteBinding") return { remote: remoteWorkspace };
      if (method === "skills.remoteCatalog") {
        const project = params.skills.map(item => ({ ...item, level: "project", enabled: true, projectPath }));
        const shadowed = new Set(project.map(item => item.id));
        return { project, active: [...project, ...[global].filter(item => !shadowed.has(item.id))] };
      }
      if (method === "skills.read") return { skill: global, body: "GLOBAL BODY" };
      if (method === "settings.get") return {};
      if (method === "session.get") return { session: { id: "S", projectPath, remoteWorkspace, mode: "agent", messages: [] } };
      if (method === "session.beginTurn") {
        if (state.activeTurn) throw Object.assign(new Error("busy"), { errorCode: "AGENT_BUSY" });
        state.activeTurn = `turn-${state.nextTurn++}`;
        return { turnId: state.activeTurn };
      }
      if (method === "session.appendMessage") { appended.push(params.message); return {}; }
      assert.fail(`unexpected Host RPC ${method}`);
    },
  };
  setActiveRemoteHostsBoot({
    async workspaceFiles(key, input) {
      assert.equal(key, remoteWorkspace.hostKey);
      if (input.operation === "skills.list") {
        if (state.listFails) throw new Error("disconnected");
        return { skills: state.listed };
      }
      assert.equal(input.operation, "skills.read");
      const skill = state.listed.find(item => item.id === input.id) ?? null;
      return { skill, body: skill ? "REMOTE BODY" : null };
    },
  });
  t.after(() => setActiveRemoteHostsBoot(null));
  const resolver = createUserSkillResolver({ host }, sessionProjects, { app() {} }, skillScopes);
  const composer = createComposerCommandService({
    plugins: { listLoaded: () => [], getSkills: () => [], getCommands: () => [] },
    agentExtensions: { allCommands: () => [] },
    activeUserSkills: resolver.activeUserSkills,
    pluginActiveInProject: () => true,
    loadComposerTemplatesCached: async () => [],
  });
  // Mirrors how session-launch drives the resolver for one launch.
  async function resolveAgentRuntimeLaunch(sessionId, session) {
    const prepared = resolver.prepareLaunch(sessionId, session.remoteWorkspace);
    const records = await resolver.activeUserSkills(session.projectPath, session.remoteWorkspace);
    await state.afterLaunch?.();
    return {
      publishSkillSources: prepared(session.projectPath, records),
      projectPath: session.projectPath, providerId: "provider", modelId: "model",
      sidecarParams: { sessionId, mode: "agent", remoteWorkspace: session.remoteWorkspace, provider: { modelConfig: { input: ["text"] } } },
    };
  }
  registerAgentIpc({
    modeRuns: builtinModeRuns,
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => ({
      setProjectInstructionRoot() {},
      async call(method, params) {
        if (method === "agent.steeringContext") return { projectPath, remoteWorkspace, supportsVision: false };
        if (method === "agent.steer") steered.push(params);
        return { accepted: true, turnId: state.activeTurn };
      },
    }),
    getAgentHostBridge: () => null,
    isTurnDispatchable: (_, turnId) => turnId === state.activeTurn,
    logger: { app() {} }, vendorOAuth: {}, agentExtensions: {}, cancelSessionTools() {},
    persistenceOutbox: {}, dataDir: "/unused-for-no-attachments",
    activeTurns: new Map(), activeTurnUsages: new Map(), approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    recordTurnStart(sessionId) { state.projectAtTurnStart = sessionProjects.get(sessionId); },
    resolveAgentRuntimeLaunch,
    acquireSessionOperation: async () => () => {},
    finishTurn: async (...args) => { finished.push(args); },
    emitAgentEvent() {}, setNotificationViewingSessionId() {},
    optionalWorkspaceRoot: async () => null,
    composerCommandService: composer,
    turnSkillSources: {
      published: (sessionId, turnId) => skillScopes.published(sessionId, turnId),
      current: resolver.activeUserSkills,
    },
    loadComposerTemplatesCached: async () => [],
  });
  return {
    state, steered, appended, finished, remoteReview, projectPath, remoteWorkspace, resolver, sessionProjects, skillScopes,
    prompt: content => handlers.get(IPC.invoke.agentPrompt)({ sessionId: "S", content }),
    steer: content => handlers.get(IPC.invoke.agentSteer)({ sessionId: "S", content, expectedTurnId: state.activeTurn }),
    skillBody: id => resolver.loadUserSkillBody(id, sessionProjects.get("S") ?? null, "S"),
  };
}

test("a prompt refused at admission leaves the running turn's Skill sources intact", async t => {
  const f = fixture(t);
  f.state.listed = [f.remoteReview];
  await f.prompt("start");
  assert.equal((await f.skillBody("review")).body, "REMOTE BODY");
  f.state.listFails = true;
  await assert.rejects(f.prompt("second"), { errorCode: "AGENT_BUSY" });
  f.state.listFails = false;
  assert.equal((await f.skillBody("review")).body, "REMOTE BODY");
});

test("observers hear of a remote session's first turn after it registers its project", async t => {
  const f = fixture(t);
  // Session-scoped plugin events drop a session with no registered project.
  assert.equal(f.sessionProjects.has("S"), false);
  await f.prompt("start");
  assert.equal(f.state.projectAtTurnStart, f.projectPath);
});

test("steering refuses a Skill whose source changed after the turn published its sources", async t => {
  const f = fixture(t);
  await f.prompt("start");
  assert.equal((await f.skillBody("review")).body, "GLOBAL BODY");
  f.state.listed = [f.remoteReview];
  await assert.rejects(f.steer("/skill:review inspect"), { errorCode: "SKILL_SOURCE_CHANGED" });
  assert.equal(f.steered.length, 0);
  // The turn keeps the source it advertised.
  assert.equal((await f.skillBody("review")).body, "GLOBAL BODY");
});

test("steering accepts an unchanged Skill and refuses one added after the turn started", async t => {
  const f = fixture(t);
  f.state.listed = [f.remoteReview];
  await f.prompt("start");
  await f.steer("/skill:review inspect");
  assert.equal(f.steered.at(-1).message.skillMentions[0].id, "review");
  f.state.listed = [f.remoteReview, { ...f.remoteReview, id: "fresh", name: "fresh", path: ".agents/skills/fresh.md" }];
  await assert.rejects(f.steer("/skill:fresh now"), { errorCode: "SKILL_SOURCE_CHANGED" });
  assert.equal(f.steered.length, 1);
});

test("steering refuses a Skill the turn published that was removed or disabled since", async t => {
  const f = fixture(t);
  const fresh = { ...f.remoteReview, id: "fresh", name: "fresh", path: ".agents/skills/fresh.md" };
  f.state.listed = [f.remoteReview, fresh];
  await f.prompt("start");
  f.state.listed = [f.remoteReview];
  await assert.rejects(f.steer("/skill:fresh now"), { errorCode: "SKILL_SOURCE_CHANGED" });
  await assert.rejects(f.steer("check /skill:fresh"), { errorCode: "SKILL_SOURCE_CHANGED" });
  assert.equal(f.steered.length, 0);
  // An unchanged Skill of the same turn still steers.
  await f.steer("/skill:review inspect");
  assert.equal(f.steered.at(-1).message.skillMentions[0].id, "review");
});

test("a prompt resolves Skill mentions against the sources its own turn published", async t => {
  const f = fixture(t);
  // The project gains a Skill after the launch read its catalog.
  f.state.afterLaunch = () => {
    f.state.listed = [{ ...f.remoteReview, id: "fresh", name: "fresh", path: ".agents/skills/fresh.md" }];
  };
  await f.prompt("/skill:review then /skill:fresh");
  const message = f.appended.at(-1);
  assert.deepEqual(message.skillMentions.map(item => item.id), ["review"]);
  assert.equal((await f.skillBody("review")).body, "GLOBAL BODY");
  await assert.rejects(f.skillBody("fresh"), /NO_LONGER_AVAILABLE/);
});

test("a launch never admitted, or revoked before admission, publishes nothing", async t => {
  const f = fixture(t);
  f.state.listed = [f.remoteReview];
  await f.prompt("start");
  const turn = f.state.activeTurn;
  // A plugin completion or voice classifier resolves a launch for the same session.
  const unused = f.resolver.prepareLaunch("S", undefined);
  unused("/elsewhere", []);
  assert.equal((await f.skillBody("review")).body, "REMOTE BODY");
  // A move between launch and admission refuses the stale binding.
  const pending = f.resolver.prepareLaunch("S", f.remoteWorkspace)(f.projectPath, []);
  f.skillScopes.revoke("S");
  assert.throws(() => pending("turn-next"), /BINDING_CHANGED/);
  assert.deepEqual(f.skillScopes.published("S", turn), []);
});

test("every turn admission publishes Skill sources only after the Host admits it", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = path => readFile(new URL(`../electron/main/${path}`, import.meta.url), "utf8");
  for (const [path, start] of [["ipc/agent-ipc.ts", '"agent.prompt"'], ["runtime/plans.ts", '"agent.executeApprovedPlan"']]) {
    const text = await source(path);
    const admit = text.indexOf('"session.beginTurn"');
    const publish = text.indexOf("publishSkillSources?.(", admit);
    assert.ok(admit > 0 && publish > admit, `${path} publishes after session.beginTurn`);
    assert.ok(text.indexOf(start, publish) > publish, `${path} publishes before the sidecar starts the turn`);
    const observed = text.indexOf("recordTurnStart(", admit);
    assert.ok(observed > publish, `${path} publishes before observers hear of the turn`);
  }
  // Launches that never start a turn must not replace a running turn's sources.
  for (const path of ["plugin-agent-complete.ts", "live-voice/work-bridge.ts"]) {
    assert.doesNotMatch(await source(path), /publishSkillSources/);
  }
  // The voice classifier borrows a work session's id: it must not re-register it.
  assert.match(await source("live-voice/work-bridge.ts"), /thinkingLevel: "off",\s*\/\/[^\n]*\n\s*registerSession: false,/);
});
