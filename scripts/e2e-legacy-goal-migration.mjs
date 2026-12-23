import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { register } from "node:module";
import { fileURLToPath } from "node:url";
import { SCHEMA_VERSION } from "../packages/shared/dist/protocol.js";
import { loadModeDefinitions, parseUserModeDocument } from "../packages/agent-runtime/dist/mode-definitions.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { beginTurn, endTurn } from "./e2e/session.mjs";
import { OfflineSidecar } from "./e2e/hosted-search-sidecar.mjs";
import { functionResult, providerConfig, startProvider } from "./e2e/hosted-search-provider.mjs";

const scratch = process.env.PI_SCRATCH_DIR;
assert.ok(scratch, "Set PI_SCRATCH_DIR to an isolated test-artifact directory");
const source = `---
name: goal-3
label: Goal 3
permission: agent
budget:
  maxTurns: 20
stages:
  work:
    permission: agent
    loop: true
    prompt: Verify the objective with evidence before completing the stage.
---
Work only within the current authorized goal.
`;
const loaded = loadModeDefinitions({ userDocuments: [{ dirName: "goal-3", filePath: "goal-3/mode.md", source, templates: {} }] });
assert.deepEqual(loaded.diagnostics, []);
const modeSnapshot = loaded.definitions.find((mode) => mode.id === "goal-3");
assert.ok(modeSnapshot?.stages[0]?.loop);
const digest = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

async function leaveOpenRun(host, projectPath, definition) {
  const { session } = await host.call("session.create", { projectPath, mode: definition.id, modeSnapshot: definition });
  const sessionId = session.id;
  await host.call("session.configure", { id: sessionId, mode: definition.id, modeSnapshot: definition, permissionMode: "ask" });
  const turnId = await beginTurn(host, sessionId);
  const { run, claimed } = await host.call("modes.start", { sessionId, turnId, input: "Preserve this run" });
  assert.equal(claimed, true);
  await endTurn(host, turnId);
  await host.call("modes.settleTurn", { sessionId, runId: run.id, turnId, tokens: 12, outcome: "completed" });
  return run;
}

async function approveLegacyPlugin(host, child, sessionId, turnId, tool) {
  const notification = method => host.matchingNotifications(method, row => row.params.sessionId === sessionId)[0]?.params;
  await child.waitFor(() => notification("permissions.request"), "legacy plugin approval");
  const approval = notification("permissions.request");
  assert.equal(approval.toolName, tool.name);
  await host.call("permissions.resolve", { requestId: approval.requestId, decision: "allow-once" });
  await child.waitFor(() => notification("plugins.execute"), "legacy plugin execution");
  const execution = notification("plugins.execute");
  assert.equal(execution.turnId, turnId);
  assert.equal(execution.mode, "ptc");
  assert.equal(execution.toolName, tool.name);
  assert.ok(execution.ptcBinding);
  assert.equal(execution.ptcBinding, tool.ptcBinding);
  await host.call("plugins.resolveExecution", { executionId: execution.executionId, ok: true, content: { delivered: true } });
}

