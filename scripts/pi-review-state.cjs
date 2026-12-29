const { createHash } = require("node:crypto");
const { deflateRawSync, inflateRawSync } = require("node:zlib");

const BOT_USER_ID = 41898282;
const LEDGER_VERSION = 1;
const MAX_ENCODED_PAYLOAD = 32_000;
const LEDGER_RE = /<!-- pi-review-ledger:v1 (z:[A-Za-z0-9_-]{4,32000}) -->/g;
const MAX_DECOMPRESSED_BYTES = 256_000;
const MAX_LEDGER_FILES = 600;
const MAX_LEDGER_FINDINGS = 40;
const FOLLOWUP_MAX_DELTA_FILES = 40;
const FOLLOWUP_MAX_DELTA_RATIO = 0.4;

const SEVERITIES = new Set(["high", "medium", "low"]);
const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };
const STATUSES = new Set(["open", "resolved", "dismissed"]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SHA_RE = /^[a-f0-9]{40}$/;
const FINDING_ID_RE = /^F-\d{1,4}$/;
const CONTROL_TAGS = ["pi-findings", "pi-verifications", "pi-ledger-delta"];

function isSafeRepoPath(value) {
  if (typeof value !== "string" || !value || value.length > 300 || value.startsWith("-") || value.startsWith("/")) {
    return false;
  }
  if (/[:\\\x00-\x1f\r\n]/.test(value)) return false;
  return !value.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git");
}

function cleanText(value, maxLen) {
  if (typeof value !== "string") return "";
  return value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/<!--|-->/g, "").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function normalizeTitle(value) {
  return cleanText(value, 180).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 80);
}

function findingKey(path, title) {
  return `${(path ?? "").toLowerCase()}::${normalizeTitle(title)}`;
}

function parsePathAndLine(rawPath, rawLine) {
  let path = typeof rawPath === "string" ? rawPath.trim().replace(/^`+|`+$/g, "") : "";
  let line = Number.isSafeInteger(rawLine) && rawLine > 0 ? rawLine : undefined;
  const suffix = /:(\d{1,7})(?:-\d{1,7})?$/.exec(path);
  if (suffix) {
    path = path.slice(0, suffix.index);
    if (line === undefined) {
      const parsed = Number(suffix[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) line = parsed;
    }
  }
  return { path: isSafeRepoPath(path) ? path : "", line };
}

function fileFingerprint(file) {
  const status = typeof file?.status === "string" ? file.status : "modified";
  if (status === "removed") {
    const base = `${file?.previous_filename ?? ""}\0${file?.filename ?? ""}`;
    return "del:" + createHash("sha256").update(base).digest("hex").slice(0, 8);
  }
  if (typeof file?.sha === "string" && /^[a-f0-9]{40}$/i.test(file.sha)) {
    return file.sha.toLowerCase().slice(0, 12);
  }
  const digest = createHash("sha256")
    .update(`${status}\0${file?.previous_filename ?? ""}\0${file?.changes ?? ""}\0${file?.patch ?? ""}`)
    .digest("hex");
  return digest.slice(0, 12);
}

function validateFinding(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.id !== "string" || !FINDING_ID_RE.test(raw.id)) return null;
  const severity = typeof raw.severity === "string" ? raw.severity.toLowerCase() : "";
  const status = typeof raw.status === "string" ? raw.status.toLowerCase() : "";
  if (!SEVERITIES.has(severity) || !STATUSES.has(status)) return null;
  const title = cleanText(raw.title, 180);
  if (!title) return null;
  const { path, line } = parsePathAndLine(raw.path ?? "", raw.line);
  const dimension = cleanText(raw.dimension ?? "", 40) || "review";
  const introducedRound = Number.isSafeInteger(raw.introducedRound) && raw.introducedRound > 0 ? raw.introducedRound : 1;
  const out = { id: raw.id, severity, status, path, title, dimension, introducedRound };
  if (line !== undefined) out.line = line;
  if (Number.isSafeInteger(raw.resolvedRound) && raw.resolvedRound > 0) out.resolvedRound = raw.resolvedRound;
  if (Number.isSafeInteger(raw.dismissedRound) && raw.dismissedRound > 0) out.dismissedRound = raw.dismissedRound;
  if (typeof raw.dismissReason === "string" && cleanText(raw.dismissReason, 120)) {
    out.dismissReason = cleanText(raw.dismissReason, 120);
  }
  return out;
}

