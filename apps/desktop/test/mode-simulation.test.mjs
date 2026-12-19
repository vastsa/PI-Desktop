import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createModeCatalogService } = await import("../electron/main/runtime/mode-catalog.ts");
const { createSimulation, stepSimulation } = await import("../src/features/modes/mode-simulation.ts");
const end = { permission: "work", prompt: "Conclude.", output: "reply", next: {onPass:"finish", onUnmet:"none", onInterrupt:"stop"} };
const recipe = {
  version: 3, id: "branch-test", entry: "draft", ui: {icon:"target"}, objective: "fromRequest",
  artifacts: {plan: {storage:"snapshot"}},
  stages: {
    draft: {permission:"inspect", prompt:"Draft.", output:["artifact:plan", "history"],
      gates:[{id:"format", check:{name:"check:nonempty",artifact:"plan"}}, {id:"review",approve:"plan"}],
      next:{onPass:{all:"work"},onUnmet:{all:"draft"},onInterrupt:"pause"}},
    work: {...end, inputs:[{approved:"plan"}, "history"], objective:"approved:plan"},
  },
};
async function preview(t, source) {
  const dir = await mkdtemp(join(tmpdir(), "simulate-mode-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const catalog = createModeCatalogService({dir,composedBuiltins:true});
  const draft = {source:stringify(source),prompt:"",agents:{}};
  const validation = await catalog.validate(source.id,draft.source,draft);
  assert.deepEqual(validation.errors, []);
  const definition = validation.simulation;
  assert.ok(definition?.composition);
  assert.equal(definition.bundle,undefined);
  assert.equal(definition.stages[0].prompt, "");
  return (...actions) => actions.reduce((s,a)=>stepSimulation(definition,s,a),createSimulation(definition));
}

test("preview waits for approval, separates mixed and all failures, and preserves approved revisions", async t=>{
  const run = await preview(t,recipe);
  assert.equal(run("submit","fail").phase,"approval");
  assert.equal(run("submit","fail","approve").phase,"finished");
  assert.equal(run("submit","pass","reject").phase,"finished");
  const retry=run("submit","fail","reject");
  assert.equal(retry.stageId,"draft");
  assert.equal(retry.phase,"run");
  const work=run("submit","fail","reject","submit","pass","approve");
  assert.equal(work.stageId,"work");
  assert.equal(work.roundsCompleted,2);
  assert.match(work.objective,/plan.*2/);
});

test("an ID branch stops evaluation and its stage budget persists across retry",async t=>{
  const source=structuredClone(recipe);
  source.stages.draft.next.onUnmet={format:"draft",review:"draft"};
  source.stages.draft.budget={maxTurns:2,maxTokens:null};
  const run=await preview(t,source);
  assert.equal(run("submit","fail").phase,"run");
  assert.equal(run("submit","fail","submit","pass","reject").phase,"budget");
});

test("passing ID can short circuit without granting an unapproved revision",async t=>{
  const source=structuredClone(recipe);
  source.stages.work=end;
  source.stages.draft.next.onPass={format:{stage:"work",start:"manual"}};
  const run=await preview(t,source);
  const waiting=run("submit","pass");
  assert.equal(waiting.phase,"start");
  assert.equal(run("submit","pass","start","interlude").roundsCompleted,1);
});
