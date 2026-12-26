import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { setActiveRemoteHostsBoot } = await import("../electron/main/bootstrap/remote-hosts.ts");
const { createUserSkillResolver } = await import("../electron/main/runtime/user-skill-resolver.ts");
const { createSessionSkillScopes } = await import("../electron/main/runtime/session-skill-scopes.ts");
const { listRemoteProjectSkills } = await import("../electron/main/remote/remote-workspace-skills.ts");

function fixture(t) {
  const projects = new Map([["A", "remote-project:a"], ["B", "remote-project:b"]]);
  const bindings = new Map([...projects].map(([hostKey, path]) => [path, { hostKey, path: "/repo" }]));
  const metadata = { id: "review", name: "review", path: ".agents/skills/review.md", sizeBytes: 8 };
  const warnings = [];
  const host = {
    enabled: true,
    isAvailable: () => true,
    async call(method, { projectPath, skills }) {
      if (method === "skills.remoteBinding") return { remote: bindings.get(projectPath) };
      assert.equal(method, "skills.remoteCatalog");
      const project = skills.map(item => ({ ...item, level: "project", projectPath, enabled: this.enabled }));
      return { project, active: project.filter(item => item.enabled) };
    },
  };
  const boot = {
    async workspaceFiles(key, input) {
      return input.operation === "skills.list" ? { skills: [metadata] } : { skill: metadata, body: key };
    },
  };
  setActiveRemoteHostsBoot(boot);
  t.after(() => setActiveRemoteHostsBoot(null));
  const resolver = createUserSkillResolver({ host }, projects, { app: (...args) => warnings.push(args) }, createSessionSkillScopes());
  async function launch(id) {
    const path = projects.get(id);
    const prepared = resolver.prepareLaunch(id, bindings.get(path));
    prepared(path, await resolver.activeUserSkills(path, bindings.get(path)))(`turn-${id}`);
  }
  const read = id => resolver.loadUserSkillBody(metadata.id, projects.get(id), id);
  return { launch, read, host, boot, bindings, projects, warnings, resolver, metadata };
}

test("same remote path and id on two hosts stay isolated; disable and rebind revoke access", async t => {
  const { launch, read, host, bindings } = fixture(t);
  await Promise.all([launch("A"), launch("B")]);
  assert.equal((await read("A")).body, "A");
  assert.equal((await read("B")).body, "B");
  assert.equal((await listRemoteProjectSkills(host, "remote-project:a"))[0].path, "/repo/.agents/skills/review.md");
  host.enabled = false;
  await assert.rejects(read("A"), /DISABLED/);
  host.enabled = true;
  bindings.set("remote-project:a", bindings.get("remote-project:b"));
  await assert.rejects(read("A"), /BINDING_CHANGED/);
});

test("only the admitted launch selects the project and its catalog", async t => {
  const { resolver, projects, bindings, read } = fixture(t);
  const refused = resolver.prepareLaunch("A", bindings.get("remote-project:a"));
  const admitted = resolver.prepareLaunch("A", bindings.get("remote-project:b"));
  refused("remote-project:a", await resolver.activeUserSkills("remote-project:a"));
  admitted("remote-project:b", await resolver.activeUserSkills("remote-project:b"))("turn-b");
  assert.equal(projects.get("A"), "remote-project:b");
  assert.equal((await read("A")).body, "B");
});

test("a delayed body cannot cross a session relaunch or a changed document path", async t => {
  const { launch, read, boot, metadata } = fixture(t);
  await launch("A");
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const original = boot.workspaceFiles;
  boot.workspaceFiles = () => { started.resolve(); return pending.promise; };
  const stale = read("A");
  await started.promise;
  boot.workspaceFiles = original;
  await launch("A");
  pending.resolve({ skill: metadata, body: "stale" });
  await assert.rejects(stale, /BINDING_CHANGED/);
  boot.workspaceFiles = async () => ({ skill: { ...metadata, path: ".agents/skills/moved.md" }, body: "moved" });
  await assert.rejects(read("A"), /NO_LONGER_AVAILABLE/);
});

test("settings distinguish unsupported hosts, invalid responses and empty projects", async t => {
  const { host, boot, metadata } = fixture(t);
  const list = () => listRemoteProjectSkills(host, "remote-project:a");
  boot.workspaceFiles = async () => { throw Object.assign(new Error("old"), { code: "INVALID_ARGUMENT" }); };
  await assert.rejects(list(), /REMOTE_SKILLS_UNSUPPORTED/);
  boot.workspaceFiles = async () => ({ skills: [{ ...metadata, path: "../outside.md" }] });
  await assert.rejects(list(), /INVALID_RESPONSE/);
  boot.workspaceFiles = async () => ({ skills: [] });
  assert.deepEqual(await list(), []);
});