function validateLedger(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.v !== LEDGER_VERSION) return null;
  if (!Number.isSafeInteger(raw.round) || raw.round < 1 || raw.round > 1000) return null;
  if (raw.mode !== "full" && raw.mode !== "followup") return null;
  if (typeof raw.reviewedSha !== "string" || !SHA_RE.test(raw.reviewedSha)) return null;
  if (typeof raw.baseSha !== "string" || !SHA_RE.test(raw.baseSha)) return null;
  if (typeof raw.baselineComplete !== "boolean") return null;
  if (!Number.isSafeInteger(raw.nextFindingId) || raw.nextFindingId < 1 || raw.nextFindingId > 9999) return null;
  if (!raw.files || typeof raw.files !== "object" || Array.isArray(raw.files)) return null;

  const files = Object.create(null);
  let count = 0;
  for (const [key, entry] of Object.entries(raw.files)) {
    if (count >= MAX_LEDGER_FILES) break;
    if (FORBIDDEN_KEYS.has(key) || !isSafeRepoPath(key)) continue;
    if (!entry || typeof entry !== "object" || typeof entry.blob !== "string" || !/^(?:del:)?[a-f0-9]{8,12}$/.test(entry.blob)) {
      continue;
    }
    files[key] = { blob: entry.blob, read: Boolean(entry.read) };
    count++;
  }

  const findings = [];
  const seenIds = new Set();
  if (Array.isArray(raw.findings)) {
    for (const item of raw.findings) {
      if (findings.length >= MAX_LEDGER_FINDINGS) break;
      const valid = validateFinding(item);
      if (!valid || seenIds.has(valid.id)) continue;
      seenIds.add(valid.id);
      findings.push(valid);
    }
  }

  return {
    v: LEDGER_VERSION,
    round: raw.round,
    mode: raw.mode,
    reviewedSha: raw.reviewedSha,
    baseSha: raw.baseSha,
    baselineComplete: raw.baselineComplete,
    nextFindingId: raw.nextFindingId,
    files,
    findings,
  };
}

