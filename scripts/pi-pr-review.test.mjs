import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import review from "./pi-pr-review.cjs";
import reports from "./pi-review-report.cjs";
import models from "./pi-models.cjs";
import triage from "./pi-triage.cjs";
import paths from "./pi-ui-paths.cjs";

const sha = "a".repeat(40);
const branch = "fix/issue";
const fork = { id: 7, owner: { login: "contributor" } };
const run = (name, id) => ({
  id, event: "pull_request", status: "completed", conclusion: "success",
  path: `.github/workflows/${name}.yml`, run_attempt: 1,
  head_sha: sha, head_branch: branch, head_repository: fork, pull_requests: [],
});
const report = { security: "No finding", data: "Save may lose edits", docs: "Update the spec" };
const appearance = {
  filename: "apps/desktop/src/features/settings/pages/AppearanceSettings.tsx",
  changes: 1, patch: '@@ -34,0 +35,1 @@\n+<FontFamilyRow labelKey="settings.codeFont" />',
};
const usage = JSON.stringify({ input: 100, cacheRead: 10, cacheWrite: 5, output: 30, totalTokens: 145, missing: 0 });

async function fixture(t) {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-review-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const pr = {
    number: 123, state: "open", title: "Fix save", changed_files: 1,
    head: { sha, ref: branch, repo: fork }, base: { sha: "b".repeat(40) },
  };
  const s = {
    pr, pulls: [pr], runs: [run("ci", 2), run("pr-base", 1)], comments: [],
    trigger: run("ci", 2), outputs: {}, tasks: {},
    files: [{ filename: "save.ts", changes: 1, patch: "@@ -1 +1 @@\n+save()" }],
  };
  const api = {
    core: { info() {}, setFailed(message) { s.failure = message; }, setOutput(name, value) { s.outputs[name] = value; } },
    context: { repo: { owner: "org", repo: "app" }, payload: { workflow_run: s.trigger }, serverUrl: "https://github.com", runId: 88 },
    github: {
      paginate: (method, params) => method(params),
      rest: {
        pulls: {
          list: ({ head, state }) => {
            assert.equal(head, "contributor:" + branch);
            assert.equal(state, "open");
            return s.pulls;
          },
          get: ({ pull_number }) => { assert.equal(pull_number, pr.number); return { data: pr }; },
          listFiles: () => s.files,
        },
        actions: {
          listWorkflowRunArtifacts: ({run_id}) => {
            assert.equal(run_id, 2);
            return s.artifacts ?? [{ name: `pi-ui-demo-${pr.base.sha}-${sha}-appearance`, id: 10 }];
          },
          listWorkflowRunsForRepo: ({ event, head_sha }) => {
          assert.equal(event, "pull_request");
          assert.equal(head_sha, sha);
          return s.runs;
        } },
        issues: {
          get: ({ issue_number }) => {
            assert.equal(issue_number, 567);
            return { data: { title: "Add export button", body: "Save the current session as Markdown." } };
          },
          listComments: () => s.comments,
          createComment: (comment) => s.comments.push({ ...comment, user: { id: 41898282 } }),
        },
      },
    },
  };
  s.prepare = async () => {
    s.outputs = {};
    await review.prepare(api, temp);
    return s.outputs.number;
  };
  s.execute = async (override = {}) => {
    for (const stage of JSON.parse(s.outputs.stages)) {
      await reports.prepareStage(api.core, stage, temp);
      const task = await readFile(join(temp, "task.txt"), "utf8");
      s.tasks[stage] = task;
      assert.ok(task.startsWith(reports.promptFor(stage)));
      assert.ok(task.includes("untrusted data"));
      await reports.saveStage({RUNNER_TEMP: temp, STAGE: stage, CONCLUSION: "success", USAGE: usage,
        REVIEW: JSON.stringify({text:report[stage]}), ...override[stage]});
    }
    await reports.prepareSummary(api.core, temp);
    return readFile(join(temp, "summary.txt"), "utf8");
  };
  s.publish = (changes) => review.publish(api, {
    CONCLUSION: "success", REVIEW: JSON.stringify({text: Object.values(report).join("\n")}), PR_NUMBER: s.outputs.number,
    REPORTS:s.outputs.reports, CI_RUN:s.outputs.ci, USAGE:usage,
    BASE_SHA: s.outputs.base, COVERAGE: s.outputs.coverage, INCOMPLETE: s.outputs.incomplete, ...changes,
  });
  s.prompt = () => readFile(join(temp, "pi-review.txt"), "utf8");
  return s;
}