test("a dead host transport degrades quietly, other errors remain diagnosable", async t => {
  const { host, resolver, warnings } = fixture(t);
  host.isAvailable = () => false;
  assert.deepEqual(await resolver.activeUserSkills(), []);
  host.isAvailable = () => true;
  host.call = async () => { throw Object.assign(new Error("closed"), { errorCode: "HOST_UNAVAILABLE" }); };
  assert.deepEqual(await resolver.activeUserSkills(), []);
  assert.deepEqual(warnings, []);
  host.call = async () => { throw new Error("registry failed"); };
  assert.deepEqual(await resolver.activeUserSkills(), []);
  assert.equal(warnings.length, 1);
});

test("an unsupported Host keeps the project's globals; other failures expose nothing", async t => {
  const { host, boot, resolver, bindings } = fixture(t);
  const global = { id: "lint", name: "lint", level: "global", enabled: true, path: "/home/u/.agents/skills/lint.md" };
  const disabledHere = { ...global, id: "draft", name: "draft", enabled: false };
  const catalogs = [];
  const call = host.call;
  host.call = async function (method, params) {
    if (method !== "skills.remoteCatalog") return call.call(this, method, params);
    catalogs.push(params);
    // Desktop host-core applies this project's overrides to the globals.
    return { project: [], active: [global, disabledHere].filter(item => item.enabled) };
  };
  const active = () => resolver.activeUserSkills("remote-project:a", bindings.get("remote-project:a"));
  boot.workspaceFiles = async () => { throw Object.assign(new Error("old"), { code: "METHOD_NOT_FOUND" }); };
  assert.deepEqual(await active(), [global]);
  assert.deepEqual(catalogs.at(-1), { projectPath: "remote-project:a", skills: [] });
  // The fallback never bypasses the session's binding.
  assert.deepEqual(await resolver.activeUserSkills("remote-project:a", { hostKey: "B", path: "/repo" }), []);
  boot.workspaceFiles = async () => { throw new Error("disconnected"); };
  assert.deepEqual(await active(), []);
  boot.workspaceFiles = async () => { throw Object.assign(new Error("denied"), { code: "REMOTE_PATH_FORBIDDEN" }); };
  assert.deepEqual(await active(), []);
});

test("a legacy remote session keeps its globals without scanning its remote path locally", async t => {
  const { host, boot, resolver } = fixture(t);
  const legacyPath = "/srv/legacy-repo";
  const remote = { hostKey: "A", path: legacyPath };
  const lint = { id: "lint", name: "lint", level: "global", enabled: true, path: "/home/u/.agents/skills/lint.md" };
  const audit = { ...lint, id: "audit", name: "Audit", path: "/home/u/.agents/skills/audit.md" };
  const disabledHere = { ...lint, id: "draft", name: "draft", enabled: false };
  const calls = [];
  host.call = async (method, params) => {
    calls.push([method, params]);
    if (method === "skills.list") return { skills: [lint, disabledHere, audit] };
    if (method === "skills.read") return { skill: lint, body: "GLOBAL BODY" };
    assert.fail(`unexpected Host RPC ${method}`);
  };
  boot.workspaceFiles = async () => assert.fail("a legacy session has no remote project catalog");
  assert.deepEqual(await resolver.activeUserSkills(legacyPath, remote), [audit, lint]);
  // Globals keep the activation the session's own identity selects; no
  // project-level read can resolve the remote path on this machine.
  assert.deepEqual(calls, [["skills.list", { level: "global", projectPath: legacyPath }]]);
  const prepared = resolver.prepareLaunch("L", remote);
  prepared(legacyPath, await resolver.activeUserSkills(legacyPath, remote))("turn-l");
  assert.equal((await resolver.loadUserSkillBody("lint", legacyPath, "L")).body, "GLOBAL BODY");
  assert.deepEqual(calls.at(-1), ["skills.read", { id: "lint", projectPath: legacyPath, level: "global" }]);
  await assert.rejects(resolver.loadUserSkillBody("draft", legacyPath, "L"), /NO_LONGER_AVAILABLE/);
});