function parseLedger(body) {
  if (typeof body !== "string" || !body.includes("pi-review-ledger:v1")) return null;
  let lastMatch = null;
  for (const match of body.matchAll(LEDGER_RE)) lastMatch = match[1];
  if (!lastMatch || !lastMatch.startsWith("z:")) return null;
  try {
    const compressed = Buffer.from(lastMatch.slice(2), "base64url");
    const json = inflateRawSync(compressed, { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString("utf8");
    return validateLedger(JSON.parse(json));
  } catch {
    return null;
  }
}

function encodeLedger(valid) {
  const buf = Buffer.from(JSON.stringify(valid), "utf8");
  const encoded = "z:" + deflateRawSync(buf, { level: 9 }).toString("base64url");
  return { bufLen: buf.length, encoded };
}

function serializeLedger(ledger) {
  const valid = validateLedger(ledger);
  if (!valid) throw new Error("Cannot serialize invalid review ledger");
  let result = encodeLedger(valid);
  if (result.bufLen > MAX_DECOMPRESSED_BYTES || result.encoded.length > MAX_ENCODED_PAYLOAD) {
    // Trim lowest-priority entries (resolved findings, then tail files) so serialization ALWAYS round-trips under parseLedger limits.
    const trimmed = { ...valid, files: Object.assign(Object.create(null), valid.files), findings: [...valid.findings] };
    while ((result.bufLen > MAX_DECOMPRESSED_BYTES || result.encoded.length > MAX_ENCODED_PAYLOAD) &&
           trimmed.findings.some((item) => item.status === "resolved")) {
      const idx = trimmed.findings.findIndex((item) => item.status === "resolved");
      trimmed.findings.splice(idx, 1);
      result = encodeLedger(trimmed);
    }
    const keys = Object.keys(trimmed.files);
    while ((result.bufLen > MAX_DECOMPRESSED_BYTES || result.encoded.length > MAX_ENCODED_PAYLOAD) && keys.length > 0) {
      delete trimmed.files[keys.pop()];
      result = encodeLedger(trimmed);
    }
    if (result.bufLen > MAX_DECOMPRESSED_BYTES || result.encoded.length > MAX_ENCODED_PAYLOAD) {
      throw new Error("Review ledger exceeds maximum serialized size");
    }
  }
  return `<!-- pi-review-ledger:v1 ${result.encoded} -->`;
}

function loadLatestLedger(comments, excludeSha = null) {
  if (!Array.isArray(comments)) return null;
  for (let index = comments.length - 1; index >= 0; index--) {
    const comment = comments[index];
    if (comment?.user?.id !== BOT_USER_ID || typeof comment.body !== "string") continue;
    const ledger = parseLedger(comment.body);
    if (!ledger) continue;
    if (excludeSha && ledger.reviewedSha === excludeSha) continue;
    return { ledger, commentIndex: index, commentId: comment.id };
  }
  return null;
}

const FULL_REVIEW_RE = /(?:^|\s)@pi[\s\p{P}]+full[- ]review(?![\p{L}\p{M}\p{N}_-])/iu;
const DISMISS_RE = /(?:^|\s)@pi[\s\p{P}]+dismiss\s+(F-\d{1,4}(?:\s*[,，]\s*F-\d{1,4})*)(?:[\s:：-]+([^\r\n]{1,120}))?/giu;

function stripQuotedAndCode(text) {
  return text
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gm, "")
    .replace(/^ {0,3}>.*$/gm, "");
}

function findDirectiveCandidates(comments, afterIndex = -1) {
  const candidates = [];
  if (!Array.isArray(comments)) return candidates;
  for (let index = Math.max(0, afterIndex + 1); index < comments.length; index++) {
    const comment = comments[index];
    const body = comment?.body;
    const login = comment?.user?.login;
    if (comment?.user?.type !== "User" || typeof login !== "string" || !login || typeof body !== "string") continue;
    const activeBody = stripQuotedAndCode(body);
    const forceFull = FULL_REVIEW_RE.test(activeBody);
    const dismissals = [];
    for (const match of activeBody.matchAll(DISMISS_RE)) {
      const reason = cleanText(match[2] ?? "", 120);
      for (const rawId of match[1].split(/[,，]/)) {
        const id = rawId.trim().toUpperCase();
        if (FINDING_ID_RE.test(id)) dismissals.push({ id, reason });
      }
    }
    if (forceFull || dismissals.length) candidates.push({ login, forceFull, dismissals });
  }
  return candidates;
}

async function resolveDirectives(api, comments, afterIndex = -1) {
  const candidates = findDirectiveCandidates(comments, afterIndex);
  const dismissed = new Map();
  let forceFull = false;
  if (!candidates.length) return { forceFull, dismissed };
  const check = api?.github?.rest?.repos?.getCollaboratorPermissionLevel;
  if (typeof check !== "function") return { forceFull, dismissed };

  const authorized = new Map();
  for (const item of candidates) {
    const key = item.login.toLowerCase();
    if (!authorized.has(key)) {
      try {
        const { data } = await check({ ...api.context.repo, username: item.login });
        authorized.set(key, ["admin", "write"].includes(data?.permission));
      } catch {
        api?.core?.warning?.(`Could not verify collaborator permission for ${item.login}; ignoring review directive.`);
        authorized.set(key, false);
      }
    }
    if (!authorized.get(key)) continue;
    if (item.forceFull) forceFull = true;
    for (const entry of item.dismissals) dismissed.set(entry.id, entry.reason);
  }
  return { forceFull, dismissed };
}

function computeDelta(files, baseSha, priorLedger) {
  const currentFingerprints = Object.create(null);
  const deltaFiles = [];
  const unchangedFiles = [];
  const unreviewedFiles = [];
  const priorFiles = priorLedger?.files ?? null;

  for (const file of files) {
    if (FORBIDDEN_KEYS.has(file.filename) || !isSafeRepoPath(file.filename)) continue;
    const blob = fileFingerprint(file);
    currentFingerprints[file.filename] = blob;
    const prior = priorFiles && Object.hasOwn(priorFiles, file.filename) ? priorFiles[file.filename] : null;
    if (!prior || prior.blob !== blob) {
      deltaFiles.push(file);
    } else {
      unchangedFiles.push(file);
      if (!prior.read) unreviewedFiles.push(file);
    }
  }

  const removedFiles = [];
  if (priorFiles) {
    for (const path of Object.keys(priorFiles)) {
      if (!Object.hasOwn(currentFingerprints, path)) removedFiles.push(path);
    }
  }

  const baseChanged = Boolean(priorLedger && priorLedger.baseSha !== baseSha);
  return { currentFingerprints, deltaFiles, unchangedFiles, unreviewedFiles, removedFiles, baseChanged };
}

function decideReviewMode({ files, ledger, forceFull, delta }) {
  if (!ledger) return { mode: "full", reason: "initial", round: 1 };
  const round = ledger.round + 1;
  if (forceFull) return { mode: "full", reason: "requested", round };
  if (!ledger.baselineComplete) return { mode: "full", reason: "incomplete_baseline", round };
  const total = Math.max(1, files.length);
  const ratio = delta.deltaFiles.length / total;
  if (delta.deltaFiles.length > FOLLOWUP_MAX_DELTA_FILES && ratio >= FOLLOWUP_MAX_DELTA_RATIO) {
    return { mode: "full", reason: "large_rewrite", round };
  }
  return { mode: "followup", reason: "incremental", round };
}

function extractControlBlock(text, tag) {
  if (typeof text !== "string" || !CONTROL_TAGS.includes(tag)) return null;
  const re = new RegExp("^ {0,3}```" + tag + "[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n {0,3}```[ \\t]*$", "gim");
  let last = null;
  for (const match of text.matchAll(re)) last = match[1];
  if (!last) return null;
  try {
    return JSON.parse(last.trim());
  } catch {
    return null;
  }
}

function stripControlBlocks(text) {
  if (typeof text !== "string") return "";
  const closed = new RegExp("(?:^|\\r?\\n) {0,3}```(?:" + CONTROL_TAGS.join("|") + ")[ \\t]*\\r?\\n[\\s\\S]*?\\r?\\n {0,3}```[ \\t]*(?=\\r?\\n|$)", "gi");
  const trailingOpen = new RegExp("(?:^|\\r?\\n) {0,3}```(?:" + CONTROL_TAGS.join("|") + ")[ \\t]*\\r?\\n[\\s\\S]*$", "i");
  return text.replace(closed, "\n\n").replace(trailingOpen, "").replace(/\n{3,}/g, "\n\n").trim();
}

function sanitizeRawCandidate(item, defaultDimension) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const severity = typeof item.severity === "string" ? item.severity.toLowerCase() : "";
  if (!SEVERITIES.has(severity)) return null;
  const title = cleanText(item.title ?? item.summary ?? "", 180);
  if (!title) return null;
  const { path, line } = parsePathAndLine(item.path ?? "", item.line);
  const dimension = cleanText(item.dimension ?? defaultDimension ?? "", 40) || "review";
  return { severity, path, line, title, dimension };
}

