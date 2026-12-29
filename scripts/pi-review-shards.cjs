const SHARD_CODE_THRESHOLD = 30;
const MAX_FILES_PER_SHARD = 35;
const MAX_CODE_SHARDS = 6;
const MAX_UNREVIEWED_CATCHUP = 12;

// Only prose/markdown documentation files route to the docs stage; executable scripts under docs/ remain code.
const DOC_PATH_RE = /^(?:README[^/]*\.md$|AGENTS\.md$|CLAUDE\.md$|CHANGELOG[^/]*\.md$|\.github\/PULL_REQUEST_TEMPLATE\.md$|docs\/.+\.(?:md|mdx|txt)$)|\.md$/i;

const DOMAIN_RULES = [
  {
    id: "host-core",
    label: "Rust host-core",
    labelZh: "Rust 宿主核心",
    test: (name) => name.startsWith("crates/host-core/"),
    focus: "Rust host-core persistence, migrations, SQLite transactions, RPC contracts, config sync, and permission boundaries.",
  },
  {
    id: "agent-runtime",
    label: "Agent runtime",
    labelZh: "Agent 运行时",
    test: (name) => name.startsWith("packages/agent-runtime/"),
    focus: "Agent execution flow, mode/tool policies, cancellation, retries, subagents, and script/codemode isolation.",
  },
  {
    id: "electron",
    label: "Electron main",
    labelZh: "Electron 主进程",
    test: (name) => name.startsWith("apps/desktop/electron/"),
    focus: "Electron main orchestrator, IPC preload boundary, host tool dispatch, plugin/MCP bindings, and lifecycle cleanup.",
  },
  {
    id: "renderer",
    label: "Desktop renderer",
    labelZh: "桌面渲染层",
    test: (name) => name.startsWith("apps/desktop/src/") || name.startsWith("apps/desktop/test/"),
    focus: "React UI components, Zustand stores, interaction races, error recovery, accessibility, and i18n coverage.",
  },
  {
    id: "contracts",
    label: "Shared contracts",
    labelZh: "共享契约与 SDK",
    test: (name) => /^packages\/(?:shared|plugin-sdk|plugin-devkit|host-runtime|racp|i18n)\//.test(name),
    focus: "Cross-boundary schemas, IPC/RPC contracts, plugin SDK backward compatibility, and shared localization keys.",
  },
  {
    id: "scripts",
    label: "CI and scripts",
    labelZh: "CI 与脚本",
    test: (name) => name.startsWith("scripts/") || name.startsWith(".github/"),
    focus: "CI workflows, E2E scripts, build tooling, permission boundaries, and untrusted input handling.",
  },
];

const FALLBACK_DOMAIN = {
  id: "other",
  label: "Other code",
  labelZh: "其他代码",
  focus: "Changed source files, callers, error handling, backward compatibility, and security boundaries.",
};

function isDocPath(filename) {
  return typeof filename === "string" && DOC_PATH_RE.test(filename);
}

function classifyDomain(filename) {
  for (const rule of DOMAIN_RULES) {
    if (rule.test(filename)) return rule;
  }
  return FALLBACK_DOMAIN;
}

function subGroupKey(filename) {
  const parts = filename.split("/");
  if (parts.length >= 4) return parts.slice(0, 4).join("/");
  if (parts.length >= 3) return parts.slice(0, 3).join("/");
  return parts[0] ?? "root";
}

function splitBucket(bucket) {
  if (bucket.files.length <= MAX_FILES_PER_SHARD) {
    return [{
      id: `shard-${bucket.domain.id}`,
      domainId: bucket.domain.id,
      label: bucket.domain.label,
      labelZh: bucket.domain.labelZh,
      focus: bucket.domain.focus,
      files: bucket.files,
    }];
  }
  const byGroup = new Map();
  for (const file of bucket.files) {
    const key = subGroupKey(file.filename);
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(file);
  }
  const groups = [...byGroup.values()].sort((a, b) => b.length - a.length);
  const parts = [];
  for (const group of groups) {
    let placed = false;
    for (const part of parts) {
      if (part.length + group.length <= MAX_FILES_PER_SHARD) {
        part.push(...group);
        placed = true;
        break;
      }
    }
    if (!placed) {
      for (let offset = 0; offset < group.length; offset += MAX_FILES_PER_SHARD) {
        parts.push(group.slice(offset, offset + MAX_FILES_PER_SHARD));
      }
    }
  }
  return parts.map((files, index) => ({
    id: `shard-${bucket.domain.id}-${index + 1}`,
    domainId: bucket.domain.id,
    label: `${bucket.domain.label} (${index + 1}/${parts.length})`,
    labelZh: `${bucket.domain.labelZh} (${index + 1}/${parts.length})`,
    focus: bucket.domain.focus,
    files,
  }));
}