test("a green fork PR without an event number gets one three-part report for its exact head", async (t) => {
  const s = await fixture(t);
  s.runs.push({ ...run("ci", 1), conclusion: "cancelled" }, { ...run("ci", 3), head_sha: "old", conclusion: "failure" });
  s.comments.push({ user: { id: 1 }, body: `<!-- pi-pr-review:${sha} -->` });
  assert.equal(await s.prepare(), "123");
  const prompt = await s.prompt();
  for (const text of ["save.ts", "+save()", "Trusted", "Compatibility and Persistence", "Specs Stay Synchronized"]) {
    assert.ok(prompt.includes(text), text);
  }
  assert.deepEqual(JSON.parse(s.outputs.stages), ["security", "data", "docs"]);
  const summary = await s.execute();
  for (const text of Object.values(report)) assert.ok(summary.includes(text));
  assert.ok(!summary.includes("+save()"));
  await s.publish();
  const comment = s.comments.at(-1);
  assert.equal(comment.issue_number, 123);
  for (const text of [sha, ...Object.values(report)]) assert.ok(comment.body.includes(text));
  assert.match(comment.body, /400 \| 40 \| 20 \| 120 \| 580/);
  assert.ok(!s.failure);
  assert.equal(await s.prepare(), undefined);
  assert.equal(s.comments.length, 2);
});

