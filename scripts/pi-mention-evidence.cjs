const jobs = new Map([
  ["e2e", "Trusted extensions Electron E2E"],
  ["test", "JS build / typecheck / lint / architecture / test"],
]);
const marks = new Map([["✔", "pass"], ["✖", "failed"], ["﹣", "skipped"]]);

function addedTests(files) {
  const tests = [];
  for (const { filename, patch } of files) {
    const match = /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(e2e|test)\.[cm]?[jt]s$/.exec(filename);
    if (!match || !patch || filename.length > 200) continue;
    let line;
    for (const row of patch.split("\n")) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row);
      if (hunk) line = Number(hunk[1]);
      if (!line || (row[0] !== "+" && row[0] !== " ")) continue;
      const title = /^\+\s*test\((["'])([^"'\\]{1,180})\1,/.exec(row)?.[2];
      if (title) tests.push({ suite: match[1], filename, line, title });
      line++;
    }
  }
  return tests;
}

async function readResults({ github, context }, job) {
  const { data } = await github.rest.actions.downloadJobLogsForWorkflowRun({
    ...context.repo, job_id: job.id, request: { parseSuccessResponseBody: false, signal: AbortSignal.timeout(10000) },
  });
  const chunks = [];
  let size = 0;
  for await (const chunk of data) {
    size += chunk.byteLength;
    if (size > 2 * 1024 * 1024) throw new Error("Job log exceeds the review budget");
    chunks.push(chunk);
  }
  const results = new Map();
  for (const row of Buffer.concat(chunks).toString("utf8").split(/\r?\n/)) {
    const match = /^\d{4}-\d\d-\d\dT[\d:.]+Z (?:[\w./-]+ test: )?([✔✖﹣]) (.{1,180}) \(\d+(?:\.\d+)?ms\)( # .*)?$/.exec(row);
    if (!match) continue;
    const [, mark, title, annotation] = match;
    const ambiguous = results.has(title) || (annotation && mark !== "﹣");
    results.set(title, ambiguous ? "unknown" : marks.get(mark));
  }
  return results;
}

async function testEvidence(api, run, files, url) {
  const tests = addedTests(files);
  if (!tests.length) return [];
  const { data } = await api.github.rest.actions.listJobsForWorkflowRunAttempt({
    ...api.context.repo, run_id: run.id, attempt_number: run.run_attempt, per_page: 100,
  });
  const lines = [];
  for (const [suite, name] of jobs) {
    const cases = tests.filter((entry) => entry.suite === suite).slice(0, 5);
    if (!cases.length) continue;
    const matches = data.jobs.filter((job) => job.name === name && job.head_sha === run.head_sha &&
      job.run_id === run.id && job.run_attempt === run.run_attempt && job.status === "completed" && Number.isSafeInteger(job.id));
    if (matches.length !== 1) continue;
    const [job] = matches;
    let results;
    try {
      results = await readResults(api, job);
    } catch {
      api.core.warning(`Pi could not read the ${suite} job log within budget; individual results are unknown.`);
    }
    for (const { filename, line, title } of cases) {
      const unique = tests.filter((entry) => entry.title === title).length === 1;
      const result = unique ? results?.get(title) ?? "unknown" : "unknown";
      lines.push(`${url}/blob/${run.head_sha}/${filename}#L${line}: ${result} ${url}/actions/runs/${run.id}/job/${job.id}`);
    }
  }
  return lines;
}

module.exports = { testEvidence };