function shardLines(files) {
  return files.reduce((sum, file) => sum + (file.changes ?? 0), 0);
}

function shardWeight(shard) {
  return shard.files.length * 100 + shardLines(shard.files);
}

function buildCodeShards(codeFiles, maxShards = MAX_CODE_SHARDS) {
  const buckets = new Map();
  for (const file of codeFiles) {
    const domain = classifyDomain(file.filename);
    if (!buckets.has(domain.id)) buckets.set(domain.id, { domain, files: [] });
    buckets.get(domain.id).files.push(file);
  }

  let shards = [];
  for (const bucket of buckets.values()) {
    shards.push(...splitBucket(bucket));
  }

  // Cap total code shards by merging the two shards with the smallest combined weight
  // (files + line changes), keeping heavy E2E/test shards from crowding out production domains.
  while (shards.length > maxShards) {
    shards.sort((a, b) => shardWeight(a) - shardWeight(b));
    const a = shards.shift();
    const b = shards.shift();
    // Prefer a concrete domain ID over the generic "other" bucket, otherwise keep the heavier shard's ID.
    const primary = a.domainId === "other" && b.domainId !== "other" ? b :
      b.domainId === "other" && a.domainId !== "other" ? a :
      shardWeight(b) >= shardWeight(a) ? b : a;
    const secondary = primary === a ? b : a;
    const sameDomain = primary.domainId === secondary.domainId;
    const focus = sameDomain || primary.focus.includes(secondary.focus)
      ? primary.focus
      : `${primary.focus} Also cover: ${secondary.focus}`;
    shards.push({
      id: sameDomain ? `shard-${primary.domainId}` : primary.id,
      domainId: primary.domainId,
      label: sameDomain ? primary.label : `${primary.label} + ${secondary.label}`,
      labelZh: sameDomain ? primary.labelZh : `${primary.labelZh} + ${secondary.labelZh}`,
      focus,
      files: [...primary.files, ...secondary.files],
    });
  }

  // Ensure deterministic order and unique IDs.
  shards.sort((a, b) => a.id.localeCompare(b.id));
  const used = new Set();
  return shards.map((shard) => {
    let id = shard.id;
    let suffix = 2;
    while (used.has(id)) id = `${shard.id}-${suffix++}`;
    used.add(id);
    return { ...shard, id };
  });
}

function buildVerifyScope(open, deltaFiles) {
  const verifyNames = new Set(deltaFiles.map((file) => file.filename));
  for (const finding of open) {
    if (finding.path) verifyNames.add(finding.path);
  }
  return {
    kind: "verify",
    label: "verify",
    labelZh: "历史问题验收",
    focus: "Verify whether each prior open finding is resolved, still open, or regressed on the current head.",
    filenames: [...verifyNames],
  };
}

