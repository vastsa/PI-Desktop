#!/usr/bin/env node
/** Exercise Desktop source selection against an isolated real Host. */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { join } from "node:path";
import { builtinModeSource } from "@pi-desktop/agent-runtime";
import { modeRecipeSource } from "@pi-desktop/shared";
import { withScenario } from "./e2e/fixture.mjs";
import { beginTurn, createSession, endTurn } from "./e2e/session.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService } = await import("../apps/desktop/electron/main/runtime/mode-catalog.ts");
const { createModeRunCoordinator } = await import("../apps/desktop/electron/main/runtime/mode-runs.ts");
assert.ok(process.env.PI_SCRATCH_DIR && process.env.PI_DESKTOP_HOST_BIN);
await withScenario("builtin-overrides", async ({ host, workspace, scenarioRoot }) => {
  const dir = join(scenarioRoot, "modes");
  const catalog = createModeCatalogService({dir, composedBuiltins:true});
  const runs = createModeRunCoordinator({getHost: () => host, catalog});
  async function save(id, text, file = "mode.md") {
    await mkdir(join(dir, id), {recursive:true});
    await writeFile(join(dir, id, file), text);
  }
  async function select(id, selection) {
    const entries = (await catalog.catalog()).modes.filter(entry => entry.id === id);
    assert.equal(entries.length, 1);
    await catalog.selectBuiltin(id, selection, entries[0].override.fingerprint);
  }
  async function session(id) {
    const {id: sessionId} = await createSession(host, workspace, "Source: " + id);
    await host.call("session.configure", {id:sessionId,mode:id,modeSnapshot:await catalog.snapshotFor(id)});
    return sessionId;
  }
  async function claim(sessionId, sessionMode, origin = "user") {
    const turnId = await beginTurn(host,sessionId);
    const prepared = await runs.prepareTurn({sessionId, sessionMode, turnId, origin, content:"Test the selected source"});
    assert.ok(prepared?.modeTurn);
    return { sessionId, turnId, runId:prepared.modeTurn.runId, definition:prepared.definition };
  }
  async function settle({sessionId, turnId, runId}) {
    await endTurn(host,turnId);
    return host.call("modes.settleTurn", {sessionId,turnId,runId,outcome:"completed"});
  }

  const oldGoal = builtinModeSource("goal").replace("maxTurns: 20", "maxTurns: 2");
  await save("goal",oldGoal);
  await save("plan",builtinModeSource("plan"));
  await save("agent",modeRecipeSource("agent",{id:"agent",label:"Shadow"}),"mode.yaml");
  await catalog.refresh();
  assert.equal((await catalog.definition("agent")).source,"builtin");
  await assert.rejects(catalog.writeBundle("agent",{source:"version: 3",prompt:"",agents:{}}));
  assert.equal((await runs.definitionForPrompt("plan")).source,"user");
  const sid = await session("goal");
  const old = await claim(sid,"goal");
  assert.equal(old.definition.version,1);
  assert.equal(old.definition.budget.maxTurns,2);
  await select("goal","builtin");
  const first = await settle(old);
  assert.equal(first.continue,true);
  const resumed = await claim(sid,"agent","host");
  assert.equal(resumed.runId,old.runId);
  assert.equal(resumed.definition.budget.maxTurns,2);
  assert.equal((await settle(resumed)).run.state,"budget_exhausted");
  const fresh = await claim(await session("goal"),"goal");
  assert.equal(fresh.definition.version,2);
  assert.equal(fresh.definition.budget.maxTurns,20);
  await select("goal","legacy");
  assert.equal((await catalog.definition("goal")).budget.maxTurns,2);
  assert.equal((await settle(fresh)).run.maxTurns,20);
  assert.equal(await readFile(join(dir,"goal","mode.md"),"utf8"),oldGoal);
  console.log("PASS single ID: old Goal 2 → shipped 20 → old 2; live run budgets remain frozen");

  await select("plan","builtin");
  const plan = await claim(await session("plan"),"plan");
  const waiting = await settle(plan);
  assert.equal(waiting.run.waitReason,"turn_end");
  await select("plan","legacy");
  const continued = await claim(plan.sessionId,"plan");
  assert.equal(continued.runId,plan.runId);
  assert.equal(continued.definition.version,2);
  assert.equal((await settle(continued)).run.stageId,"draft");
  const nextId = await session("plan");
  const turnId = await beginTurn(host,nextId);
  const plain = await runs.prepareTurn({ sessionId:nextId, sessionMode:"plan", turnId, origin:"user",content:"Old Plan" });
  assert.equal(plain.definition.version,1);
  assert.equal(plain.modeTurn,undefined);
  await endTurn(host,turnId);
  console.log("PASS pending composed Plan stays on its snapshot; fresh Plan uses the selected legacy definition");
}, resolveHostBinary(),process.env.PI_SCRATCH_DIR);
