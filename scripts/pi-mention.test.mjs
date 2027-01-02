import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import mention from "./pi-mention.cjs";

const main = "b".repeat(40);
const head = "a".repeat(40);
const repo = { id: 7, owner: { login: "fork" } };
const pr = { number: 2780, state: "open", head: { sha: head, ref: "topic", repo } };
const run = {
  id: 12, run_attempt: 2, event: "pull_request", path: ".github/workflows/ci.yml",
  head_sha: head, head_branch: "topic", head_repository: repo, pull_requests: [],
  status: "completed", conclusion: "success",
};
const chromium = "Chromium pairs over an IPv6 ULA and retains its authenticated session after service restart";
const nodePair = "a browser pairs over a bound ULA address and keeps using it across restarts";
const file = (name, title) => ({ filename: `apps/desktop/test/${name}.mjs`, patch: `@@ -0,0 +68,2 @@\n+\n+test("${title}", () => {});` });

function fixture(body = "@pi review: check the evidence") {
  const outputs = {};
  const warnings = [];
  const core = { setOutput(name, value) { outputs[name] = value; }, warning(message) { warnings.push(message); } };
  const context = {
    eventName: "issue_comment", actor: "maintainer", repo: { owner: "org", repo: "app" }, serverUrl: "https://github.com",
    payload: { sender: { type: "User" }, issue: { number: pr.number, pull_request: {} }, comment: { body } },
  };
  const state = {
    context, outputs, warnings, runs: [run], pulls: [pr], files: [file("ula.e2e", chromium), file("restart.test", nodePair)],
    logs: new Map([[101, `✔ ${chromium} (2144.278915ms)`], [102, `apps/desktop test: ﹣ ${nodePair} (10.519811ms) # PRIVATE_REASON`]]),
    downloads: [],
  };
  const rest = {
    repos: {
      getCollaboratorPermissionLevel: () => ({ data: { permission: "write" } }),
      compareCommitsWithBasehead: ({ basehead }) => {
        assert.equal(basehead, `${main}...${head}`);
        return { data: { behind_by: 2, files: state.files } };
      },
    },
    pulls: {
      list: () => state.pulls,
      get: ({ pull_number }) => { assert.equal(pull_number, pr.number); return { data: pr }; },
    },
    actions: {
      listWorkflowRunsForRepo: ({ head_sha, event }) => {
        assert.equal(head_sha, head);
        assert.equal(event, "pull_request");
        return state.runs;
      },
      listJobsForWorkflowRunAttempt: ({ run_id, attempt_number }) => {
        assert.equal(run_id, run.id);
        assert.equal(attempt_number, run.run_attempt);
        return { data: { jobs: ["Trusted extensions Electron E2E", "JS build / typecheck / lint / architecture / test"].map((name, index) => ({
          name, id: 101 + index, run_id, run_attempt: attempt_number, head_sha: head, status: "completed", conclusion: "success",
        })) } };
      },
      downloadJobLogsForWorkflowRun: ({ job_id }) => {
        state.downloads.push(job_id);
        return { data: new Response(state.logs.get(job_id).split("\n").map((line) => `2026-12-14T21:24:33.3205010Z ${line}`).join("\n")).body };
      },
    },
  };
  state.rest = rest;
  state.prepare = async () => {
    await mention.prepare({ context, core, github: { rest, paginate: (method, options) => method(options) } }, main);
    return outputs.pi_args;
  };
  return state;
}

function helpFixture(eventName, body) {
  const state = fixture(body);
  const user = { login: "maintainer", type: "User" };
  const target = { number: 2780, title: "Review the fix", user };
  const message = { id: 42, body, user };
  const payload = { sender: user };
  if (eventName === "issues") payload.issue = { ...target, ...message };
  if (eventName === "issue_comment") Object.assign(payload, { issue: target, comment: message });
  if (eventName.startsWith("pull_request")) {
    payload.pull_request = target;
    payload[eventName === "pull_request_review" ? "review" : "comment"] = message;
  }
  Object.assign(state.context, { eventName, payload, runId: 17 });
  state.comments = [];
  state.rest.issues = {
    listComments: () => state.comments,
    createComment: (comment) => state.comments.push({ ...comment, user: { id: 41898282 } }),
  };
  return state;
}