function nextIdLabel(num) {
  return `F-${String(num).padStart(2, "0")}`;
}

function allocateFindingId(nextId, findings) {
  const used = new Set(findings.map((item) => item.id));
  let candidate = nextId;
  for (let attempt = 0; attempt < 9999; attempt++) {
    if (candidate > 9999) candidate = 1;
    const label = nextIdLabel(candidate);
    if (!used.has(label)) return { id: label, nextId: candidate < 9999 ? candidate + 1 : 1 };
    candidate++;
  }
  return null;
}

function evictResolvedIfFull(findings) {
  if (findings.length < MAX_LEDGER_FINDINGS) return true;
  const resolvedIdx = findings.findIndex((item) => item.status === "resolved");
  if (resolvedIdx >= 0) {
    findings.splice(resolvedIdx, 1);
    return true;
  }
  const dismissedIdx = findings.findIndex((item) => item.status === "dismissed");
  if (dismissedIdx >= 0) {
    findings.splice(dismissedIdx, 1);
    return true;
  }
  return false;
}

function reconcileLedger({
  priorLedger,
  plan,
  stageItems,
  summaryText,
  dismissed,
  failedStages,
}) {
  const failedSet = new Set(failedStages ?? []);
  const readNow = new Set();
  for (const item of stageItems) {
    if (!item?.completed || !Array.isArray(item.readPaths)) continue;
    for (const path of item.readPaths) {
      if (isSafeRepoPath(path)) readNow.add(path);
    }
  }

  const deltaFailed = plan.mode === "followup" && (
    failedSet.has("delta") ||
    (plan.stageScopes?.docs?.kind === "docs-delta" && failedSet.has("docs")) ||
    (plan.stages ?? []).some((st) => st.startsWith("shard-") && failedSet.has(st))
  );

  const files = Object.create(null);
  const unchangedReadSet = new Set();
  const deltaPathSet = new Set(plan.deltaPaths ?? []);
  const priorFiles = priorLedger?.files ?? null;

  let fileCount = 0;
  for (const [path, blob] of Object.entries(plan.currentFingerprints ?? {})) {
    if (fileCount >= MAX_LEDGER_FILES) break;
    if (FORBIDDEN_KEYS.has(path) || !isSafeRepoPath(path)) continue;
    const prior = priorFiles && Object.hasOwn(priorFiles, path) ? priorFiles[path] : null;
    const sameBlob = Boolean(prior && prior.blob === blob);
    // If the delta-owning stage failed in followup mode, do not advance unread delta files' blob so the next push retries them.
    if (deltaFailed && deltaPathSet.has(path) && !readNow.has(path)) {
      if (prior) {
        files[path] = { blob: prior.blob, read: Boolean(prior.read) };
        fileCount++;
      }
      continue;
    }
    const wasRead = sameBlob ? Boolean(prior.read) : false;
    if (sameBlob && wasRead) unchangedReadSet.add(path);
    files[path] = { blob, read: wasRead || readNow.has(path) };
    fileCount++;
  }

  // Clone prior findings and apply maintainer dismissals first.
  const findings = (priorLedger?.findings ?? []).map((item) => ({ ...item }));
  const byId = new Map(findings.map((item) => [item.id, item]));
  const dismissMap = dismissed instanceof Map ? dismissed : new Map(Object.entries(dismissed ?? {}));
  for (const [id, reason] of dismissMap) {
    const target = byId.get(id);
    if (!target || target.status === "dismissed") continue;
    target.status = "dismissed";
    target.dismissedRound = plan.round;
    if (reason) target.dismissReason = cleanText(reason, 120);
  }

  const verifyPlanned = (plan.stages ?? []).includes("verify");
  const verifyItem = stageItems.find((item) => item.stage === "verify" && item.completed);
  const verifyCompleted = Boolean(verifyPlanned && verifyItem);
  const summaryDelta = extractControlBlock(summaryText, "pi-ledger-delta");

  // 1. Only a completed tool-backed `verify` stage may resolve prior tracked findings.
  //    `verify`'s own `pi-verifications` block is authoritative; tool-free summary cannot override a still_open/regressed verdict.
  if (verifyCompleted) {
    const verifyRaw = extractControlBlock(verifyItem.text, "pi-verifications");
    const verifyVerdicts = new Map();
    if (Array.isArray(verifyRaw)) {
      for (const entry of verifyRaw) {
        if (!entry || typeof entry !== "object" || typeof entry.id !== "string") continue;
        const verdict = typeof entry.status === "string" ? entry.status.toLowerCase() : "";
        if (verdict === "resolved" || verdict === "still_open" || verdict === "regressed" || verdict === "open") {
          verifyVerdicts.set(entry.id, verdict);
        }
      }
    }

    const applyVerdict = (id, verdict) => {
      const target = byId.get(id);
      if (!target || target.status === "dismissed") return;
      if (verdict === "resolved") {
        target.status = "resolved";
        target.resolvedRound = plan.round;
      } else if (verdict === "open" || verdict === "still_open" || verdict === "regressed") {
        target.status = "open";
        delete target.resolvedRound;
      }
    };

    if (Array.isArray(verifyRaw)) {
      for (const [id, verdict] of verifyVerdicts) applyVerdict(id, verdict);
    } else if (summaryDelta && Array.isArray(summaryDelta.updates)) {
      // Fallback only when verify succeeded with prose but omitted the fenced block.
      for (const entry of summaryDelta.updates) {
        if (!entry || typeof entry !== "object" || typeof entry.id !== "string") continue;
        applyVerdict(entry.id, typeof entry.status === "string" ? entry.status.toLowerCase() : "");
      }
    }
  }

  // 2. Collect candidate new findings from summary delta, falling back to stage pi-findings blocks.
  const rawNew = [];
  if (summaryDelta && Array.isArray(summaryDelta.newFindings)) {
    for (const item of summaryDelta.newFindings) {
      const clean = sanitizeRawCandidate(item, item?.dimension);
      if (clean) rawNew.push(clean);
    }
  } else {
    for (const item of stageItems) {
      if (!item?.completed || item.stage === "verify") continue;
      const list = extractControlBlock(item.text, "pi-findings");
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const clean = sanitizeRawCandidate(entry, item.stage);
        if (clean) rawNew.push(clean);
      }
    }
  }

  // Prioritize high findings ahead of medium findings so budget/capacity limits never drop high defects.
  rawNew.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));

  let nextId = Math.min(
    9999,
    Math.max(
      priorLedger?.nextFindingId ?? 1,
      ...findings.map((item) => Number(item.id.slice(2)) + 1),
    ),
  );
  const activeKeys = new Set(
    findings.filter((item) => item.status === "open" || item.status === "dismissed")
      .map((item) => findingKey(item.path, item.title)),
  );

  for (const candidate of rawNew) {
    // Low severity findings are advisory prose only; never turn them into persistent blockers.
    if (candidate.severity === "low") continue;
    // Convergence policy in followup mode:
    // - unchanged already-read files only escalate on high severity
    // - pathless findings in followup mode only escalate on high severity (prevents bypassing path checks)
    if (plan.mode === "followup" && candidate.severity !== "high") {
      if (!candidate.path) continue;
      if (unchangedReadSet.has(candidate.path) && !deltaPathSet.has(candidate.path)) continue;
    }
    const key = findingKey(candidate.path, candidate.title);
    if (activeKeys.has(key)) continue;
    if (!evictResolvedIfFull(findings)) break;
    const allocated = allocateFindingId(nextId, findings);
    if (!allocated) break;
    nextId = allocated.nextId;
    activeKeys.add(key);
    const created = {
      id: allocated.id,
      severity: candidate.severity,
      status: "open",
      path: candidate.path,
      title: candidate.title,
      dimension: candidate.dimension,
      introducedRound: plan.round,
    };
    if (candidate.line !== undefined) created.line = candidate.line;
    findings.push(created);
  }

  const codeStages = (plan.stages ?? []).filter((stage) => stage !== "docs");
  const allCodeDone = codeStages.length
    ? codeStages.every((stage) => !failedSet.has(stage))
    : failedSet.size === 0;
  const baselineComplete = plan.mode === "full"
    ? allCodeDone
    : Boolean(priorLedger?.baselineComplete);

  return {
    v: LEDGER_VERSION,
    round: plan.round,
    mode: plan.mode,
    reviewedSha: plan.headSha,
    baseSha: plan.baseSha,
    baselineComplete,
    nextFindingId: nextId,
    files,
    findings,
  };
}

function ledgerStats(ledger) {
  const paths = Object.keys(ledger?.files ?? {});
  const readCount = paths.filter((path) => ledger.files[path]?.read).length;
  const openCount = (ledger?.findings ?? []).filter((item) => item.status === "open").length;
  const resolvedCount = (ledger?.findings ?? []).filter((item) => item.status === "resolved").length;
  const dismissedCount = (ledger?.findings ?? []).filter((item) => item.status === "dismissed").length;
  return { totalFiles: paths.length, readCount, openCount, resolvedCount, dismissedCount };
}

module.exports = {
  BOT_USER_ID,
  LEDGER_VERSION,
  MAX_LEDGER_FILES,
  MAX_LEDGER_FINDINGS,
  FOLLOWUP_MAX_DELTA_FILES,
  FOLLOWUP_MAX_DELTA_RATIO,
  isSafeRepoPath,
  parsePathAndLine,
  fileFingerprint,
  parseLedger,
  serializeLedger,
  loadLatestLedger,
  findDirectiveCandidates,
  resolveDirectives,
  computeDelta,
  decideReviewMode,
  extractControlBlock,
  stripControlBlocks,
  reconcileLedger,
  ledgerStats,
};