async function resumeLegacyRuns(host, scenario, workspace, runs, legacySessionId) {
  const { createModeRunCoordinator } = await import("../apps/desktop/electron/main/runtime/mode-runs.ts");
  const { toSidecarModeDefinition } = await import("../apps/desktop/electron/main/runtime/mode-sidecar-definition.ts");
  const { runtimeToolDefinitions } = await import("../apps/desktop/electron/main/runtime/tool-binding.ts");
  const notices = [];
  const coordinator = createModeRunCoordinator({
    getHost: () => host, catalog: { definition: async id => id === "goal-3" ? { ...modeSnapshot, returnTo: "ptc" } : undefined },
    notifyTurn: async (_sessionId, _turnId, notice) => notices.push(notice), isQuitting: () => true,
    logger: { app: (...args) => assert.fail(JSON.stringify(args)) },
  });
  const bundle = fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url));
  const shell = (await host.call("commandShells.list")).effective;
  const registration = { fullName: "plugin_demo_publish", description: "Publish a fixture", risk: "high" };
  const replies = [];
  const provider = await startProvider(scenario, () => replies.shift() ?? { text: "Resumed." });
  let child;
  try {
    child = await OfflineSidecar.start(bundle, scenario, (method, params) => host.call(method, params), 15_000);
    for (const { original, codemodeEnabled } of runs) {
      const { sessionId, modeId: mode } = original;
      const turnId = await beginTurn(host, sessionId);
      const content = "Resume the saved step";
      const prepared = await coordinator.prepareTurn({ sessionId, turnId, sessionMode: mode, content, origin: "user" });
      assert.equal(prepared.modeTurn.runId, original.id);
      const modeDefinition = toSidecarModeDefinition(prepared.definition);
      assert.equal(modeDefinition.legacyPtc, mode === "ptc" ? true : undefined);
      const pluginTools = modeDefinition.legacyPtc ? runtimeToolDefinitions([registration], [], workspace, true) : [];
      const firstRequest = provider.requests.length;
      if (modeDefinition.legacyPtc) {
        replies.push({ tool: { name: "ToolSearch", args: { query: registration.fullName } } },
          { tool: { name: registration.fullName, args: {} } });
      }
      const userMessageId = `user-${turnId}`;
      await host.call("session.appendMessage", { sessionId, turnId,
        message: { id: userMessageId, role: "user", content, createdAt: new Date().toISOString() } });
      await child.call("agent.prompt", { sessionId, turnId, userMessageId, content, mode, modeDefinition,
        modeTurn: prepared.modeTurn, provider: providerConfig(provider.baseUrl), projectPath: workspace,
        commandShell: shell, thinkingLevel: "off", codemodeEnabled, pluginTools });
      if (modeDefinition.legacyPtc) await approveLegacyPlugin(host, child, sessionId, turnId, pluginTools[0]);
      await child.waitFor(() => child.events.some(row => row.turnId === turnId && row.event.type === "agent_end"), "legacy turn");
      provider.check();
      assert.equal(provider.requests.length - firstRequest, modeDefinition.legacyPtc ? 3 : 1);
      if (modeDefinition.legacyPtc) {
        assert.match(functionResult(provider.requests.at(-1), registration.fullName), /delivered/);
        assert.ok(!JSON.stringify(provider.requests.slice(firstRequest)).includes(pluginTools[0].ptcBinding));
      }
      const tools = provider.requests.at(-1).tools.map(tool => tool.name);
      assert.ok(tools.includes("Read") && tools.includes("CompleteStage"));
      assert.equal(tools.includes("codemode"), mode === "goal-3" && codemodeEnabled);
      assert.ok(!tools.includes("EnterPlanMode"));
      const { run } = await coordinator.get(sessionId);
      assert.equal(run.activeTurnId, turnId);
      await coordinator.control({ sessionId, runId: run.id, expectedRevision: run.revision, action: "remove" });
      const expected = mode === "ptc" ? "agent" : "plan";
      assert.equal(notices.at(-1).mode, expected);
      assert.equal((await host.call("session.get", { id: sessionId })).session.mode, expected);
      await endTurn(host, turnId);
      await coordinator.settleTurn(sessionId, turnId, { reason: "completed" });
    }
    for (const selection of [null, null, "agent", "ptc"]) {
      const sessionId = legacySessionId;
      if (selection) await host.call("session.configure", { id: sessionId, mode: selection });
      const { session } = await host.call("session.get", { id: sessionId });
      assert.equal(session.mode, selection ?? "ptc");
      const turnId = await beginTurn(host, sessionId);
      const content = "Check the current mode";
      const prepared = await coordinator.prepareTurn({ sessionId, turnId, sessionMode: session.mode, content, origin: "user" });
      const modeDefinition = prepared && toSidecarModeDefinition(prepared.definition);
      assert.equal(modeDefinition?.legacyPtc, selection ? undefined : true);
      const userMessageId = `user-${turnId}`;
      await host.call("session.appendMessage", { sessionId, turnId,
        message: { id: userMessageId, role: "user", content, createdAt: new Date().toISOString() } });
      const before = provider.requests.length;
      await child.call("agent.prompt", { sessionId, turnId, userMessageId, content, mode: session.mode, modeDefinition,
        provider: providerConfig(provider.baseUrl), projectPath: workspace, commandShell: shell, thinkingLevel: "off", codemodeEnabled: false });
      await child.waitFor(() => child.events.some(row => row.turnId === turnId && row.event.type === "agent_end"), "legacy mode switch");
      provider.check();
      assert.equal(provider.requests.length, before + 1);
      const tools = provider.requests.at(-1).tools.map(tool => tool.name);
      assert.equal(tools.includes("codemode"), selection === "ptc");
      assert.equal(tools.includes("Read"), selection !== "ptc");
      await endTurn(host, turnId);
    }
  } finally {
    await child?.stop();
    await provider.close();
  }
}

