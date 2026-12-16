import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const minuteMs = 60_000;
const limits = { small: 16, medium: 32, large: 64 };

export function reviewSize(files) {
  const lines = files.reduce((total, file) => total + (file.changes ?? 0), 0);
  if (files.length > 60 || lines > 4000) return "large";
  if (files.length > 10 || lines > 500) return "medium";
  return "small";
}

export function reviewBudget(stage, size) {
  if (!["correctness", "security", "data", "docs"].includes(stage) || !Object.hasOwn(limits, size)) {
    throw new Error("Invalid review budget");
  }
  return stage === "docs" ? limits[size] / 2 : limits[size];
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
  const progress = {
    turns: 0, calls: 0, closedBy: null,
    usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0, missing: 0 },
  };
  pi.on("turn_end", event => {
    progress.turns++;
    progress.calls += event.toolResults.length;
    accumulate(progress.usage, event.message.usage);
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
