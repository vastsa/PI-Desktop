import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const minuteMs = 60_000;
const limits = { small: 16, medium: 32, large: 64 };
const baseStages = new Set(["correctness", "security", "data", "docs", "verify", "delta"]);
const shardPattern = /^shard-[a-z0-9-]{1,40}$/;
const maxRecordedPaths = 500;

export function isValidStage(stage) {
  return typeof stage === "string" && (baseStages.has(stage) || shardPattern.test(stage));
}

export function reviewSize(files) {
  const lines = files.reduce((total, file) => total + (file.changes ?? 0), 0);
  if (files.length > 60 || lines > 4000) return "large";
  if (files.length > 10 || lines > 500) return "medium";
  return "small";
}

export function reviewBudget(stage, size) {
  if (!isValidStage(stage) || !Object.hasOwn(limits, size)) {
    throw new Error("Invalid review budget");
  }
  if (stage === "docs") return limits[size] / 2;
  if (stage === "verify") return Math.min(limits[size], 32);
  return limits[size];
}

function accumulate(usage, reported) {
  let sum = 0;
  for (const key of ["input", "cacheRead", "cacheWrite", "output"]) {
    const count = reported?.[key];
    if (!Number.isSafeInteger(count) || count < 0) continue;
    usage[key] += count;
    sum += count;
  }
  const total = reported?.totalTokens;
  const measured = Number.isSafeInteger(total) && total > 0 ? total : sum;
  usage.totalTokens += measured;
  if (!measured) usage.missing++;
}

export function registerBudget(pi, { stage, size, dir, now = Date.now }) {
  const limit = reviewBudget(stage, size);
  const start = now();
  const file = join(dir, `${stage}-progress.json`);
  const readPathSet = new Set();
  const progress = {
    turns: 0, calls: 0, closedBy: null, readPaths: [],
    usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0, missing: 0 },
  };
  pi.on("turn_end", event => {
    progress.turns++;
    progress.calls += event.toolResults.length;
    accumulate(progress.usage, event.message.usage);
    for (const toolResult of event.toolResults) {
      if (readPathSet.size >= maxRecordedPaths) break;
      const op = toolResult?.details?.operation;
      const path = toolResult?.details?.path;
      if (toolResult?.toolName === "review_repo" && toolResult.isError === false &&
          (op === "read" || op === "diff") && typeof path === "string" && path.length > 0 && path.length <= 300) {
        readPathSet.add(path);
      }
    }
    progress.readPaths = [...readPathSet];
    let instruction;
    if (event.outcome === "completed" && !progress.closedBy && event.toolResults.length) {
      if (now() - start >= 40 * minuteMs) progress.closedBy = "time";
      else if (progress.turns >= limit || progress.calls >= limit * 3) progress.closedBy = "budget";
      if (progress.closedBy) {
        pi.setActiveTools([]);
        instruction = "Exploration has ended. Write the final Markdown review now from verified evidence. Disclose unverified areas; do not request more tools or claim exhaustive coverage.";
      } else if (progress.turns === Math.ceil(limit * 0.75)) {
        instruction = "Wrap up. Check only the strongest unresolved evidence, then report. Do not start another broad investigation.";
      }
    }
    writeFileSync(file + ".tmp", JSON.stringify(progress), { mode: 0o600 });
    renameSync(file + ".tmp", file);
    if (!instruction) return;
    const message = { type: "custom_message", customType: "review-budget", content: instruction, display: false };
    return { entries: [...event.entries, message] };
  });
}