test("help replies once in the conversation without selecting a provider or invoking PR analysis", async () => {
  for (const event of ["issues", "issue_comment", "pull_request_review_comment", "pull_request_review"]) {
    const state = helpFixture(event, "@PI help：怎么用？ PRIVATE_TEXT");
    await state.prepare();
    await state.prepare();
    assert.deepEqual(state.outputs, { stage: "help" });
    assert.equal(state.comments.length, 1, event);
    const [reply] = state.comments;
    assert.equal(reply.issue_number, 2780);
    for (const command of ["help", "analyze", "refine", "review"]) assert.ok(reply.body.includes(`@pi ${command}`));
    assert.match(reply.body, /只读/);
    assert.doesNotMatch(reply.body, /PRIVATE_TEXT/);
    assert.deepEqual(state.downloads, []);
  }
  const english = helpFixture("issue_comment", "@pi help");
  english.context.payload.issue.pull_request = {};
  await english.prepare();
  assert.match(english.comments[0].body, /Pi 命令速查[\s\S]+Pi commands/);
  assert.match(english.comments[0].body, /read-only/i);
  assert.match(english.comments[0].body, /open a PR/);
  const change = fixture("@pi helpful change");
  await change.prepare();
  assert.equal(change.outputs.stage, "implementation");
});