test("automatic review distinguishes usage context from findings without forwarding raw patches", async (context) => {
  const state = await fixture(context);
  state.pr.body = "Closes #567";
  await state.prepare();
  const story = "A reader wants to share a session. The PR proposes saving it as Markdown instead of copying each message.";
  const summary = await state.execute({ docs: { REVIEW: JSON.stringify({ text: `Context: ${story}\nNo findings` }) } });
  assert.match(state.tasks.docs, /context \(not a finding\).*prior vs intended outcome/i);
  assert.match(state.tasks.docs, /Save the current session as Markdown/);
  assert.match(summary, /after the opening answer.*usage story.*visible/i);
  assert.match(summary, /usage context separate from findings/i);
  assert.ok(summary.includes(story));
  assert.doesNotMatch(summary, /\+save\(\)|Closes #567/);
  await state.publish({ REVIEW: JSON.stringify({ text: `Check for lost edits.\n${story}\n${report.data}` }) });
  assert.ok(state.comments[0].body.includes(story));
  assert.ok(state.comments[0].body.includes(report.data));
});

test("a French PR carries Chinese and French through the reports, summary and fallback", async (context) => {
  const state = await fixture(context);
  state.pr.body = "## Summary / 概要\nImpossible de sauvegarder la session. Closes #567";
  await state.prepare();
  const bilingual = "中文\n保存会丢失修改。\nFrançais\nLes modifications sont perdues.";
  const summary = await state.execute({ data: { REVIEW: JSON.stringify({ text: bilingual }) } });
  for (const stage of ["security", "data", "docs"]) {
    assert.match(state.tasks[stage], /Chinese only.*Chinese first.*original language/i);
    assert.match(state.tasks[stage], /Impossible de sauvegarder/);
  }
  assert.match(summary, /second language.*reports/i);
  assert.match(summary, /Chinese only.*Chinese first.*original language/i);
  assert.doesNotMatch(summary, /reviewers' language|Impossible de sauvegarder|\+save\(\)/);
  assert.ok(summary.includes(JSON.stringify(bilingual)));
  await state.publish({ CONCLUSION: "failure" });
  assert.match(state.comments[0].body, /保存会丢失修改。[\s\S]+Les modifications sont perdues/);
});

test("a Chinese PR with an English commit title gets Chinese review notices and usage labels", async (context) => {
  const state = await fixture(context);
  state.pr.body = "## Summary / 概要\n修复导出时文件丢失的问题。";
  await state.prepare();
  await state.execute();
  await state.publish({ REVIEW: JSON.stringify({ text: "未发现阻塞问题。" }) });
  const body = state.comments[0].body;
  assert.match(body, /仅供参考[\s\S]+1 个文件[\s\S]+未发现阻塞问题/);
  assert.match(body, /用量/);
  assert.doesNotMatch(body, /Advisory only|Text patches|Token usage|Workflow run/);
});

test("Chinese partial UI reviews preserve failure notices, safe file names, usage gaps and artifact links", async (context) => {
  const state = await fixture(context);
  state.pr.title = "新增代码字体设置";
  state.files[0] = appearance;
  state.files.push({ filename: "@sample.png" });
  state.pr.changed_files = 2;
  await state.prepare();
  await state.execute({ docs: { CONCLUSION: "failure", USAGE: "" } });
  assert.equal(state.tasks.demo, undefined);
  await state.publish({ REVIEW: JSON.stringify({ text: "文档检查未完成。" }) });
  const body = state.comments[0].body;
  assert.ok(state.failure);
  for (const text of ["仅 1/2", "未完成的阶段** — 文档", "设置 → 外观", "已知小计", "不完整的补丁", "/artifacts/10"]) {
    assert.ok(body.includes(text), text);
  }
  assert.doesNotMatch(body, /@sample|Incomplete stages|Partial coverage|Cache read|Generated HTML/);
});

test("a failed documentation stage cannot supply a story to the summary", async (context) => {
  const state = await fixture(context);
  await state.prepare();
  const summary = await state.execute({ docs: { CONCLUSION: "failure", REVIEW: JSON.stringify({ text: "Discard this story" }) } });
  assert.match(summary, /missing context.*inventing/i);
  assert.match(summary, /"stage":"docs","text":null/);
  assert.doesNotMatch(summary, /Discard this story/);
  await state.publish({ REVIEW: JSON.stringify({ text: "The affected workflow is unknown." }) });
  assert.match(state.comments[0].body, /Incomplete stages.*docs/);
  assert.ok(state.failure);
});

test("a linked docs-only PR can finish when the path-filtered CI did not run", async (t) => {
  const s = await fixture(t);
  Object.assign(s.trigger, run("docs-check", 3), { pull_requests: [{ number: 123 }] });
  s.pulls = [];
  s.runs[0] = s.trigger;
  assert.equal(await s.prepare(), undefined);
  s.files[0].filename = "docs/spec/page.md";
  assert.equal(await s.prepare(), "123");
  await s.execute();
  await s.publish();
  assert.equal(s.comments.length, 1);
});

test("pending, cancelled, failed, stale, ambiguous and non-PR runs stay silent", async (t) => {
  const cases = [
    (s) => { s.trigger.event = "push"; },
    (s) => { s.trigger.conclusion = "failure"; },
    (s) => { s.trigger.path = ".github/workflows/other.yml"; },
    (s) => { s.trigger.pull_requests = [{ number: 1 }, { number: 2 }]; },
    (s) => { s.pr.state = "closed"; },
    (s) => { s.pr.head.sha = "c".repeat(40); },
    (s) => { s.pr.head.repo = { id: 8 }; },
    (s) => { s.pulls.push({ ...s.pr, number: 124 }); },
    (s) => { s.runs.pop(); },
    (s) => { s.runs[1].status = "in_progress"; },
    (s) => { s.runs[0].run_attempt++; },
    (s) => { s.runs.push({ ...run("docs-check", 5), conclusion: "failure" }); },
    (s) => { s.runs.push({ ...run("windows-native-snap", 6), conclusion: "cancelled" }); },
    (s) => { s.runs.push({ ...run("ci", 6), conclusion: "failure" }); },
  ];
  for (const change of cases) {
    const s = await fixture(t);
    change(s);
    assert.equal(await s.prepare(), undefined, String(change));
    assert.equal(s.comments.length, 0);
  }
});

test("repeat the gate after inference, including for duplicate deliveries", async (t) => {
  for (const change of [
    (s) => { s.pr.head.sha = "d".repeat(40); },
    (s) => { s.pr.base.sha = "e".repeat(40); },
    (s) => { s.pr.state = "closed"; },
    (s) => { s.runs[1].status = "queued"; },
    (s) => { s.comments.push({ user: { id: 41898282 }, body: `<!-- pi-pr-review:${sha} -->` }); },
  ]) {
    const s = await fixture(t);
    assert.equal(await s.prepare(), "123");
    change(s);
    const count = s.comments.length;
    await s.publish();
    assert.equal(s.comments.length, count);
  }
});

test("failed summary publishes available findings once and visibly fails the job", async (t) => {
  for (const changes of [{ CONCLUSION: "failure" }, { REVIEW: "bad" }, { REVIEW: "{}" }, { REVIEW: JSON.stringify({ text: " " }) }]) {
    const s = await fixture(t);
    await s.prepare();
    await s.execute();
    await s.publish(changes);
    assert.ok(s.failure);
    assert.equal(s.comments.length, 1);
    assert.match(s.comments[0].body, /Incomplete stages.*summary/);
    assert.ok(s.comments[0].body.includes(report.security));
  }
});

test("failed stage is unavailable and missing usage never counts as zero", async (t) => {
  const s = await fixture(t);
  await s.prepare();
  const prompt = await s.execute({ data: { CONCLUSION: "failure", USAGE: "" } });
  assert.ok(prompt.includes('"stage":"data","text":null'));
  await s.publish({REVIEW: JSON.stringify({text:"Review incomplete"})});
  assert.ok(s.failure);
  assert.match(s.comments[0].body, /Incomplete stages.*data/);
  assert.match(s.comments[0].body, /Known subtotal.*435/);
});

test("partial diffs are disclosed and generated text cannot embed images or ping users", async (t) => {
  const s = await fixture(t);
  s.files.push({ filename: "binary.png" }, { filename: "big.ts", patch: "+" + "界".repeat(40000) });
  s.pr.changed_files = 3;
  await s.prepare();
  const prompt = await s.prompt();
  assert.ok(Buffer.byteLength(prompt) <= 95000);
  assert.ok(prompt.includes('"truncated":true'));
  await s.execute();
  await s.publish({ REVIEW: JSON.stringify({ text: "@someone\n![x](https://invalid.example)" }) });
  const body = s.comments[0].body;
  assert.match(body, /Partial coverage .*1\/3/);
  assert.match(body, /binary\.png/);
  assert.match(body, /big\.ts/);
  assert.doesNotMatch(body, /@someone|^!\[/m);
});

test("wait for applicable docs checks and load only default-branch policy excerpts", async (t) => {
  const s = await fixture(t);
  s.files.push({ filename: "docs/README.md" }, { filename: "crates/host-core/src/storage.rs" });
  s.pr.changed_files = 3;
  assert.equal(await s.prepare(), undefined);
  s.runs.push(run("docs-check", 5));
  assert.equal(await s.prepare(), "123");
  assert.ok((await s.prompt()).includes("docs/spec/03-runtime/04-data-storage.md"));
});

test("every Windows snap PR path waits for a successful run, including renames", async (context) => {
  const workflow = await readFile(new URL("../.github/workflows/windows-native-snap.yml", import.meta.url), "utf8");
  const filters = workflow.split("  pull_request:")[1].split("\n\n")[0];
  const examples = Array.from(filters.matchAll(/- '([^']+)'/g), ([, pattern]) =>
    pattern.replace("**", "replay/frame.png").replace("*", "native"));
  assert.ok(examples.includes("apps/desktop/electron/main/window-native.ts"));
  for (const filename of examples) {
    const state = await fixture(context);
    state.files[0].filename = filename;
    assert.equal(await state.prepare(), undefined, filename);
    state.files[0] = { filename: "other.ts", previous_filename: filename, status: "renamed" };
    assert.equal(await state.prepare(), undefined, filename);
    const snap = run("windows-native-snap", 6);
    state.runs.push({ ...snap, status: "queued", conclusion: null });
    assert.equal(await state.prepare(), undefined, filename);
    state.runs.push({ ...snap, run_attempt: 2 });
    assert.equal(await state.prepare(), "123", filename);
  }
});

test("recheck path-filtered workflows before publishing and reject missing file names", async (context) => {
  const state = await fixture(context);
  state.files[0].filename = "apps/desktop/electron/main/window-native-behavior.ts";
  state.files.push({ filename: "docs/page.md" });
  state.pr.changed_files = 2;
  const docs = run("docs-check", 5);
  const snap = run("windows-native-snap", 6);
  state.runs.push(docs, snap);
  assert.equal(await state.prepare(), "123");
  await state.execute();
  state.runs.pop();
  await state.publish();
  assert.equal(state.comments.length, 0);
  state.runs.splice(-1, 1, snap);
  await state.publish();
  assert.equal(state.comments.length, 0);
  state.runs.push(docs);
  state.files.pop();
  assert.equal(await state.prepare(), undefined);
});

test("unrelated files next to Windows snap paths do not require that workflow", async (context) => {
  const state = await fixture(context);
  for (const filename of ["apps/desktop/electron/main/window.ts", "apps/desktop/electron/main/window-api/read.ts",
    "crates/host-core/src/rpc/window.rs", "scripts/e2e/fixtures/window-snap-old/frame.png"]) {
    state.files[0].filename = filename;
    assert.equal(await state.prepare(), "123", filename);
  }
});

test("#2953 renderer subscriptions do not create a visible change or a demo stage", async (context) => {
  const state = await fixture(context);
  state.pr.body = "UI slots: add a dashboard demo";
  state.files = [
    ["features/chat/composer/hooks/useComposerCompletions.ts", "+const triggers = useSyncExternalStore(subscribeToTriggers, getTriggers, getTriggers);"],
    ["plugins/renderer-slots/registry.ts", "+private readonly listeners = new Map<PluginRendererSlot | undefined, Set<() => void>>();"],
    ["plugins/renderer-slots/use-slots.tsx", " <Unchanged />\n+const version = useSlotVersion(slot);"],
  ].map(([path, patch]) => ({ filename: `apps/desktop/src/${path}`, changes: 1, patch }));
  state.pr.changed_files = state.files.length;
  await state.prepare();
  assert.deepEqual(JSON.parse(state.outputs.stages), ["security", "data", "docs"]);
  await state.execute();
  await state.publish();
  assert.doesNotMatch(state.comments[0].body, /UI evidence|Electron|artifacts\/|demo/);
});

test("unmatched, stale and expired captures never substitute for a changed setting", async (context) => {
  const state = await fixture(context);
  state.files = [appearance];
  state.artifacts = [
    { name: `pi-ui-demo-${state.pr.base.sha}-${sha}-sidebar`, id: 11 },
    { name: `pi-ui-demo-${sha}-${sha}-appearance`, id: 12 },
    { name: `pi-ui-demo-${state.pr.base.sha}-${sha}-appearance`, id: 13, expired: true },
    { name: `pi-desktop-before-${sha}`, id: 14 },
  ];
  await state.prepare();
  await state.execute();
  await state.publish();
  assert.match(state.comments[0].body, /No matching.*#2137/s);
  assert.doesNotMatch(state.comments[0].body, /artifacts\/|Incomplete stages/);
  assert.ok(!state.failure);
});

test("#2137 review includes linked requirements and PR text, treating screenshot links as unverified", async (t) => {
  const s = await fixture(t);
  s.pr.body = "<!-- Refs #2137 --> Closes #567\n![Before](https://invalid.example/before.png)";
  s.files[0] = appearance;
  await s.prepare();
  const prompt = await s.prompt();
  assert.ok(prompt.includes("Save the current session as Markdown."));
  assert.ok(prompt.includes("before.png"));
  assert.ok(reports.promptFor("docs").includes("before/after screenshots"));
  assert.ok(reports.promptFor("docs").includes("No image pixels"));
  assert.deepEqual(JSON.parse(s.outputs.stages), ["security", "data", "docs"]);
  await s.execute();
  await s.publish();
  const body = s.comments[0].body;
  assert.match(body, /Settings → Appearance/);
  assert.match(body, /runs\/2\/artifacts\/10/);
  assert.doesNotMatch(body, /Generated HTML|workspace and settings overview|\| demo \|/);
  assert.match(body, /400 \| 40 \| 20 \| 120 \| 580/);
  assert.match(body, /human reviewer/);
  assert.ok(!prompt.includes("<!-- Refs #2137 -->"));
});

test("workflow contracts preserve permission gates, only execute trusted code, and use max", async () => {
  const load = (name) => readFile(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8");
  const mention = await load("pi");
  const automatic = await load("pi-pr-review");
  for (const source of [mention, automatic, await load("pi-triage")]) assert.match(source, /thinking: .*steps.model.outputs.thinking/);
  assert.match(mention, /create_pull_request: .*stage == 'implementation'/);
  assert.match(mention, /trusted_mention_workflow: .github\/workflows\/pi.yml/);
  assert.match(mention, /restrict_untrusted_prs: "true"/);
  assert.match(mention, /bash,edit,write/);
  assert.doesNotMatch(mention, /allowed_non_write_users|allowed_bots|^ +prompt:/m);
  assert.match(automatic, /no_tools: "true"/);
  assert.match(automatic, /ref: \$\{\{ github.sha \}\}/);
  assert.doesNotMatch(automatic, /contents: write|pull_request_target|ref: .*head_sha|mergePullRequest|createReview/);
  assert.match(automatic, /fail-fast: false/);
  assert.match(automatic, /needs: \[gate, inspect\]/);
  assert.equal(automatic.match(/pull-requests: write/g).length, 1);
  const capture = (await load("ci")).split("  ui-evidence:")[1];
  assert.match(capture, /side: \[before, after\]/);
  assert.match(capture, /node scripts\/pi-ui-demo.mjs/);
  assert.doesNotMatch(automatic, /SCENE|pi-ui-demo|pi-desktop-|ARTIFACT_ID/);
  assert.doesNotMatch(capture, /secrets\.|: write/);
  for (const name of ["ci", "pr-base", "docs-check", "windows-native-snap"]) {
    const workflow = (await load(name)).match(/^name: (.+)$/m)[1];
    assert.ok(automatic.includes(workflow));
  }
});

test("punctuated read-only commands never enable the implementation tools or PR creation", () => {
  for (const [body, stage] of [
    ["@pi review: check #2926", "analysis"], ["@pi refine：只整理需求", "refine"],
    ["@pi analyze: explain #2859", "analysis"], ["Please @PI REVIEW，检查一下", "analysis"],
    ["@pi: refine!", "refine"], ["@pi, analyze?", "analysis"], ["@pi fix this\n@pi review。", "analysis"],
    ["@pi ：refine：整理一下", "refine"],
    ["@pi reviewer assignment", "implementation"], ["@pi refine2", "implementation"],
  ]) {
    for (const key of ["comment", "review"]) {
      assert.equal(models.mentionStage({ payload: { [key]: { body } } }), stage, body);
    }
  }
});

test("manual triage defaults to a separate read-only config check with no model or issue writes", async () => {
  const workflow = await readFile(new URL("../.github/workflows/pi-triage.yml", import.meta.url), "utf8");
  assert.match(workflow, /apply:\n(?: +[^\n]+\n)*? +type: boolean\n +default: false/);
  const [validate, apply] = workflow.split("\n  triage:\n");
  assert.match(validate, /if: github.event_name == 'workflow_dispatch' && !inputs.apply/);
  assert.match(validate, /issues: read/);
  assert.match(validate, /check-triage-config\.ts .*--repo "\$GITHUB_REPOSITORY"/);
  assert.doesNotMatch(validate, /: write|secrets\.|triage: "true"/);
  assert.match(apply, /if: github.event_name == 'issues' \|\| inputs.apply/);
  assert.match(apply, /issues: write/);
  assert.match(apply, /triage: "true"/);
  assert.match(apply, /pi-triage\.cjs'\).checkTarget/);
  const checkerRevision = validate.match(/ref: ([0-9a-f]{40})/)[1];
  assert.ok(apply.includes(`Tioit-Wang/pi-agent-action@${checkerRevision}`));
});

test("triage writes require an opened issue or explicit apply to a verified issue number", async () => {
  await triage.checkTarget({ context: { eventName: "issues", payload: { action: "opened" } } });
  const repo = { owner: "org", repo: "app" };
  const manual = (apply, number, github) => triage.checkTarget({ github, context: {
    eventName: "workflow_dispatch", repo, payload: { inputs: { apply, issue_number: number } },
  } });
  for (const apply of [undefined, "false"]) await assert.rejects(manual(apply, "2859"), /explicit approval/);
  for (const number of [undefined, "", "0", "-1", "1e3", "9007199254740992"]) {
    await assert.rejects(manual("true", number), /positive issue number/);
  }
  const github = { rest: { issues: { get: ({ owner, repo: name, issue_number }) => {
    assert.deepEqual({ owner, repo: name }, repo);
    return { data: issue_number === 2780 ? { pull_request: {} } : {} };
  } } } };
  await assert.rejects(manual("true", "2780", github), /not a pull request/);
  await manual("true", "2859", github);
});

test("mention commands, review models and effort are independent", () => {
  assert.equal(models.mentionStage({eventName:"issues"}), "analysis");
  for (const [body, stage] of [["@pi refine", "refine"], ["@pi review", "analysis"], ["@pi analyze", "analysis"], ["@pi 请调整按钮位置", "implementation"]]) {
    assert.equal(models.mentionStage({payload:{comment:{body}}}), stage);
    assert.equal(models.mentionStage({payload:{review:{body}}}), stage);
  }
  for (const key of ["triage", "refine", "docs"]) assert.equal(models.profile(key).model, "hy4-flash");
  for (const key of ["implementation", "analysis", "security", "data", "docs", "summary"]) assert.equal(models.profile(key).thinking, "max");
  assert.throws(() => models.profile("constructor"));
  assert.throws(() => models.profile("docs", {stages:{docs:{provider:"a", model:"b", thinking:"invalid"}}}));
  for (const stage of ["security", "data", "docs"]) assert.ok(reports.promptFor(stage).length < 500);
  assert.ok(!reports.promptFor("data").includes("#2137"));
});

test("UI evidence triggers only for UI paths and excludes tests", () => {
  for (const name of ["apps/desktop/src/Button.tsx", "apps/desktop/src/styles/chat.css", "packages/i18n/src/en.ts"]) assert.ok(paths.isDesktopUI(name));
  for (const name of [undefined, "apps/desktop/src/Button.test.tsx", "docs/notes.md", "scripts/start.js"]) assert.ok(!paths.isDesktopUI(name));
});