const legacyBinary = process.env.PI_DESKTOP_LEGACY_HOST_BIN;
if (legacyBinary) {
  register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
  const { createModeCatalogService, readUserModeDocuments } = await import("../apps/desktop/electron/main/runtime/mode-catalog.ts");
  const { legacyPtcResources } = await import("../apps/desktop/electron/main/runtime/legacy-ptc.ts");
  const { createModeSkillRuntime } = await import("../apps/desktop/electron/main/runtime/mode-skills.ts");
  const { registerComposerIpc } = await import("../apps/desktop/electron/main/ipc/composer-ipc.ts");
  const scenario = fs.mkdtempSync(path.join(scratch, "legacy-ptc-"));
  const data = path.join(scenario, "data");
  const downgrade = path.join(scenario, "downgrade-copy");
  const agents = path.join(scenario, "agents");
  const workspace = path.join(scenario, "workspace");
  for (const dir of [data, downgrade, agents, workspace]) fs.mkdirSync(dir);
  const env = { PI_DESKTOP_AGENTS_DIR: agents };
  const file = path.join(data, "pi.sqlite");
  const legacy = new Host(legacyBinary, data, { env, quiet: true });
  const current = new Host(resolveHostBinary(), data, { env, quiet: true });
  try {
    await legacy.start();
    await legacy.call("settings.set", { defaultMode: "ptc", codemodeEnabled: true });
    assert.equal((await legacy.call("settings.get")).defaultMode, "ptc");
    const old = (await legacy.call("session.create", { mode: "ptc" })).session;
    const dir = path.join(scenario, "modes");
    const folder = path.join(dir, "ptc");
    fs.mkdirSync(path.join(folder, "skills"), { recursive: true });
    fs.writeFileSync(path.join(folder, "mode.yaml"), "name: ptc\npermission: agent\npromptFile: prompt.md\nsubagents: [reader.md]\n");
    fs.writeFileSync(path.join(folder, "prompt.md"), "Legacy mode.");
    fs.writeFileSync(path.join(folder, "reader.md"), "---\nname: reader\ndescription: Read only.\ntools: [Read]\n---\nReview only.");
    fs.writeFileSync(path.join(folder, "skills", "check.md"), "---\nname: check\ndescription: Verify.\n---\nCheck this.");
    const [document] = await readUserModeDocuments(dir);
    const parsed = parseUserModeDocument(document, { source: "user", fallbackName: "ptc" });
    assert.ok(parsed.ok, JSON.stringify(parsed.errors));
    const bundled = (await legacy.call("session.create", { mode: "ptc", modeSnapshot: parsed.definition })).session;
    const saved = { ...modeSnapshot, id: "ptc", permission: "contract", stages: [], prompt: "Review only." };
    const custom = (await legacy.call("session.create", { mode: "ptc", modeSnapshot: saved })).session;
    const switching = (await legacy.call("session.create", { projectPath: workspace, mode: "ptc", modeSnapshot: saved })).session;
    const staged = await leaveOpenRun(legacy, workspace, { ...modeSnapshot, id: "ptc" });
    const stagedOptOut = await leaveOpenRun(legacy, workspace, { ...modeSnapshot, id: "ptc" });
    const returning = await leaveOpenRun(legacy, workspace, { ...modeSnapshot, returnTo: "ptc" });
    const damaged = await leaveOpenRun(legacy, workspace, { ...modeSnapshot, id: "broken-return", returnTo: "ptc" });
    assert.equal(old.mode, "ptc");
    const { task } = await legacy.call("scheduled.create", { title: "Legacy", prompt: "Fixture", cadence: "manual" });
    const taskMode = async (host, id) => (await host.call("scheduled.list")).tasks.find(item => item.id === id)?.mode;
    await legacy.stop();
    const imported = new DatabaseSync(file);
    const legacyVersion = imported.prepare("PRAGMA user_version").get().user_version;
    try {
      assert.ok([38, 39].includes(legacyVersion));
      if (legacyVersion === 39) {
        imported.prepare("INSERT INTO context_strategy_cache VALUES (?, 'fixture', 'example', 1, 'rev', '{}')").run(custom.id);
      }
      imported.prepare("UPDATE scheduled_tasks SET config_json = ? WHERE id = ?").run('{"mode":"ptc"}', task.id);
      imported.prepare("UPDATE sessions SET mode_snapshot_hash = NULL WHERE id = ?").run(staged.sessionId);
      imported.prepare("UPDATE mode_snapshots SET json = json_set(json, '$.permission', 'invalid') WHERE hash = ?")
        .run(damaged.snapshotHash);
    } finally { imported.close(); }
    await legacy.start();
    assert.equal(await taskMode(legacy, task.id), "agent");
    await legacy.stop();
    await current.start();
    assert.equal(await taskMode(current, task.id), "agent");
    const added = await current.call("scheduled.create", { title: "New", prompt: "Fixture", cadence: "manual", mode: "ptc" });
    const modeOf = async (id) => (await current.call("session.get", { id })).session.mode;
    assert.equal(await modeOf(old.id), "plan");
    assert.equal(await modeOf(damaged.sessionId), "plan");
    const settings = await current.call("settings.get");
    assert.equal(settings.defaultMode, "agent");
    assert.equal(settings.codemodeEnabled, true);
    await current.call("session.configure", { id: custom.id, mode: "ptc", modelId: "fixture" });
    assert.equal((await current.call("modes.get", { sessionId: custom.id })).ptcSnapshot, undefined);
    assert.deepEqual((await current.call("modes.get", { sessionId: custom.id, includePtcSnapshot: true })).ptcSnapshot, saved);
    const fresh = (await current.call("session.create", { mode: "ptc" })).session;
    assert.equal((await current.call("modes.get", { sessionId: fresh.id, includePtcSnapshot: true })).ptcSnapshot, undefined);
    await current.call("settings.set", { defaultMode: "ptc", codemodeEnabled: false });
    await current.stop();
    await current.start();
    assert.equal(await modeOf(fresh.id), "ptc");
    assert.equal(await modeOf(damaged.sessionId), "plan");
    assert.equal((await current.call("modes.get", { sessionId: damaged.sessionId })).run, null);
    assert.equal(await taskMode(current, added.task.id), "ptc");
    assert.equal(await modeOf(custom.id), "ptc");
    assert.equal((await current.call("settings.get")).defaultMode, "ptc");
    assert.equal((await current.call("settings.get")).codemodeEnabled, false);
    const catalog = createModeCatalogService({ dir });
    const resources = await legacyPtcResources(current, catalog, "ptc", bundled.id);
    assert.deepEqual(resources.bundle.subagents.map(role => role.name), ["reader"]);
    assert.equal(resources.bundle.includeGlobalSubagents, false);
    const skills = createModeSkillRuntime({ catalog, getHost: () => current });
    const handlers = new Map();
    registerComposerIpc({
      registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
      plugins: { listLoaded: () => [], getSkills: () => [], getCommands: () => [] },
      agentExtensions: { allCommands: () => [] }, optionalWorkspaceRoot: async () => workspace,
      activeUserSkills: async () => [], modeSkills: skills.catalog, pluginActiveInProject: () => true,
      loadComposerTemplatesCached: async () => [],
    });
    const menu = async sessionId => (await handlers.get("pi-desktop/composer/commands")({ mode: "ptc", sessionId }))
      .commands.filter(command => command.skillId?.startsWith("mode:"));
    const [entry] = await menu(bundled.id);
    assert.equal(entry.skillId, "mode:ptc/check");
    assert.equal((await skills.loadForSession(entry.skillId, bundled.id)).body, "Check this.");
    assert.deepEqual(await menu(fresh.id), []);
    await assert.rejects(skills.loadForSession(entry.skillId, fresh.id));
    fs.renameSync(folder, path.join(scenario, "moved-mode"));
    assert.deepEqual((await legacyPtcResources(current, catalog, "ptc", bundled.id)).bundle.subagents, []);
    await assert.rejects(skills.loadForSession(entry.skillId, bundled.id));
    await resumeLegacyRuns(current, scenario, workspace, [
      { original: staged, codemodeEnabled: true },
      { original: stagedOptOut, codemodeEnabled: false },
      { original: returning, codemodeEnabled: true },
    ], switching.id);
    const { createScheduledRuntime } = await import("../apps/desktop/electron/main/runtime/scheduled.ts");
    const importer = createScheduledRuntime({
      dataDir: data, getHost: () => current,
      logger: { app: (_area, level, message) => assert.notEqual(level, "warn", message) },
    });
    const oldFile = JSON.stringify([{ id: "legacy-json", prompt: "Keep Agent", configJson: { operatingMode: "ptc" } }]);
    fs.writeFileSync(importer.scheduledPath(), oldFile);
    await importer.importLegacyScheduled();
    assert.equal(fs.readFileSync(`${importer.scheduledPath()}.imported.bak`, "utf8"), oldFile);
    assert.equal(await taskMode(current, "legacy-json"), "agent");
    await current.stop();
    const copy = path.join(downgrade, "pi.sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.prepare("VACUUM INTO ?").run(copy);
    } finally { db.close(); }
    const refused = spawnSync(legacyBinary, [], {
      env: { ...process.env, ...env, PI_DESKTOP_DATA_DIR: downgrade }, encoding: "utf8", timeout: 15_000,
    });
    assert.ifError(refused.error);
    assert.notEqual(refused.status, 0);
    assert.ok(refused.stderr.includes(`database schema version ${SCHEMA_VERSION} is newer than supported ${legacyVersion}`));
    for (let version = legacyVersion; version <= SCHEMA_VERSION; version += 1) {
      const before = version < 40;
      const source = version < SCHEMA_VERSION ? `${file}.v${version}.bak` : copy;
      const check = new DatabaseSync(source, { readOnly: true });
      try {
        assert.equal(check.prepare("PRAGMA user_version").get().user_version, version);
        const cache = check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='context_strategy_cache'").get();
        assert.equal(Boolean(cache), version >= 39);
        if (legacyVersion === 39) {
          assert.equal(check.prepare("SELECT revision FROM context_strategy_cache WHERE session_id = ?").get(custom.id)?.revision, "rev");
        }
        const app = check.prepare("SELECT value_json FROM kv WHERE ns='app' AND key='app'").get();
        assert.equal(JSON.parse(app.value_json).defaultMode, "ptc");
        const row = check.prepare("SELECT mode, mode_snapshot_hash FROM sessions WHERE id=?");
        assert.equal(row.get(old.id).mode, before ? "ptc" : "plan");
        assert.ok(row.get(custom.id).mode_snapshot_hash);
        assert.equal(row.get(fresh.id)?.mode, version < SCHEMA_VERSION ? undefined : "ptc");
        const runHash = check.prepare("SELECT snapshot_hash FROM mode_runs WHERE id=?").get(returning.id).snapshot_hash;
        const target = check.prepare("SELECT json FROM mode_snapshots WHERE hash=?");
        assert.equal(JSON.parse(target.get(damaged.snapshotHash).json).permission, "invalid");
        const broken = check.prepare("SELECT state, last_error, snapshot_hash FROM mode_runs WHERE id=?").get(damaged.id);
        assert.equal(broken.snapshot_hash, damaged.snapshotHash);
        if (before) assert.notEqual(broken.state, "stopped");
        else {
          assert.equal(broken.state, "stopped");
          assert.equal(broken.last_error, "MODE_SNAPSHOT_INVALID");
        }
        assert.equal(JSON.parse(target.get(returning.snapshotHash).json).returnTo, "ptc");
        assert.equal(JSON.parse(target.get(runHash).json).returnTo, before ? "ptc" : "plan");
        assert.equal(row.get(returning.sessionId).mode, before ? "goal-3" : "plan");
        const config = check.prepare("SELECT config_json FROM scheduled_tasks WHERE id=?").get(task.id);
        assert.equal(JSON.parse(config.config_json).mode, before ? "ptc" : "agent");
      } finally { check.close(); }
    }
    const restoreDir = fs.mkdtempSync(path.join(scenario, "restore-"));
    const backup = `${file}.v39.bak`;
    const checksum = digest(backup);
    fs.copyFileSync(backup, path.join(restoreDir, "pi.sqlite"));
    const restored = new Host(resolveHostBinary(), restoreDir, { env, quiet: true });
    try {
      await restored.start();
      assert.equal((await restored.call("session.get", { id: damaged.sessionId })).session.mode, "plan");
      assert.equal((await restored.call("modes.get", { sessionId: damaged.sessionId })).run, null);
      assert.equal((await restored.call("modes.get", { sessionId: returning.sessionId })).run.id, returning.id);
    } finally { await restored.stop(); }
    assert.equal(digest(backup), checksum);
    console.log(`PASS v${legacyVersion} to v${SCHEMA_VERSION}: legacy PTC, JSON import, context cache, isolated damage, backup restore, restart and downgrade refusal.`);
  } finally {
    await legacy.stop();
    await current.stop();
  }
}