test("static help follows the original post, not a different-language comment or bilingual form", async () => {
  for (const [description, secondGuide] of [
    ["恢复任务时找不到模型。", null], ["I cannot resume the task.", "Pi commands"],
    ["保存後に再開できません。", "Pi コマンド"], ["작업을 재개할 수 없습니다.", "Pi 명령어"],
  ]) {
    const state = helpFixture("issue_comment", secondGuide ? "@pi help 怎么用" : "@pi help please");
    state.context.payload.issue.body = `### What happened? / 问题描述\n\n${description}\n\n### Logs / 日志\n\n\`\`\`shell\n中文日志\n\`\`\``;
    await state.prepare();
    const [reply] = state.comments;
    assert.match(reply.body, /Pi 命令速查/);
    assert.equal(reply.body.match(/^### /gm).length, secondGuide ? 2 : 1);
    if (secondGuide) assert.ok(reply.body.indexOf(secondGuide) > reply.body.indexOf("Pi 命令速查"));
    assert.deepEqual(state.outputs, { stage: "help" });
  }
  const titleOnly = helpFixture("pull_request_review", "@pi help please");
  Object.assign(titleOnly.context.payload.pull_request, { title: "修复导出", body: "## Summary / 概要\nCloses #123" });
  await titleOnly.prepare();
  assert.match(titleOnly.comments[0].body, /Pi 命令速查/);
  assert.doesNotMatch(titleOnly.comments[0].body, /Pi commands/);
});

test("unfinished comments and code fences cannot change the language of the visible post", async () => {
  for (const suffix of ["<!-- 未填写的模板", "```log\n中文日志", "~~~log\n日本語のログ"]) {
    const state = helpFixture("issue_comment", "@pi help");
    state.context.payload.issue.body = `The save button is missing.\n${suffix}`;
    await state.prepare();
    assert.match(state.comments[0].body, /Pi 命令速查[\s\S]+Pi commands/);
  }
});

test("help does not post or fall back to a model for non-writers, bots or an actor mismatch", async () => {
  for (const setup of [
    (state) => { state.context.payload.sender.type = "Bot"; },
    (state) => { state.context.payload.comment.user = { type: "User", login: "other" }; },
    (state) => { state.context.actor = "other"; },
    (state) => { state.rest.repos.getCollaboratorPermissionLevel = () => ({ data: { permission: "read" } }); },
  ]) {
    const state = helpFixture("issue_comment", "@pi help!");
    setup(state);
    await state.prepare();
    assert.deepEqual(state.outputs, { stage: "help" });
    assert.deepEqual(state.comments, []);
  }
});

test("read-only mentions follow separate short-answer contracts without restricting normal changes", async () => {
  for (const [command, stage, contract] of [
    ["refine", "refine", /3-5 .*acceptance/], ["analyze", "analysis", /counterexample/], ["review", "analysis", /blockers/],
  ]) {
    const state = fixture(`@pi ${command}：不要泄露 PRIVATE_COMMENT ' --tools bash`);
    delete state.context.payload.issue.pull_request;
    const prompt = await state.prepare();
    assert.equal(state.outputs.stage, stage);
    assert.match(prompt, /^--append-system-prompt '[^']+'$/);
    assert.match(prompt, contract);
    assert.match(prompt, /400 Chinese characters/);
    assert.match(prompt, /<details>/);
    assert.ok(prompt.includes(`/blob/${main}/`));
    assert.doesNotMatch(prompt, /PRIVATE_COMMENT|--tools|actions\/runs/);
  }
  const change = fixture("@pi fix this and open a PR");
  assert.doesNotMatch(await change.prepare(), /This is read-only|usage story|counterexample/);
  assert.equal(change.outputs.stage, "implementation");
  const issue = fixture();
  issue.context.eventName = "issues";
  issue.context.payload = { issue: { body: "@pi fix this" } };
  assert.match(await issue.prepare(), /counterexample/);
  assert.equal(issue.outputs.stage, "analysis");
});

test("all modeled replies use the original post language without putting author text into CLI arguments", async () => {
  for (const [message, target] of [
    ["@pi review 请复核", { title: "Fix export", body: "## Summary / 概要\nImpossible de télécharger le fichier." }],
    ["@pi analyze explain", { title: "无法导出", body: "### What happened? / 问题描述\n点击后没有反应。" }],
    ["@pi refine 整理一下", { title: "Export", body: "El archivo no se guarda." }],
    ["@pi fix this", { title: "設定が保存されません", body: "" }],
  ]) {
    const state = fixture(message);
    Object.assign(state.context.payload.issue, target, { body: target.body + " PRIVATE_TEXT ' --tools bash" });
    if (!message.includes("review")) delete state.context.payload.issue.pull_request;
    const args = await state.prepare();
    assert.match(args, /^--append-system-prompt '[^']+'$/);
    assert.match(args, /original issue or PR.*author/i);
    assert.match(args, /Chinese only.*Chinese first.*original language/i);
    assert.match(args, /same .*evidence.*uncertainty/i);
    assert.doesNotMatch(args, /language of the request|PRIVATE_TEXT|--tools|Impossible de télécharger|无法导出/);
  }
});

test("issue analysis and PR replies explain the user journey without a follow-up request", async () => {
  const issue = fixture("@pi analyze 为什么能新建却不能继续？");
  delete issue.context.payload.issue.pull_request;
  const review = fixture("@pi review 分析这个 PR 做了什么");
  const analysis = fixture("@pi analyze: explain the change in one example");
  for (const state of [issue, review, analysis]) {
    const prompt = await state.prepare();
    assert.match(prompt, /after the opening answer.*usage story.*visible/i);
    assert.match(prompt, /reported .*expected behavior/i);
    assert.match(prompt, /prior behavior .*intended change/i);
    assert.match(prompt, /contrasting story.*boundary/i);
    assert.match(prompt, /missing context.*inventing/i);
    assert.match(prompt, /explicit limits on scope, length and example count/i);
  }
  assert.match(review.outputs.pi_args, /Lead with confirmed blockers/);
  assert.match(issue.outputs.pi_args, /counterexample/);
  assert.doesNotMatch(await fixture("@pi refine").prepare(), /usage story/);
});

test("#2780 reports the pinned base gap and distinct Chromium pass and Node skip without quoting logs", async () => {
  const state = fixture();
  state.runs.push({ ...run, id: 50, head_sha: main }, { ...run, id: 51, head_repository: { id: 9 } },
    { ...run, id: 52, pull_requests: [{ number: 123 }] }, { ...run, run_attempt: 1, conclusion: "failure" });
  state.files.push(file("untrusted' --tools bash.e2e", "PRIVATE_TITLE"));
  const prompt = await state.prepare();
  assert.equal(state.outputs.stage, "analysis");
  assert.ok(prompt.includes(`/compare/${main}...${head}`));
  assert.match(prompt, /behind_by=2/);
  assert.match(prompt, /CI: success .*runs\/12/);
  assert.match(prompt, /ula\.e2e\.mjs#L69: pass .*job\/101/);
  assert.match(prompt, /restart\.test\.mjs#L69: skipped .*job\/102/);
  assert.doesNotMatch(prompt, /PRIVATE|Chromium pairs|--tools|runs\/5[012]/);
  assert.deepEqual(state.downloads.sort(), [101, 102]);
});

test("inline comments and submitted reviews use the latest attempt, never a previous green run", async () => {
  for (const eventName of ["pull_request_review_comment", "pull_request_review"]) {
    const state = fixture();
    state.context.eventName = eventName;
    state.context.payload = { sender: { type: "User" }, pull_request: pr,
      [eventName === "pull_request_review" ? "review" : "comment"]: { body: "@PI REVIEW?" } };
    state.runs.push({ ...run, run_attempt: 3, status: "in_progress", conclusion: null });
    assert.match(await state.prepare(), /CI: in_progress/);
    assert.deepEqual(state.downloads, []);
  }
});

test("unavailable, ambiguous, changed or unauthorized PR evidence cannot become a green result", async () => {
  for (const setup of [
    (state) => { state.rest.actions.listWorkflowRunsForRepo = () => { throw new Error("PRIVATE_API_ERROR"); }; },
    (state) => { state.pulls.push({ ...pr, number: 123 }); },
    (state) => { state.rest.repos.getCollaboratorPermissionLevel = () => ({ data: { permission: "read" } }); },
    (state) => { state.context.payload.sender.type = "Bot"; },
    (state) => { let calls = 0; state.rest.pulls.get = () => ({ data: calls++ ? { ...pr, head: { ...pr.head, sha: main } } : pr }); },
  ]) {
    const state = fixture();
    setup(state);
    const prompt = await state.prepare();
    assert.doesNotMatch(prompt + state.warnings.join(), /PRIVATE|CI: success|job\/101/);
    assert.match(prompt, /unknown/i);
    assert.equal(state.outputs.stage, "analysis");
  }
});

test("a green job cannot prove a test ran: missing, duplicate and oversized logs stay unknown", async () => {
  for (const log of ["no reporter output", `✔ ${chromium} (4ms) # SKIP`, `✔ ${chromium} (4ms)\n✖ ${chromium} (5ms)`, `✔ ${chromium} (4ms)\n${"x".repeat(2200000)}`]) {
    const state = fixture();
    state.logs.set(101, log);
    const prompt = await state.prepare();
    assert.match(prompt, /ula\.e2e\.mjs#L69: unknown/);
    assert.match(prompt, /restart\.test\.mjs#L69: skipped/);
  }
});

test("Desktop evidence links the reporting shard and rejects incomplete or conflicting results", async () => {
  for (const scenario of ["pass", "duplicate", "missing", "stale", "unreadable"]) {
    const state = fixture();
    const list = state.rest.actions.listJobsForWorkflowRunAttempt;
    state.rest.actions.listJobsForWorkflowRunAttempt = (params) => {
      const { data } = list(params);
      for (const index of [1, 2, 3]) {
        if (index === 3 && scenario === "missing") continue;
        const job = { ...data.jobs[1], id: 102 + index, name: `Desktop unit tests · ${index}/3` };
        if (index === 3 && scenario === "stale") job.run_attempt--;
        data.jobs.push(job);
      }
      return { data };
    };
    state.logs.set(102, "workspace");
    state.logs.set(103, scenario === "duplicate" ? `✖ ${nodePair} (5ms)` : "first");
    state.logs.set(104, `✔ ${nodePair} (15ms)`);
    if (scenario !== "unreadable") state.logs.set(105, "third");
    const prompt = await state.prepare();
    if (scenario === "pass") assert.match(prompt, /restart\.test\.mjs#L69: pass .*job\/104/);
    else assert.doesNotMatch(prompt, /restart\.test\.mjs#L69: (?:pass|failed|skipped)/);
    assert.match(prompt, /ula\.e2e\.mjs#L69: pass .*job\/101/);
  }
});

test("Electron evidence needs one reporting lane and a complete, current set of logs", async () => {
  for (const scenario of ["interactions", "transcript", "absent", "duplicate", "missing", "stale", "unreadable"]) {
    const state = fixture();
    const list = state.rest.actions.listJobsForWorkflowRunAttempt;
    state.rest.actions.listJobsForWorkflowRunAttempt = (params) => {
      const { data } = list(params);
      data.jobs.push({ ...data.jobs[0], id: 103, name: "Desktop interactions Electron E2E" });
      const transcript = { ...data.jobs[0], id: 104, name: "Transcript Electron E2E" };
      if (scenario === "stale") transcript.run_attempt--;
      if (scenario !== "missing") data.jobs.push(transcript);
      return { data };
    };
    const result = `✔ ${chromium} (12ms)`;
    state.logs.set(101, "extensions");
    state.logs.set(103, ["transcript", "absent"].includes(scenario) ? "interactions" : result);
    if (scenario !== "unreadable") state.logs.set(104, ["transcript", "duplicate"].includes(scenario) ? result : "transcript");
    const prompt = await state.prepare();
    if (scenario === "interactions") assert.match(prompt, /ula\.e2e\.mjs#L69: pass .*job\/103/);
    else if (scenario === "transcript") assert.match(prompt, /ula\.e2e\.mjs#L69: pass .*job\/104/);
    else assert.doesNotMatch(prompt, /ula\.e2e\.mjs#L69: (?:pass|failed|skipped|unknown .*job\/)/);
    assert.match(prompt, /restart\.test\.mjs#L69: skipped .*job\/102/);
  }
});

test("a failed test stays visible when the sibling job log is gone, with no API error text", async () => {
  const state = fixture();
  state.runs = [{ ...run, conclusion: "failure" }];
  state.logs.set(101, `✖ ${chromium} (128ms)`);
  const download = state.rest.actions.downloadJobLogsForWorkflowRun;
  state.rest.actions.downloadJobLogsForWorkflowRun = (params) => {
    if (params.job_id === 102) throw new Error("PRIVATE_LOG_REDIRECT");
    return download(params);
  };
  const prompt = await state.prepare();
  assert.match(prompt, /CI: failure/);
  assert.match(prompt, /ula\.e2e\.mjs#L69: failed/);
  assert.match(prompt, /restart\.test\.mjs#L69: unknown/);
  assert.equal(state.warnings.length, 1);
  assert.doesNotMatch(prompt + state.warnings.join(), /PRIVATE_LOG_REDIRECT/);
});

test("a new attempt cannot borrow test outcomes from different jobs or raw PR input", async () => {
  const state = fixture();
  const listJobs = state.rest.actions.listJobsForWorkflowRunAttempt;
  state.rest.actions.listJobsForWorkflowRunAttempt = (params) => {
    const { data } = listJobs(params);
    data.jobs[0].run_attempt--;
    data.jobs[1].head_sha = main;
    return { data };
  };
  const prompt = await state.prepare();
  assert.match(prompt, /CI: success/);
  assert.doesNotMatch(prompt, /job\/10[12]|mjs#L69: pass/);
  assert.deepEqual(state.downloads, []);
});

test("PR analysis uses the head for source links without fetching review logs", async () => {
  const state = fixture("@pi analyze: explain the new test");
  const prompt = await state.prepare();
  assert.ok(prompt.includes(`/blob/${head}/`));
  assert.doesNotMatch(prompt, /actions\/runs/);
  assert.deepEqual(state.downloads, []);
});

test("PR review directives never invoke the implementation coding agent or model, while ordinary dismiss requests still work", async () => {
  for (const body of ["@pi full-review", "@pi full review", "@pi dismiss F-01 accepted tradeoff", "Please @PI DISMISS F-02"]) {
    const state = fixture(body);
    await state.prepare();
    assert.equal(state.outputs.model, undefined, body);
    assert.equal(state.outputs.pi_args, undefined, body);
    assert.ok(["full-review", "dismiss"].includes(state.outputs.stage), body);
  }
  for (const body of ["@pi dismiss the modal on Escape", "> @pi full-review\n@pi review this"]) {
    const state = fixture(body);
    await state.prepare();
    assert.ok(state.outputs.model, body);
    assert.equal(state.outputs.stage, body.includes("@pi review") ? "analysis" : "implementation", body);
  }
  const issueDismiss = fixture("@pi dismiss F-01");
  delete issueDismiss.context.payload.issue.pull_request;
  await issueDismiss.prepare();
  assert.equal(issueDismiss.outputs.stage, "implementation");
});

test("the mention workflow uses trusted preparation and passes only its generated CLI arguments", async () => {
  const workflow = await readFile(new URL("../.github/workflows/pi.yml", import.meta.url), "utf8");
  assert.match(workflow, /require\('\.\/scripts\/pi-mention\.cjs'\)\.prepare/);
  assert.match(workflow, /steps\.base\.outputs\.commit/);
  assert.match(workflow, /uses: Tioit-Wang\/pi-agent-action@[0-9a-f]{40} # v1\n +if: steps\.model\.outputs\.model != ''/);
  assert.match(workflow, /pi_args: \$\{\{ steps\.model\.outputs\.pi_args \}\}/);
  assert.doesNotMatch(workflow, /github\.event\.(comment|review)\.body[^\n]*\}\}[^\n]*$/m);
});