function planStages({ mode, files, delta, openFindings, baseChanged }) {
  const stageScopes = Object.create(null);
  const open = openFindings ?? [];
  const deltaFiles = delta?.deltaFiles ?? [];
  const removedFiles = delta?.removedFiles ?? [];
  const unreviewedFiles = delta?.unreviewedFiles ?? [];

  if (mode === "full") {
    const codeFiles = files.filter((file) => !isDocPath(file.filename));
    const docFiles = files.filter((file) => isDocPath(file.filename));

    if (codeFiles.length <= SHARD_CODE_THRESHOLD) {
      const stages = ["correctness", "security", "data", "docs"];
      if (open.length > 0) {
        stages.unshift("verify");
        stageScopes.verify = buildVerifyScope(open, deltaFiles);
      }
      return { stages, stageScopes, sharded: false };
    }

    const shards = buildCodeShards(codeFiles);
    const stages = [];
    if (open.length > 0) {
      stages.push("verify");
      stageScopes.verify = buildVerifyScope(open, deltaFiles);
    }
    for (const shard of shards) {
      stages.push(shard.id);
      stageScopes[shard.id] = {
        kind: "shard",
        label: shard.label,
        labelZh: shard.labelZh,
        focus: shard.focus,
        filenames: shard.files.map((file) => file.filename),
      };
    }
    stages.push("docs");
    stageScopes.docs = {
      kind: "docs",
      label: "docs",
      labelZh: "文档",
      focus: "Documentation, specs, ADR, E2E scenarios, and UI evidence alignment.",
      filenames: docFiles.map((file) => file.filename),
    };
    return { stages, stageScopes, sharded: true };
  }

  // mode === "followup"
  const stages = [];
  if (open.length > 0) {
    stages.push("verify");
    stageScopes.verify = buildVerifyScope(open, deltaFiles);
  }

  const deltaAllDocs = deltaFiles.length > 0 && removedFiles.length === 0 &&
    deltaFiles.every((file) => isDocPath(file.filename));
  const deltaCodeFiles = deltaFiles.filter((file) => !isDocPath(file.filename));
  const deltaDocFiles = deltaFiles.filter((file) => isDocPath(file.filename));

  if (deltaAllDocs) {
    stages.push("docs");
    stageScopes.docs = {
      kind: "docs-delta",
      label: "docs",
      labelZh: "文档增量",
      focus: "Review only the newly updated documentation, specs, ADR, and E2E files in this push.",
      filenames: deltaFiles.map((file) => file.filename),
    };
    return { stages, stageScopes, sharded: false };
  }

  // Large follow-up delta (> 30 code files, e.g., multi-commit integration push): shard the delta code files so every file keeps in-prompt patch coverage.
  if (deltaCodeFiles.length > SHARD_CODE_THRESHOLD) {
    const shards = buildCodeShards(deltaCodeFiles, 4);
    for (const shard of shards) {
      stages.push(shard.id);
      stageScopes[shard.id] = {
        kind: "shard-delta",
        label: shard.label,
        labelZh: shard.labelZh,
        focus: `${shard.focus} Focus on newly changed delta files and their direct callers.`,
        filenames: shard.files.map((file) => file.filename),
        deltaFilenames: shard.files.map((file) => file.filename),
      };
    }
    if (deltaDocFiles.length > 0) {
      stages.push("docs");
      stageScopes.docs = {
        kind: "docs-delta",
        label: "docs",
        labelZh: "文档增量",
        focus: "Review only the newly updated documentation, specs, ADR, and E2E files in this push.",
        filenames: deltaDocFiles.map((file) => file.filename),
      };
    }
    return { stages, stageScopes, sharded: true };
  }

  if (deltaFiles.length > 0 || removedFiles.length > 0 || baseChanged || stages.length === 0) {
    const catchup = deltaFiles.length <= 10 ? unreviewedFiles.slice(0, MAX_UNREVIEWED_CATCHUP) : [];
    const deltaNames = [...deltaFiles.map((file) => file.filename), ...catchup.map((file) => file.filename)];
    stages.push("delta");
    stageScopes.delta = {
      kind: "delta",
      label: "delta",
      labelZh: "增量变更审阅",
      focus: "Review newly modified PR files and their direct callers/callees for regressions introduced since the prior review.",
      filenames: [...new Set(deltaNames)],
      deltaFilenames: deltaFiles.map((file) => file.filename),
      catchupFilenames: catchup.map((file) => file.filename),
    };
  }

  return { stages, stageScopes, sharded: false };
}

module.exports = {
  SHARD_CODE_THRESHOLD,
  MAX_FILES_PER_SHARD,
  MAX_CODE_SHARDS,
  isDocPath,
  classifyDomain,
  buildCodeShards,
  planStages,
};