for (const [version, constrained] of [[31, true], [32, false], [32, true]]) {
  const scenario = fs.mkdtempSync(path.join(scratch, "legacy-goal-upgrade-"));
  const data = path.join(scenario, "data");
  const workspace = path.join(scenario, "workspace");
  const agents = path.join(scenario, "agents");
  for (const dir of [data, workspace, agents]) fs.mkdirSync(dir);
  const host = new Host(resolveHostBinary(), data, { env: { PI_DESKTOP_AGENTS_DIR: agents }, quiet: true });
  const file = path.join(data, "pi.sqlite");
  let db;
  try {
    await host.start();
    await host.call("workspace.set", { path: workspace });
    const { session } = await host.call("session.create", { mode: "agent", title: "Saved fixture" });
    const { turnId: savedTurn } = await host.call("session.beginTurn", { sessionId: session.id });
    await host.call("session.endTurn", { turnId: savedTurn, status: "completed", createNotification: false });
    await host.stop();
    db = new DatabaseSync(file);
    const currentVersion = db.prepare("PRAGMA user_version").get().user_version;
    assert.equal(currentVersion, SCHEMA_VERSION);
    db.exec("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON; BEGIN;");
    if (constrained) {
      const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sessions'").get().sql;
      const column = "mode        TEXT NOT NULL DEFAULT 'agent'";
      assert.equal(sql.split(column).length, 2);
      const objects = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='sessions' AND type IN ('index','trigger') AND sql IS NOT NULL").all();
      const legacy = sql.replace(column, `${column} CHECK(mode IN ('agent','plan','goal'))`);
      db.exec("CREATE TABLE sessions_legacy " + legacy.slice(legacy.indexOf("(")));
      db.exec("INSERT INTO sessions_legacy SELECT * FROM sessions; DROP TABLE sessions; ALTER TABLE sessions_legacy RENAME TO sessions;");
      for (const object of objects) db.exec(object.sql);
    }
    db.exec(`
      CREATE TABLE goal_turns(turn_id TEXT PRIMARY KEY);
      CREATE TABLE turn_execution(
        turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
        mode TEXT NOT NULL CHECK(mode IN ('agent','plan','goal')),
        goal_claim_id TEXT UNIQUE REFERENCES goal_turns(turn_id),
        provenance TEXT CHECK(provenance IN ('user-goal','goal-continuation')),
        CHECK((goal_claim_id IS NULL AND provenance IS NULL) OR
              (goal_claim_id IS NOT NULL AND provenance IS NOT NULL AND mode='goal'))
      );
      CREATE TRIGGER turn_execution_snapshot AFTER INSERT ON turns
      BEGIN
        INSERT INTO turn_execution(turn_id,mode)
        SELECT NEW.id,mode FROM sessions WHERE id=NEW.session_id;
      END;
    `);
    db.prepare("INSERT INTO turn_execution(turn_id,mode) VALUES(?,'agent')").run(savedTurn);
    db.exec(`PRAGMA user_version=${version}; COMMIT;`);
    const retained = db.prepare("SELECT * FROM turn_execution").all();
    db.close(); db = undefined;

    await host.start();
    const selected = await host.call("session.configure", { id: session.id, mode: "goal-3", modeSnapshot });
    assert.equal(selected.session.mode, "goal-3");
    const { turnId } = await host.call("session.beginTurn", { sessionId: session.id });
    const ended = await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
    assert.equal(ended.ok, true);
    const created = await host.call("session.create", { mode: "goal-3", modeSnapshot });
    assert.equal(created.session.mode, "goal-3");
    const ptc = await host.call("session.create", { mode: "ptc" });
    assert.equal(ptc.session.mode, "ptc");
    await host.stop();
    db = new DatabaseSync(file, { readOnly: true });
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, currentVersion);
    assert.equal(db.prepare("SELECT mode_snapshot_hash FROM sessions WHERE id=?").get(ptc.session.id).mode_snapshot_hash, null);
    assert.deepEqual(db.prepare("SELECT * FROM turn_execution").all(), retained);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name='turn_execution_snapshot'").get().n, 0);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    db.close(); db = undefined;
    const backup = file + ".v32.bak";
    db = new DatabaseSync(backup, { readOnly: true });
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 32);
    assert.deepEqual(db.prepare("SELECT * FROM turn_execution").all(), retained);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='turn_execution_snapshot'").get().n, 1);
    db.close(); db = undefined;
    const backupHash = digest(backup);
    await host.start();
    assert.equal((await host.call("session.get", { id: session.id, messageLimit: 1 })).session.mode, "goal-3");
    assert.equal((await host.call("session.get", { id: ptc.session.id, messageLimit: 1 })).session.mode, "ptc");
    await host.stop();
    assert.equal(digest(backup), backupHash);
    console.log(`PASS schema ${version}, sessions CHECK ${constrained}: upgrade, staged custom mode turn, historical ledger, backup and restart. Artifacts: ${scenario}`);
  } finally {
    db?.close();
    await host.stop();
  }
}
