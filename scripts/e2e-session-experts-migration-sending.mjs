#!/usr/bin/env node
/**
 * Real-Machine Electron E2E: Comprehensive Schema v40 -> v41 Epoch 2 Migration,
 * Post-Migration Sending, Multi-Plugin/Multi-Version 4-Tier Sending Matrix, and
 * Post-Version-Update & Plugin Lifecycle (Smooth Upgrade, Selective Middle-Version
 * Removal, Expert Removal, and Full Uninstall/Reinstall Recovery).
 *
 * Launches real built Electron Desktop + real Rust `pi-desktop-host-core` +
 * isolated Plugin Host Utility Processes for 3 concurrent plugins
 * (`example.rust-auditor`, `example.release-guard`, `example.sec-ops`) +
 * real Node Agent Runtime Sidecar + real SQLite + real Renderer DOM over CDP.
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Host } from "./e2e/host.mjs";
import {
  copyCompanionExamplePlugins,
  countStartedDelegations,
  createChecker,
  createE2EHarness,
  createSecOpsPluginFixture,
  getSession,
  hasSettledParent,
  ipcInvoke,
  RUST_AUDITOR_SKILLS,
  SEC_OPS_SKILLS,
  SEC_OPS_TOOLS,
  seedComprehensiveV40Fixture,
  seedGlobalSubagents,
  readJsonIfExistsOrSessionKv,
  seedRichWorkspaces,
  sleep,
  sqliteExec,
  sqliteJson,
  startConfigurableStub,
  textOf,
  waitForIdle,
  waitForTurnRelease,
} from "./e2e/session-experts-fixtures.mjs";
import { TOOLS } from "./e2e/session-experts-stub.mjs";

// A seeded v40 database runs the v40 -> v41 Epoch 2 step and then every later
// migration, so assert the current Rust schema version instead of v41.
const SCHEMA_VERSION = readFileSync(new URL("../crates/host-core/src/db.rs", import.meta.url), "utf8")
  .match(/pub const SCHEMA_VERSION: i64 = (\d+);/)?.[1];

function normalizeExpertSkillId(id) {
  return String(id).replace(/^expert:([^/:]+)\/([^/:]+)\//, "expert:$1:$2:");
}

const SKILL_IDS = {
  rustUnsafeChecklist: normalizeExpertSkillId(RUST_AUDITOR_SKILLS.unsafeChecklist),
  secMainPolicy: normalizeExpertSkillId(SEC_OPS_SKILLS.mainPolicy),
  secScannerPlaybook: normalizeExpertSkillId(SEC_OPS_SKILLS.scannerPlaybook),
  secRemediatorGuide: normalizeExpertSkillId(SEC_OPS_SKILLS.remediatorGuide),
};

const SECRET_TOKENS = {
  mainPolicy: "MAIN-POLICY-SECRET-TOKEN",
  scannerPlaybook: "SCANNER-PLAYBOOK-SECRET-TOKEN",
  remediatorGuide: "REMEDIATOR-GUIDE-SECRET-TOKEN",
};

const FORBIDDEN_REMEDIATOR_BUILTINS = ["Read", "Write", "Edit", "Bash", "Glob", "Grep"];

function normalizePath(value) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/\\/g, "/").replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
}

function sqlEscape(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function normalizeCodemodeOutput(out) {
  return String(out ?? "").replace(/\\"/g, '"');
}

function messageText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
  }
  if (typeof msg.text === "string") return msg.text;
  if (Array.isArray(msg.blocks)) {
    return msg.blocks.map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n");
  }
  return JSON.stringify(msg.content ?? "");
}

function lastAssistantContent(messages) {
  const all = messages ?? [];
  // Prefer the parent conversation's final reply; background subagent rows
  // can be persisted after the TaskReport continuation completes.
  const msg =
    [...all].reverse().find((m) => m.role === "assistant" && !m.parentToolCallId) ??
    [...all].reverse().find((m) => m.role === "assistant");
  return typeof msg?.content === "string" ? msg.content : textOf(msg?.content);
}

function allMessagesText(messages) {
  return (messages ?? []).map(messageText).join("\n");
}

function readJsonIfExists(filePath) {
  return readJsonIfExistsOrSessionKv(filePath);
}

function readKvState(dataDir, sessionId) {
  return readJsonIfExists(join(dataDir, "session-experts", sessionId, "state", "kv.json"));
}

function readStateFile(dataDir, sessionId, fileName) {
  const filePath = join(dataDir, "session-experts", sessionId, "state", "files", fileName);
  if (!existsSync(filePath)) return null;
  return readFileSync(filePath, "utf8");
}

/**
 * Pair every assistant tool call in the active turn (after the root user prompt,
 * spanning same-turn `<expert-check-feedback>` revisions) with its tool output.
 */
function extractTurnToolCalls(messages) {
  const userIndices = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === "user") userIndices.push(i);
  }
  let rootIdx = -1;
  for (let i = userIndices.length - 1; i >= 0; i -= 1) {
    const txt = textOf(messages[userIndices[i]]?.content);
    if (
      txt.includes("<expert-check-feedback") ||
      txt.includes("[Expert ") ||
      txt.includes('Expert "') ||
      txt.includes("requires including")
    ) {
      continue;
    }
    rootIdx = userIndices[i];
    break;
  }
  const slice = rootIdx >= 0 ? messages.slice(rootIdx + 1) : messages;
  const byId = new Map();
  const ordered = [];
  for (const msg of slice) {
    if (msg?.role === "assistant" && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        const id = tc?.id ?? `anon_${ordered.length}`;
        let args = {};
        try {
          args = JSON.parse(tc?.function?.arguments || "{}");
        } catch {}
        const entry = {
          id,
          name: tc?.function?.name ?? "",
          args,
          output: null,
        };
        byId.set(id, entry);
        ordered.push(entry);
      }
    } else if (msg?.role === "tool") {
      const content = textOf(msg.content);
      const entry = byId.get(msg.tool_call_id);
      if (entry) {
        entry.output = content;
      } else {
        ordered.push({ id: msg.tool_call_id ?? "", name: "unknown", args: {}, output: content });
      }
    }
  }
  return ordered;
}

function countTaskReports(messages) {
  return (messages ?? []).filter(
    (m) => m?.role === "tool" && (m.toolName === "TaskReport" || String(m.content ?? "").includes("Automatically delivered report")),
  ).length;
}

function countReportedDelegations(messages) {
  let count = 0;
  for (const m of messages ?? []) {
    if (m?.role !== "tool") continue;
    if (m.toolName !== "TaskReport" && !String(m.content ?? "").includes("Automatically delivered report")) {
      continue;
    }
    const ids = m.toolArgs?.delegationIds;
    count += Array.isArray(ids) && ids.length > 0 ? ids.length : 1;
  }
  return count;
}

function hasTaskReport(messages) {
  return countTaskReports(messages) > 0;
}

function callMainToolOrSearch(info, toolCalls, toolName, args) {
  if (info.toolSet.has(toolName)) {
    return { call: toolName, args };
  }
  const alreadySearched = toolCalls.some(
    (c) => c.name === "ToolSearch" && String(c.args?.query ?? "").includes(toolName),
  );
  if (info.toolSet.has("ToolSearch") && !alreadySearched) {
    return { call: "ToolSearch", args: { query: toolName } };
  }
  return { call: toolName, args };
}

function delegateStep(toolCalls, { agent, task, description }) {
  const taskCall = toolCalls.find((c) => c.name === "Task" && c.args?.agent === agent);
  if (taskCall) return null;
  // Async scheduling: the Task call returns immediately and its report arrives
  // on an automatic continuation; never wait with the removed TaskWait tool.
  return { call: "Task", args: { agent, task, description } };
}

async function waitForExpertsCatalog(renderer, predicate, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastList = [];
  while (Date.now() < deadline) {
    try {
      const res = await ipcInvoke(renderer, "pi-desktop/experts/list", { projectPath: null });
      lastList = res?.data?.experts ?? [];
      if (predicate(lastList)) return lastList;
    } catch {}
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${label}; last catalog: ${JSON.stringify(lastList)}`);
}

async function resolveDefaultProviderModel(renderer) {
  const settingsRes = await ipcInvoke(renderer, "pi-desktop/settings/get");
  const settings = settingsRes?.data ?? {};
  let providerId = settings.defaultProviderId;
  let modelId = settings.defaultModelId;
  if (!providerId || !modelId) {
    const provRes = await ipcInvoke(renderer, "pi-desktop/providers/list");
    const first = (provRes?.data?.providers ?? [])[0];
    providerId = providerId || first?.id || "e2e-stub";
    modelId = modelId || first?.defaultModelId || first?.models?.[0]?.id || "stub-model";
  }
  return { providerId, modelId };
}

async function createSessionOrThrow(renderer, payload) {
  const res = await ipcInvoke(renderer, "pi-desktop/session/create", payload);
  if (!res?.ok || !res.data?.session?.id) {
    throw new Error(`pi-desktop/session/create failed: ${JSON.stringify(res)}`);
  }
  return res.data.session;
}

async function sendPromptAndWait(renderer, control, sessionId, content, timeoutMs = 60_000) {
  const beforeSession = await getSession(renderer, sessionId, 500).catch(() => null);
  const beforeMessages = beforeSession?.messages ?? [];
  const beforeCount = beforeMessages.length;
  const reportsBefore = countTaskReports(beforeMessages);
  const reportedBefore = countReportedDelegations(beforeMessages);
  const startedBefore = countStartedDelegations(beforeMessages);
  const beforeStatusRes = await ipcInvoke(renderer, "pi-desktop/agent/getStatus", sessionId).catch(() => null);
  const beforeStatus = beforeStatusRes?.data?.status ?? beforeStatusRes?.data;
  const previousTurnId = beforeStatus?.currentTurnId ?? null;
  // Sidecar flips `isRunning` to false slightly before Main's async `finishTurn`
  // completes `session.endTurn` in SQLite. Retry briefly on `AGENT_BUSY` while
  // the just-completed turn finishes settling.
  let res;
  const promptDeadline = Date.now() + Math.min(timeoutMs, 10_000);
  while (true) {
    res = await ipcInvoke(renderer, "pi-desktop/agent/prompt", { sessionId, content });
    const errCode = res?.error?.details?.errorCode ?? res?.error?.code;
    if (res?.ok || errCode !== "AGENT_BUSY" || Date.now() >= promptDeadline) break;
    await sleep(150);
  }
  if (!res?.ok) {
    throw new Error(`pi-desktop/agent/prompt failed for ${sessionId}: ${JSON.stringify(res)}`);
  }
  await control.waitForTurn(sessionId, timeoutMs, res?.data?.turnId, previousTurnId);
  await waitForTurnRelease(renderer, sessionId, timeoutMs);
  // The sidecar flips `isRunning` to false before Main's async persistence
  // outbox finishes writing `message_end` rows (including `Task` tool results
  // and the final assistant reply) to SQLite. Poll briefly until the turn's
  // terminal parent message has landed in the transcript.
  let messages = [];
  const flushDeadline = Date.now() + Math.min(timeoutMs, 5_000);
  while (Date.now() < flushDeadline) {
    const session = await getSession(renderer, sessionId, 500).catch(() => null);
    messages = session?.messages ?? (await control.messages(sessionId));
    if (hasSettledParent(messages.slice(beforeCount))) break;
    await sleep(100);
  }
  const startedDelta = countStartedDelegations(messages) - startedBefore;
  if (startedDelta <= 0) return { res, messages };
  // The initial turn only starts async subagents. Wait for all automatic
  // TaskReport deliveries (ready reports may be batched into one message or
  // delivered separately) and the final continuation turn's completed reply.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const session = await getSession(renderer, sessionId, 500).catch(() => null);
    const nextMessages = session?.messages ?? [];
    const statusRes = await ipcInvoke(renderer, "pi-desktop/agent/getStatus", sessionId).catch(() => null);
    const status = statusRes?.data?.status ?? statusRes?.data;
    const totalStartedDelta = Math.max(startedDelta, countStartedDelegations(nextMessages) - startedBefore);
    const reportedDelta = countReportedDelegations(nextMessages) - reportedBefore;
    if (
      countTaskReports(nextMessages) > reportsBefore &&
      reportedDelta >= totalStartedDelta &&
      status?.isRunning === false
    ) {
      const lastReport = nextMessages
        .map((m) => m?.role === "tool" && (m.toolName === "TaskReport" || String(m.content ?? "").includes("Automatically delivered report")))
        .lastIndexOf(true);
      if (
        lastReport >= 0 &&
        nextMessages
          .slice(lastReport + 1)
          .some((m) => m.role === "assistant" && m.status === "complete" && !m.parentToolCallId)
      ) {
        await waitForTurnRelease(renderer, sessionId, timeoutMs);
        return { res, messages: nextMessages };
      }
    }
    messages = nextMessages;
    await sleep(150);
  }
  throw new Error(
    `Subagent continuation did not finish for ${sessionId}: reports=${countTaskReports(messages)}, reportsBefore=${reportsBefore}, reported=${countReportedDelegations(messages) - reportedBefore}, started=${countStartedDelegations(messages) - startedBefore}, tail=${JSON.stringify(
      messages.slice(-8).map((m) => ({
        role: m.role,
        toolName: m.toolName,
        status: m.status,
        content: String(m.content ?? "").slice(0, 180),
      })),
    )}`,
  );
}

/**
 * Select a session in the real Renderer UI.
 * Expands collapsed project groups and pagination ("load more") buttons,
 * scrolls the target button to center before clicking, and falls back to
 * `window.__PI_DESKTOP__.selectSession` if the sidebar list has not hydrated yet.
 */
async function selectSessionInUI(renderer, sessionId, projectPath = null, waitSidebarMs = 6_000) {
  const targetKey = projectPath ? normalizePath(projectPath) : null;
  const deadline = Date.now() + waitSidebarMs;
  let clicked = false;

  while (Date.now() < deadline) {
    const result = await renderer.run(
      ({ id, key }) => {
        const norm = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
        if (key) {
          const section = [...document.querySelectorAll("section[data-sidebar-project-group]")].find(
            (el) => norm(el.getAttribute("data-sidebar-project-group")) === key,
          );
          if (section?.classList.contains("is-collapsed")) {
            const toggle = section.querySelector('button[data-action="toggle-project-collapse"]');
            if (toggle) {
              toggle.scrollIntoView({ block: "center" });
              toggle.click();
              return "expanded";
            }
          }
        }
        const row = document.querySelector(`[data-sidebar-session-row="${CSS.escape(id)}"]`);
        if (row) {
          const btn = row.querySelector("button.thread-item-main") ?? row.querySelector("button") ?? row;
          btn.scrollIntoView({ block: "center" });
          btn.click();
          return "clicked";
        }
        const loadMoreButtons = [...document.querySelectorAll("button.sidebar-load-more")];
        if (loadMoreButtons.length > 0) {
          for (const moreBtn of loadMoreButtons) {
            moreBtn.scrollIntoView({ block: "center" });
            moreBtn.click();
          }
          return "loaded-more";
        }
        return "missing";
      },
      { id: sessionId, key: targetKey },
    );
    if (result === "clicked") {
      clicked = true;
      break;
    }
    await sleep(200);
  }

  if (!clicked) {
    await renderer.run(async ({ id }) => {
      if (typeof window.__PI_DESKTOP__?.selectSession === "function") {
        await window.__PI_DESKTOP__.selectSession(id);
      }
    }, { id: sessionId });
  }
  await sleep(350);
}

/**
 * Upgrade `cargo-release` on disk in `rustPluginDir` from `1.0.0` to `2.0.0`
 * (dropping `1.0.0` so existing `cargo-release@1.0.0` sessions trigger smooth
 * single-version auto-upgrade) while leaving `rust-reviewer` v1/v2 intact.
 */
function upgradeCargoReleaseToV2OnDisk(rustPluginDir) {
  writeFileSync(
    join(rustPluginDir, "experts", "release-v2.mjs"),
    `export default {
  async onActivate(ctx) {
    await ctx.state.set("cargoReleaseVersion", ctx.version);
  },
  tools: {
    async cargo_crate_check(args, ctx) {
      const crateName = String(args?.crate ?? "alpha-rust-service");
      await ctx.state.set("lastCrateV2", crateName);
      return { engine: "cargo-release-v2-upgraded", version: ctx.version, crate: crateName, ready: true };
    },
  },
  checks: {
    async "cargo-release-gate"(input, ctx) {
      const text = input.candidate?.assistantText ?? "";
      if (!text.includes("CARGO-V2-OK")) {
        return { action: "revise", reason: "missing_cargo_v2_marker", message: "Include CARGO-V2-OK in release report." };
      }
      await ctx.state.set("lastVerifiedCargoVersion", ctx.version);
      return { action: "accept" };
    },
  },
};
`,
  );
  const manifestPath = join(rustPluginDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.version = "2.1.0";
  const cargoExpert = manifest.contributes.experts.find((e) => e.id === "cargo-release");
  cargoExpert.latest = "2.0.0";
  cargoExpert.versions = {
    "2.0.0": {
      entry: "experts/release-v2.mjs",
      promptFile: "experts/release/prompt.md",
      baseModes: { allowed: ["agent", "ptc"] },
      privateTools: [
        {
          name: "cargo_crate_check",
          description: "Inspect crate release metadata (v2 smooth upgrade).",
          risk: "low",
          schema: { type: "object", properties: { crate: { type: "string" } } },
        },
      ],
      roles: { main: { tools: ["cargo_crate_check"] } },
      checks: [{ id: "cargo-release-gate", appliesTo: ["delivery"], required: true, timeoutMs: 15000 }],
    },
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

/**
 * Remove `cargo-release` from `example.rust-auditor`'s manifest while keeping
 * sibling `rust-reviewer` (`1.0.0` + `2.0.0`) intact.
 */
function removeCargoReleaseFromRustManifest(rustPluginDir) {
  const manifestPath = join(rustPluginDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.version = "2.2.0";
  manifest.contributes.experts = manifest.contributes.experts.filter((e) => e.id !== "cargo-release");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

async function resyncDevPluginsViaHost(harness, pluginDirs) {
  const host = new Host(harness.hostBin, harness.dataDir, { env: harness.isolatedEnv() });
  await host.start();
  try {
    for (const dir of pluginDirs) {
      await host.call("plugins.loadDev", { path: dir });
    }
  } finally {
    await host.stop();
  }
}

async function installNonDevPluginViaHost(harness, pluginDir) {
  const host = new Host(harness.hostBin, harness.dataDir, { env: harness.isolatedEnv() });
  await host.start();
  try {
    return await host.call("plugins.installFromPath", { path: pluginDir, enable: true });
  } finally {
    await host.stop();
  }
}

async function main() {
  const { check, summary } = createChecker();
  const harness = createE2EHarness("pi-experts-migration-sending-");
  const { alpha, beta } = seedRichWorkspaces(harness.runRoot);
  const realAlpha = realpathSync(alpha);
  const realBeta = realpathSync(beta);
  const { rustPluginDir, guardPluginDir } = copyCompanionExamplePlugins(harness.root, harness.runRoot);
  const secOpsDir = join(harness.runRoot, "plugins", "expert-sec-ops");
  createSecOpsPluginFixture(secOpsDir);
  seedGlobalSubagents(harness.homeDir);

  const telemetry = [];

  const stub = await startConfigurableStub((info, { record }) => {
    const toolCalls = extractTurnToolCalls(info.messages);
    telemetry.push({
      seq: record.seq,
      prompt: info.prompt,
      directTools: [...info.directTools],
      systemPrompt: info.systemPrompt,
      revisionCount: info.revisionCount,
      toolCalls,
    });

    const p = info.prompt;

    // -------------------------------------------------------------------------
    // Preserved normal turn_queue item (in case it auto-drains on legacy-plan-pending)
    // -------------------------------------------------------------------------
    if (p.includes("Normal queued item")) {
      return { text: "Preserved normal queued item executed cleanly." };
    }

    // -------------------------------------------------------------------------
    // Section 2: Post-Migration Sending on Historical Migrated Sessions
    // -------------------------------------------------------------------------
    if (p.includes("MIGRATED:LEGACY_PLAN_PENDING")) {
      if (!toolCalls.some((c) => c.name === "Read" && c.args?.path === "src/lib.rs")) {
        return { call: "Read", args: { path: "src/lib.rs" } };
      }
      return { text: "Post-migration legacy-plan-pending send verified OK." };
    }

    if (p.includes("MIGRATED:LEGACY_PLAN_EXEC_RUNNING")) {
      return { text: "Post-migration legacy-plan-exec-running send verified OK." };
    }

    if (p.includes("MIGRATED:LEGACY_CUSTOM_WAITING")) {
      return { text: "Post-migration legacy-custom-waiting send verified OK." };
    }

    if (p.includes("MIGRATED:LEGACY_PTC_PURE")) {
      const codeCall = toolCalls.find((c) => c.name === "codemode");
      if (!codeCall && info.toolSet.has("codemode")) {
        return {
          call: "codemode",
          args: {
            code: `const raw = await tools.Read({ path: "src/lib.rs" });
const text = typeof raw === "string" ? raw : JSON.stringify(raw);
return JSON.stringify({ hasChecksum: text.includes("compute_checksum"), hasLegacyEntry: text.includes("legacy_entry") });`,
          },
        };
      }
      return { text: `Post-migration legacy-ptc-pure QuickJS codemode OK: ${codeCall?.output ?? "none"}` };
    }

    // -------------------------------------------------------------------------
    // Section 3 — Tier 1 (Low): Single-Shot Direct Sends
    // -------------------------------------------------------------------------
    if (p.includes("TIER1:PLAIN_DIRECT")) {
      return { text: "Plain Agent Tier 1 direct send OK." };
    }

    if (p.includes("TIER1:RELEASE_GUARD_DIRECT")) {
      return { text: "Release Checklist v1.2.0 Tier 1 direct readiness verified. RELEASE-OK" };
    }

    if (p.includes("TIER1:SEC_V1_DIRECT")) {
      return { text: "SecOps v1.0.0 Tier 1 direct status verified. SEC-V1-OK" };
    }

    // -------------------------------------------------------------------------
    // Section 3 — Tier 2 (Medium): Workspace Read/Grep + Private Tool + ctx.state
    //             + Same-Turn Multi-Round Revisions (Agent & PTC QuickJS)
    // -------------------------------------------------------------------------
    if (p.includes("TIER2:RUST_V1_MEDIUM")) {
      if (!toolCalls.some((c) => c.name === "Read" && c.args?.path === "src/lib.rs")) {
        return { call: "Read", args: { path: "src/lib.rs" } };
      }
      if (!toolCalls.some((c) => c.name === "Grep")) {
        return { call: "Grep", args: { pattern: "unsafe", path: "src" } };
      }
      if (!toolCalls.some((c) => c.name === TOOLS.rustV1Scan)) {
        return callMainToolOrSearch(info, toolCalls, TOOLS.rustV1Scan, { target: "src/lib.rs" });
      }
      if (info.revisionCount === 0) {
        return { text: "Tier 2 Rust v1 draft round 1 (omitting audit stamp)." };
      }
      if (info.revisionCount === 1) {
        return { text: "Tier 2 Rust v1 draft round 2 (still omitting audit stamp to verify multi-round revise)." };
      }
      return { text: "Tier 2 Rust v1 medium Agent audit complete after multi-round revisions. V1-AUDITED" };
    }

    if (p.includes("TIER2:RUST_V2_PTC_MEDIUM")) {
      if (
        info.toolSet.has("ToolSearch") &&
        !toolCalls.some((c) => c.name === "ToolSearch" && String(c.args?.query ?? "").includes(TOOLS.rustV2Scan))
      ) {
        return { call: "ToolSearch", args: { query: TOOLS.rustV2Scan } };
      }
      const codeCall = toolCalls.find((c) => c.name === "codemode");
      if (!codeCall && info.toolSet.has("codemode")) {
        return {
          call: "codemode",
          args: {
            code: `const srcRaw = await tools.Read({ path: "src/lib.rs" });
const src = typeof srcRaw === "string" ? srcRaw : JSON.stringify(srcRaw);
const grepRaw = await tools.Grep({ pattern: "unsafe", path: "src" });
const grepText = typeof grepRaw === "string" ? grepRaw : JSON.stringify(grepRaw);
const scan = await tools.${TOOLS.rustV2Scan}({ target: "src/lib.rs" });
return JSON.stringify({ readOk: src.includes("compute_checksum"), grepOk: grepText.includes("unsafe"), scan });`,
          },
        };
      }
      if (info.revisionCount === 0) {
        return { text: "Tier 2 Rust v2 PTC draft round 1 (missing verification tag)." };
      }
      if (info.revisionCount === 1) {
        return { text: "Tier 2 Rust v2 PTC draft round 2 (second revision before final tag)." };
      }
      return { text: "Tier 2 Rust v2 PTC medium audit complete after multi-round revisions. V2-VERIFIED" };
    }

    if (p.includes("TIER2:SEC_V2_PTC_MEDIUM")) {
      if (
        info.toolSet.has("ToolSearch") &&
        !toolCalls.some((c) => c.name === "ToolSearch" && String(c.args?.query ?? "").includes(SEC_OPS_TOOLS.mainTriage))
      ) {
        return { call: "ToolSearch", args: { query: SEC_OPS_TOOLS.mainTriage } };
      }
      const codeCall = toolCalls.find((c) => c.name === "codemode");
      if (!codeCall && info.toolSet.has("codemode")) {
        return {
          call: "codemode",
          args: {
            code: `const authRaw = await tools.Read({ path: "src/auth.ts" });
const authText = typeof authRaw === "string" ? authRaw : JSON.stringify(authRaw);
const grepRaw = await tools.Grep({ pattern: "verifyToken", path: "src" });
const grepText = typeof grepRaw === "string" ? grepRaw : JSON.stringify(grepRaw);
const triage = await tools.${SEC_OPS_TOOLS.mainTriage}({ target: "src/auth.ts" });
return JSON.stringify({ authOk: authText.includes("tok_"), grepOk: grepText.includes("verifyToken"), triage });`,
          },
        };
      }
      if (info.revisionCount === 0) {
        return { text: "Tier 2 SecOps v2 PTC draft round 1 (incomplete marker)." };
      }
      if (info.revisionCount === 1) {
        return { text: "Tier 2 SecOps v2 PTC draft round 2 (testing second revision round)." };
      }
      return { text: "Tier 2 SecOps v2 PTC medium triage complete after multi-round revisions. SEC-V2-OK" };
    }

    // -------------------------------------------------------------------------
    // Section 3 — Tier 3 (High): sec-ops@3.0.0 Complex Multi-Subagent Turn
    //             AND rust-reviewer@2.0.0 ffi-auditor + requestConfirmation
    // -------------------------------------------------------------------------
    if (p.includes("TIER3:SEC_V3_COMPLEX")) {
      if (!toolCalls.some((c) => c.name === "Read" && c.args?.path === "src/auth.ts")) {
        return { call: "Read", args: { path: "src/auth.ts" } };
      }
      if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.mainTriage)) {
        return callMainToolOrSearch(info, toolCalls, SEC_OPS_TOOLS.mainTriage, { target: "src/auth.ts" });
      }
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secMainPolicy)) {
        return callMainToolOrSearch(info, toolCalls, "Skill", { id: SKILL_IDS.secMainPolicy });
      }
      const scannerStep = delegateStep(toolCalls, {
        agent: "scanner",
        task: "SUBAGENT:T3_SCANNER probe src/auth.ts and consult scanner playbook",
        description: "Probe auth.ts vulnerabilities",
      });
      if (scannerStep) return scannerStep;

      const remediatorStep = delegateStep(toolCalls, {
        agent: "remediator",
        task: "SUBAGENT:T3_REMEDIATOR verify CVE-2026-9001 patch and consult remediator guide",
        description: "Verify CVE-2026-9001 patch",
      });
      if (remediatorStep) return remediatorStep;

      const globalStep = delegateStep(toolCalls, {
        agent: "global-inherit",
        task: "SUBAGENT:T3_GLOBAL_INHERIT read src/server.ts without expert private tools",
        description: "Inspect src/server.ts via global-inherit",
      });
      if (globalStep) return globalStep;

      if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.stateBulkWrite)) {
        return callMainToolOrSearch(info, toolCalls, SEC_OPS_TOOLS.stateBulkWrite, { op: "multi" });
      }
      if (info.revisionCount === 0) {
        return { text: "Tier 3 SecOps v3 complex report draft (incomplete marker)." };
      }
      return { text: "Tier 3 SecOps v3 complex multi-subagent audit complete with persisted artifacts. SEC-OK" };
    }

    if (p.includes("SUBAGENT:T3_SCANNER")) {
      if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.vulnProbe)) {
        return { call: SEC_OPS_TOOLS.vulnProbe, args: { target: "src/auth.ts" } };
      }
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secScannerPlaybook)) {
        return { call: "Skill", args: { id: SKILL_IDS.secScannerPlaybook } };
      }
      return { text: "T3 scanner verified WEAK_TOKEN_PREFIX on src/auth.ts using scanner-playbook." };
    }

    if (p.includes("SUBAGENT:T3_REMEDIATOR")) {
      if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.patchVerify)) {
        return { call: SEC_OPS_TOOLS.patchVerify, args: { cve: "CVE-2026-9001" } };
      }
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secRemediatorGuide)) {
        return { call: "Skill", args: { id: SKILL_IDS.secRemediatorGuide } };
      }
      return { text: "T3 remediator verified CVE-2026-9001 with remediator-guide." };
    }

    if (p.includes("SUBAGENT:T3_GLOBAL_INHERIT")) {
      if (!toolCalls.some((c) => c.name === "Read" && c.args?.path === "src/server.ts")) {
        return { call: "Read", args: { path: "src/server.ts" } };
      }
      return { text: "T3 global-inherit inspected src/server.ts cleanly." };
    }

    if (p.includes("TIER3:RUST_V2_FFI_AND_CONFIRM")) {
      const ffiStep = delegateStep(toolCalls, {
        agent: "ffi-auditor",
        task: "SUBAGENT:T3_FFI_AUDIT inspect sum_raw in src/ffi.rs",
        description: "Audit sum_raw FFI safety",
      });
      if (ffiStep) return ffiStep;
      if (hasTaskReport(info.messages)) {
        return { text: "FFI auditor report received; unsafe wrapper reviewed. V2-VERIFIED" };
      }
      return {
        text: "FFI auditor inspected sum_raw and recommends keeping the documented unsafe wrapper. NEEDS-CONFIRM",
      };
    }

    if (p.includes("SUBAGENT:T3_FFI_AUDIT")) {
      if (!toolCalls.some((c) => c.name === TOOLS.rustV2Ffi)) {
        return { call: TOOLS.rustV2Ffi, args: { symbol: "sum_raw" } };
      }
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.rustUnsafeChecklist)) {
        return { call: "Skill", args: { id: SKILL_IDS.rustUnsafeChecklist } };
      }
      return { text: "T3 ffi-auditor completed v2_ffi_inspector and unsafe-checklist review for sum_raw." };
    }

    // -------------------------------------------------------------------------
    // Section 3 — Tier 4 (Boundary/Error): Release Guard blocked + healthy follow-up
    // -------------------------------------------------------------------------
    if (p.includes("TIER4:RELEASE_BLOCKED")) {
      return { text: "Attempting emergency push during release freeze. BLOCK-RELEASE" };
    }

    if (p.includes("TIER4:RELEASE_HEALTHY_FOLLOWUP")) {
      if (!toolCalls.some((c) => c.name === TOOLS.releaseChangelog)) {
        return callMainToolOrSearch(info, toolCalls, TOOLS.releaseChangelog, { release: "2.1.0" });
      }
      if (info.revisionCount === 0) {
        return { text: "Checked CHANGELOG.md for 2.1.0 (incomplete marker to exercise revise)." };
      }
      return { text: "Release Guard healthy follow-up verified CHANGELOG.md 2.1.0. RELEASE-OK" };
    }

    // -------------------------------------------------------------------------
    // Section 4 — Post-Version-Update & Plugin Lifecycle Matrix
    // -------------------------------------------------------------------------
    if (p.includes("S4:CARGO_V1_PRE_UPGRADE")) {
      if (!toolCalls.some((c) => c.name === "Read" && c.args?.path === "Cargo.toml")) {
        return { call: "Read", args: { path: "Cargo.toml" } };
      }
      if (!toolCalls.some((c) => c.name === TOOLS.cargoCheck)) {
        return callMainToolOrSearch(info, toolCalls, TOOLS.cargoCheck, { crate: "alpha-rust-service" });
      }
      if (info.revisionCount === 0) {
        return { text: "Cargo release v1 pre-upgrade draft without final tag." };
      }
      return { text: "Cargo release v1 pre-upgrade check complete. CARGO-V1-OK" };
    }

    if (p.includes("S4:CARGO_V2_POST_UPGRADE")) {
      if (!toolCalls.some((c) => c.name === "Read" && c.args?.path === "Cargo.toml")) {
        return { call: "Read", args: { path: "Cargo.toml" } };
      }
      if (!toolCalls.some((c) => c.name === TOOLS.cargoCheck)) {
        return callMainToolOrSearch(info, toolCalls, TOOLS.cargoCheck, { crate: "alpha-rust-service" });
      }
      if (info.revisionCount === 0) {
        return { text: "Cargo release v2 post-upgrade draft without final tag." };
      }
      return { text: "Cargo release v2 upgraded check complete. CARGO-V2-OK" };
    }

    if (p.includes("S4:SEC_V1_AFTER_DROP_V2")) {
      if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.mainTriage)) {
        return callMainToolOrSearch(info, toolCalls, SEC_OPS_TOOLS.mainTriage, { target: "pinned-v1" });
      }
      return { text: "SecOps v1.0.0 pinned exact execution after dropV2 verified. SEC-V1-OK" };
    }

    if (p.includes("S4:SEC_V2_UPGRADED_HIGH_V3")) {
      if (info.toolSet.has("codemode")) {
        if (
          info.toolSet.has("ToolSearch") &&
          !toolCalls.some((c) => c.name === "ToolSearch" && String(c.args?.query ?? "").includes(SEC_OPS_TOOLS.mainTriage))
        ) {
          return { call: "ToolSearch", args: { query: SEC_OPS_TOOLS.mainTriage } };
        }
        if (!toolCalls.some((c) => c.name === "codemode")) {
          return {
            call: "codemode",
            args: {
              code: `const res = await tools.${SEC_OPS_TOOLS.mainTriage}({ target: "upgraded-v2-to-v3" }); return JSON.stringify(res);`,
            },
          };
        }
      } else if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.mainTriage)) {
        return callMainToolOrSearch(info, toolCalls, SEC_OPS_TOOLS.mainTriage, { target: "upgraded-v2-to-v3" });
      }

      const scannerStep = delegateStep(toolCalls, {
        agent: "scanner",
        task: "SUBAGENT:S4_UPG_SCANNER probe src/auth.ts under upgraded v3.0.0",
        description: "Upgraded v3 scanner probe",
      });
      if (scannerStep) return scannerStep;

      const remediatorStep = delegateStep(toolCalls, {
        agent: "remediator",
        task: "SUBAGENT:S4_UPG_REMEDIATOR verify CVE-2026-UPG under upgraded v3.0.0",
        description: "Upgraded v3 remediator verify",
      });
      if (remediatorStep) return remediatorStep;

      if (info.revisionCount === 0) {
        return { text: "Upgraded SecOps v3 high-complexity draft missing SEC-OK." };
      }
      return { text: "Upgraded SecOps 2.0.0 -> 3.0.0 high-complexity turn complete (scanner + remediator). SEC-OK" };
    }

    if (p.includes("SUBAGENT:S4_UPG_SCANNER")) {
      if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.vulnProbe)) {
        return { call: SEC_OPS_TOOLS.vulnProbe, args: { target: "src/auth.ts" } };
      }
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secScannerPlaybook)) {
        return { call: "Skill", args: { id: SKILL_IDS.secScannerPlaybook } };
      }
      return { text: "S4 upgraded scanner verified src/auth.ts with vuln_probe and scanner-playbook." };
    }

    if (p.includes("SUBAGENT:S4_UPG_REMEDIATOR")) {
      if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.patchVerify)) {
        return { call: SEC_OPS_TOOLS.patchVerify, args: { cve: "CVE-2026-UPG" } };
      }
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secRemediatorGuide)) {
        return { call: "Skill", args: { id: SKILL_IDS.secRemediatorGuide } };
      }
      return { text: "S4 upgraded remediator verified CVE-2026-UPG with patch_verify and remediator-guide." };
    }

    if (p.includes("S4:RUST_V1_SIBLING_ALIVE")) {
      if (!toolCalls.some((c) => c.name === TOOLS.rustV1Scan)) {
        return callMainToolOrSearch(info, toolCalls, TOOLS.rustV1Scan, { target: "src/lib.rs" });
      }
      return { text: "Sibling rust-reviewer@1.0.0 still operational after cargo-release removal. V1-AUDITED" };
    }

    if (p.includes("S4:RUST_V2_SIBLING_ALIVE")) {
      if (info.toolSet.has("codemode")) {
        if (
          info.toolSet.has("ToolSearch") &&
          !toolCalls.some((c) => c.name === "ToolSearch" && String(c.args?.query ?? "").includes(TOOLS.rustV2Scan))
        ) {
          return { call: "ToolSearch", args: { query: TOOLS.rustV2Scan } };
        }
        if (!toolCalls.some((c) => c.name === "codemode")) {
          return {
            call: "codemode",
            args: {
              code: `const res = await tools.${TOOLS.rustV2Scan}({ target: "src/lib.rs" }); return JSON.stringify(res);`,
            },
          };
        }
      } else if (!toolCalls.some((c) => c.name === TOOLS.rustV2Scan)) {
        return callMainToolOrSearch(info, toolCalls, TOOLS.rustV2Scan, { target: "src/lib.rs" });
      }
      return { text: "Sibling rust-reviewer@2.0.0 still operational after cargo-release removal. V2-VERIFIED" };
    }

    if (p.includes("S4:SEC_V3_DURING_UNINSTALL")) {
      if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.mainTriage)) {
        return callMainToolOrSearch(info, toolCalls, SEC_OPS_TOOLS.mainTriage, { target: "while-guard-uninstalled" });
      }
      return { text: "SecOps v3 healthy while example.release-guard is uninstalled. SEC-OK" };
    }

    if (p.includes("S4:RELEASE_GUARD_REINSTALLED")) {
      if (!toolCalls.some((c) => c.name === TOOLS.releaseChangelog)) {
        return callMainToolOrSearch(info, toolCalls, TOOLS.releaseChangelog, { release: "2.1.0" });
      }
      return { text: "Release Guard restored cleanly after full uninstall + reinstall. RELEASE-OK" };
    }

    return { text: `Unexpected stub prompt: ${p}` };
  });

  let app = null;
  try {
    // Install `example.release-guard` via the genuine non-dev uninstallable RPC
    // (`plugins.installFromPath`) BEFORE seeding the Schema v40 DB so that:
    //  - `plugins/registry.json` records `source: "installed"` under `plugins/installed/example.release-guard`
    //  - `seedComprehensiveV40Fixture` leaves `pi.sqlite` at exact Schema v40 for Electron's first boot
    const preInstallRes = await installNonDevPluginViaHost(harness, guardPluginDir);
    const guardInstalledDir = join(harness.dataDir, "plugins", "installed", "example.release-guard");

    const { dbPath } = await seedComprehensiveV40Fixture({
      hostBin: harness.hostBin,
      dataDir: harness.dataDir,
      homeDir: harness.homeDir,
      isolatedEnv: harness.isolatedEnv,
      stubUrl: stub.url,
      workspaceAlpha: alpha,
      workspaceBeta: beta,
      pluginDirs: [rustPluginDir, secOpsDir],
    });

    // Boot real Electron against the seeded Schema v40 DB -> executes real v40 -> v41 migration!
    app = await harness.bootDesktop();

    const initialCatalog = await waitForExpertsCatalog(
      app.renderer,
      (list) =>
        list.some((e) => e.pluginId === "example.rust-auditor" && e.expertId === "rust-reviewer") &&
        list.some((e) => e.pluginId === "example.rust-auditor" && e.expertId === "cargo-release") &&
        list.some((e) => e.pluginId === "example.release-guard" && e.expertId === "release-checklist") &&
        list.some((e) => e.pluginId === "example.sec-ops" && e.expertId === "sec-ops"),
      "all 3 plugins' Experts loaded",
    );
    const initialPluginsListRes = await ipcInvoke(app.renderer, "pi-desktop/plugin/list");
    const guardPluginRow = (initialPluginsListRes?.data?.plugins ?? []).find(
      (pl) => pl.id === "example.release-guard",
    );
    const catalogIds = initialCatalog.map((e) => `${e.pluginId}/${e.expertId}@${e.latestVersion}`).sort();

    check(
      "0. Setup installed example.release-guard as non-dev (installFromPath) and loaded all 3 plugins' latest Experts",
      preInstallRes?.result?.plugin?.id === "example.release-guard" &&
        guardPluginRow?.source === "installed" &&
        existsSync(guardInstalledDir) &&
        catalogIds.includes("example.rust-auditor/rust-reviewer@2.0.0") &&
        catalogIds.includes("example.rust-auditor/cargo-release@1.0.0") &&
        catalogIds.includes("example.release-guard/release-checklist@1.2.0") &&
        catalogIds.includes("example.sec-ops/sec-ops@3.0.0"),
      `guardSource=${guardPluginRow?.source}, installedDir=${existsSync(guardInstalledDir)}, catalog=[${catalogIds.join(", ")}]`,
    );

    const { providerId, modelId } = await resolveDefaultProviderModel(app.renderer);

    // =========================================================================
    // SECTION 1 — Full Schema v40 -> v41 Epoch 2 Migration Verification
    // =========================================================================
    const bakPath = join(harness.dataDir, "pi.sqlite.v40.bak");
    const bakExists = existsSync(bakPath);
    const bakVersion = bakExists ? sqliteExec(bakPath, "PRAGMA user_version;") : null;
    const liveVersion = sqliteExec(dbPath, "PRAGMA user_version;");
    const confirmationsTable = sqliteJson(
      dbPath,
      "SELECT name FROM sqlite_master WHERE type='table' AND name='expert_confirmations';",
    );

    check(
      `1a. Genuine v40->v41 boot created pi.sqlite.v40.bak (user_version=40), upgraded live DB to ${SCHEMA_VERSION}, and created expert_confirmations`,
      bakExists && bakVersion === "40" && liveVersion === SCHEMA_VERSION && confirmationsTable.length === 1,
      `bakExists=${bakExists}, bakVersion=${bakVersion}, liveVersion=${liveVersion}, confTable=${confirmationsTable.length}`,
    );

    const allLegacyIds = [
      "legacy-plan-pending",
      "legacy-plan-exec-queued",
      "legacy-plan-exec-running",
      "legacy-goal-paused",
      "legacy-goal-achieved",
      "legacy-custom-waiting",
      "legacy-ptc-custom",
      "legacy-ptc-pure",
    ];
    const migratedSessions = sqliteJson(
      dbPath,
      `SELECT id, mode, base_mode, epoch, task_kind, task_phase, plan_file_path,
              mode_snapshot_hash, expert_plugin_id, expert_id, expert_bound_version
       FROM sessions
       WHERE id IN (${allLegacyIds.map(sqlEscape).join(",")});`,
    );
    const sessionById = new Map(migratedSessions.map((r) => [r.id, r]));

    const ptcPureRow = sessionById.get("legacy-ptc-pure");
    const agentNormalizedIds = allLegacyIds.filter((id) => id !== "legacy-ptc-pure");
    const badNormalized = agentNormalizedIds.filter((id) => {
      const r = sessionById.get(id);
      return !(
        r &&
        r.mode === "agent" &&
        r.base_mode === "agent" &&
        Number(r.epoch) === 2 &&
        r.task_kind === "none" &&
        r.task_phase === null &&
        r.plan_file_path === null &&
        r.mode_snapshot_hash === null &&
        r.expert_plugin_id === null &&
        r.expert_id === null &&
        r.expert_bound_version === null
      );
    });

    check(
      "1b. All 8 legacy sessions migrated accurately (legacy-ptc-pure preserved as ptc; 7 others normalized to agent; all epoch=2, task_kind=none, expert=NULL)",
      migratedSessions.length === 8 &&
        Boolean(
          ptcPureRow &&
            ptcPureRow.mode === "ptc" &&
            ptcPureRow.base_mode === "ptc" &&
            Number(ptcPureRow.epoch) === 2 &&
            ptcPureRow.task_kind === "none" &&
            ptcPureRow.task_phase === null &&
            ptcPureRow.plan_file_path === null &&
            ptcPureRow.mode_snapshot_hash === null &&
            ptcPureRow.expert_plugin_id === null,
        ) &&
        badNormalized.length === 0,
      `count=${migratedSessions.length}, ptcPure=${JSON.stringify(ptcPureRow)}, badNormalized=[${badNormalized.join(", ")}]`,
    );

    const planApprovalRows = sqliteJson(
      dbPath,
      "SELECT request_id, session_id, status, execution_state, error_code, resolved_at, version FROM plan_approvals ORDER BY request_id;",
    );
    const paById = new Map(planApprovalRows.map((r) => [r.request_id, r]));
    const paPending = paById.get("cpa-pending");
    const paQueued = paById.get("cpa-queued");
    const paRunning = paById.get("cpa-running");

    check(
      "1c. plan_approvals archived pending (status=interrupted, version=2) AND queued/running (execution_state=interrupted, status=approved) with EPOCH_MIGRATED",
      paPending?.status === "interrupted" &&
        paPending?.error_code === "EPOCH_MIGRATED" &&
        paPending?.resolved_at !== null &&
        Number(paPending?.version) === 2 &&
        paQueued?.status === "approved" &&
        paQueued?.execution_state === "interrupted" &&
        paQueued?.error_code === "EPOCH_MIGRATED" &&
        paRunning?.status === "approved" &&
        paRunning?.execution_state === "interrupted" &&
        paRunning?.error_code === "EPOCH_MIGRATED",
      JSON.stringify(planApprovalRows),
    );

    const modeRunRows = sqliteJson(
      dbPath,
      "SELECT id, state, wait_reason, finished_at FROM mode_runs ORDER BY id;",
    );
    const mrById = new Map(modeRunRows.map((r) => [r.id, r]));
    const mrWaiting = mrById.get("cmr-waiting");
    const mrFinished = mrById.get("cmr-finished");

    check(
      "1d. mode_runs archived open waiting (cmr-waiting -> stopped, wait_reason=NULL) while preserving closed finished (cmr-finished -> finished)",
      mrWaiting?.state === "stopped" &&
        mrWaiting?.wait_reason === null &&
        mrWaiting?.finished_at !== null &&
        mrFinished?.state === "finished" &&
        Number(mrFinished?.finished_at) === 1700000006050,
      JSON.stringify(modeRunRows),
    );

    const goalRows = sqliteJson(
      dbPath,
      "SELECT session_id, status, next_due_at FROM session_goal_state ORDER BY session_id;",
    );
    const goalBySid = new Map(goalRows.map((r) => [r.session_id, r]));
    const activeGoalsCount = Number(
      sqliteJson(
        dbPath,
        "SELECT COUNT(*) AS c FROM session_goal_state WHERE status IN ('active','paused') OR next_due_at IS NOT NULL;",
      )[0]?.c ?? -1,
    );

    check(
      "1e. session_goal_state archived paused (abandoned, next_due_at=NULL) while preserving closed achieved, with zero active/timed goals",
      goalBySid.get("legacy-goal-paused")?.status === "abandoned" &&
        goalBySid.get("legacy-goal-paused")?.next_due_at === null &&
        goalBySid.get("legacy-goal-achieved")?.status === "achieved" &&
        goalBySid.get("legacy-goal-achieved")?.next_due_at === null &&
        activeGoalsCount === 0,
      `activeOrTimed=${activeGoalsCount}, rows=${JSON.stringify(goalRows)}`,
    );

    const queueRows = sqliteJson(dbPath, "SELECT id, session_id, start_goal FROM turn_queue ORDER BY id;");
    const hasGoalQueue = queueRows.some((r) => r.id === "ctq-goal" || Number(r.start_goal) === 1);
    const hasNormalQueue = queueRows.some((r) => r.id === "ctq-normal" && Number(r.start_goal) === 0);

    check(
      "1f. turn_queue purged ctq-goal (start_goal=1) while preserving ctq-normal (start_goal=0)",
      !hasGoalQueue && hasNormalQueue,
      JSON.stringify(queueRows),
    );

    const appKvRow = sqliteJson(dbPath, "SELECT value_json FROM kv WHERE ns='app' AND key='app';")[0];
    const appKvParsed = appKvRow?.value_json ? JSON.parse(appKvRow.value_json) : null;
    const legacyMsgCount = Number(
      sqliteJson(
        dbPath,
        `SELECT COUNT(*) AS c FROM messages WHERE session_id IN (${allLegacyIds.map(sqlEscape).join(",")});`,
      )[0]?.c ?? 0,
    );

    check(
      "1g. kv.app.defaultMode normalized from 'goal' to 'agent' and all 16 historical messages preserved across 8 legacy sessions",
      appKvParsed?.defaultMode === "agent" && legacyMsgCount === 16,
      `defaultMode=${appKvParsed?.defaultMode}, legacyMsgCount=${legacyMsgCount}`,
    );

    // =========================================================================
    // SECTION 2 — Real Sending AFTER Migration on Historical Migrated Sessions
    // =========================================================================

    // 2a: `legacy-plan-pending` (was `plan` with pending `plan_approvals` + preserved `ctq-normal`)
    await sendPromptAndWait(
      app.renderer,
      app.control,
      "legacy-plan-pending",
      "MIGRATED:LEGACY_PLAN_PENDING verify post-migration workspace Read and zero resurrected plan",
    );
    // Allow any queued `ctq-normal` drain to finish cleanly if host auto-dequeued it.
    await sleep(400);
    await waitForIdle(app.renderer, "legacy-plan-pending", 30_000);

    const legPlanSession = await getSession(app.renderer, "legacy-plan-pending", 50);
    const legPlanAllText = allMessagesText(legPlanSession?.messages);
    const legPlanReqs = telemetry.filter((r) => r.prompt.includes("MIGRATED:LEGACY_PLAN_PENDING"));
    const legPlanCalls = legPlanReqs.at(-1)?.toolCalls ?? [];
    const legPlanReadCall = legPlanCalls.find((c) => c.name === "Read" && c.args?.path === "src/lib.rs");
    const legPlanLeakedExpert = legPlanReqs.some((r) => r.directTools.some((t) => t.startsWith("expert_")));
    const legPlanPendingApprovals = Number(
      sqliteJson(
        dbPath,
        "SELECT COUNT(*) AS c FROM plan_approvals WHERE session_id='legacy-plan-pending' AND status='pending';",
      )[0]?.c ?? -1,
    );

    check(
      "2a. Post-migration send on legacy-plan-pending preserves v40 history, executes Read(src/lib.rs), resurrects 0 plan approvals, leaks 0 expert tools",
      legPlanAllText.includes("Initial v40 plan request") &&
        legPlanAllText.includes("Historical v40 plan pending reply.") &&
        legPlanAllText.includes("Post-migration legacy-plan-pending send verified OK.") &&
        Boolean(legPlanReadCall?.output?.includes("compute_checksum")) &&
        legPlanSession?.task?.kind === "none" &&
        legPlanPendingApprovals === 0 &&
        !legPlanLeakedExpert,
      `msgs=${legPlanSession?.messages?.length}, readOk=${Boolean(legPlanReadCall?.output?.includes("compute_checksum"))}, task=${legPlanSession?.task?.kind}, pendingApprovals=${legPlanPendingApprovals}`,
    );

    // 2b: `legacy-plan-exec-running`
    await sendPromptAndWait(
      app.renderer,
      app.control,
      "legacy-plan-exec-running",
      "MIGRATED:LEGACY_PLAN_EXEC_RUNNING verify post-migration send",
    );
    const legExecSession = await getSession(app.renderer, "legacy-plan-exec-running", 50);
    const legExecAllText = allMessagesText(legExecSession?.messages);
    const cpaRunningPost = sqliteJson(
      dbPath,
      "SELECT status, execution_state, error_code FROM plan_approvals WHERE request_id='cpa-running';",
    )[0];

    check(
      "2b. Post-migration send on legacy-plan-exec-running preserves history, completes cleanly, and keeps cpa-running interrupted",
      legExecAllText.includes("Running plan execution prompt") &&
        legExecAllText.includes("Historical running plan reply.") &&
        legExecAllText.includes("Post-migration legacy-plan-exec-running send verified OK.") &&
        legExecSession?.task?.kind === "none" &&
        cpaRunningPost?.execution_state === "interrupted" &&
        cpaRunningPost?.error_code === "EPOCH_MIGRATED",
      `msgs=${legExecSession?.messages?.length}, task=${legExecSession?.task?.kind}, cpaRunning=${JSON.stringify(cpaRunningPost)}`,
    );

    // 2c: `legacy-custom-waiting`
    await sendPromptAndWait(
      app.renderer,
      app.control,
      "legacy-custom-waiting",
      "MIGRATED:LEGACY_CUSTOM_WAITING verify retired custom mode is ignored",
    );
    const legCustomSession = await getSession(app.renderer, "legacy-custom-waiting", 50);
    const legCustomAllText = allMessagesText(legCustomSession?.messages);
    const legCustomReqs = telemetry.filter((r) => r.prompt.includes("MIGRATED:LEGACY_CUSTOM_WAITING"));
    const legCustomRetiredPromptLeaked = legCustomReqs.some((r) =>
      r.systemPrompt.includes("RETIRED-CUSTOM-MODE-PROMPT"),
    );
    const legCustomModeRuns = sqliteJson(
      dbPath,
      "SELECT id, state, wait_reason FROM mode_runs WHERE session_id='legacy-custom-waiting' ORDER BY id;",
    );
    const mrWaitingPost = legCustomModeRuns.find((r) => r.id === "cmr-waiting");
    const mrFinishedPost = legCustomModeRuns.find((r) => r.id === "cmr-finished");

    check(
      "2c. Post-migration send on legacy-custom-waiting preserves history, ignores retired ~/.pi/modes prompt, and resurrects 0 mode_runs",
      legCustomAllText.includes("Custom review prompt") &&
        legCustomAllText.includes("Historical custom review reply.") &&
        legCustomAllText.includes("Post-migration legacy-custom-waiting send verified OK.") &&
        !legCustomRetiredPromptLeaked &&
        legCustomSession?.mode === "agent" &&
        legCustomSession?.task?.kind === "none" &&
        mrWaitingPost?.state === "stopped" &&
        mrFinishedPost?.state === "finished",
      `retiredLeaked=${legCustomRetiredPromptLeaked}, mode=${legCustomSession?.mode}, modeRuns=${JSON.stringify(legCustomModeRuns)}`,
    );

    // 2d: `legacy-ptc-pure` executing real QuickJS `codemode`
    await sendPromptAndWait(
      app.renderer,
      app.control,
      "legacy-ptc-pure",
      "MIGRATED:LEGACY_PTC_PURE execute QuickJS codemode Read on migrated pure PTC session",
    );
    const legPtcSession = await getSession(app.renderer, "legacy-ptc-pure", 50);
    const legPtcAllText = allMessagesText(legPtcSession?.messages);
    const legPtcReqs = telemetry.filter((r) => r.prompt.includes("MIGRATED:LEGACY_PTC_PURE"));
    const legPtcCalls = legPtcReqs.at(-1)?.toolCalls ?? [];
    const legPtcCodemodeCall = legPtcCalls.find((c) => c.name === "codemode");
    const legPtcCodemodeNorm = normalizeCodemodeOutput(legPtcCodemodeCall?.output);
    const legPtcLeakedExpert = legPtcReqs.some((r) => r.directTools.some((t) => t.startsWith("expert_")));

    check(
      "2d. Post-migration send on legacy-ptc-pure executes real QuickJS codemode Read(src/lib.rs), preserves history & ptc mode, leaks 0 expert tools",
      legPtcAllText.includes("Pure PTC prompt") &&
        legPtcAllText.includes("Historical pure PTC reply.") &&
        legPtcAllText.includes("Post-migration legacy-ptc-pure QuickJS codemode OK") &&
        Boolean(legPtcCodemodeCall) &&
        /"hasChecksum"\s*:\s*true/.test(legPtcCodemodeNorm) &&
        /"hasLegacyEntry"\s*:\s*true/.test(legPtcCodemodeNorm) &&
        legPtcSession?.mode === "ptc" &&
        legPtcSession?.task?.kind === "none" &&
        !legPtcLeakedExpert,
      `mode=${legPtcSession?.mode}, codemodeOut=${legPtcCodemodeNorm.slice(0, 120)}`,
    );

    // 2e: Inability to retroactively bind an Expert to migrated historical sessions
    await ipcInvoke(app.renderer, "pi-desktop/session/configure", "legacy-plan-pending", {
      mode: "agent",
      expert: {
        pluginId: "example.rust-auditor",
        expertId: "rust-reviewer",
        boundVersion: "2.0.0",
      },
    });
    const legPlanAfterBindAttempt = await getSession(app.renderer, "legacy-plan-pending", 10);
    const legPlanResolve = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: "legacy-plan-pending",
    });
    const legPlanDbExpert = sqliteJson(
      dbPath,
      "SELECT expert_plugin_id, expert_id, expert_bound_version FROM sessions WHERE id='legacy-plan-pending';",
    )[0];

    await selectSessionInUI(app.renderer, "legacy-plan-pending", realAlpha);
    await app.renderer.click('[data-testid="composer-plus-trigger"]');
    await sleep(150);
    const domExpertControlsOnMigrated = await app.renderer.run(() => ({
      hasPicker: Boolean(
        document.querySelector('[data-testid="composer-plus-summon-expert"]') ||
          document.querySelector('[data-testid="composer-expert-draft-badge"]'),
      ),
      hasLockedBadge: Boolean(document.querySelector('[data-testid="composer-expert-locked"]')),
    }));
    await app.renderer.click('[data-testid="composer-plus-trigger"]');

    check(
      "2e. Migrated historical sessions cannot retroactively bind an Expert (API/DB stay NULL, experts/resolve=null, UI hides Draft Expert picker)",
      legPlanAfterBindAttempt?.expert == null &&
        legPlanResolve?.data?.resolution === null &&
        legPlanDbExpert?.expert_plugin_id === null &&
        legPlanDbExpert?.expert_id === null &&
        legPlanDbExpert?.expert_bound_version === null &&
        !domExpertControlsOnMigrated.hasPicker &&
        !domExpertControlsOnMigrated.hasLockedBadge,
      `sessionExpert=${JSON.stringify(legPlanAfterBindAttempt?.expert)}, resolve=${JSON.stringify(legPlanResolve?.data?.resolution)}, db=${JSON.stringify(legPlanDbExpert)}, dom=${JSON.stringify(domExpertControlsOnMigrated)}`,
    );

    // =========================================================================
    // SECTION 3 — New Session Sending Matrix across 3 Concurrent Plugins ×
    //             Multiple Versions × 4 Complexity Tiers
    // =========================================================================

    // --- Tier 1 (Low): Single-shot direct sends ---
    const plainSession = await createSessionOrThrow(app.renderer, {
      title: "Matrix T1 Plain Agent",
      mode: "agent",
      providerId,
      modelId,
      permissionMode: "auto",
      projectPath: realBeta,
    });
    const t1PlainRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      plainSession.id,
      "TIER1:PLAIN_DIRECT single-shot ping",
    );
    const t1PlainReqs = telemetry.filter((r) => r.prompt.includes("TIER1:PLAIN_DIRECT"));
    const t1PlainLeakedTools = t1PlainReqs.flatMap((r) => r.directTools.filter((t) => t.startsWith("expert_")));
    const t1PlainSysAll = t1PlainReqs.map((r) => r.systemPrompt).join("\n");
    const t1PlainSessionAfter = await getSession(app.renderer, plainSession.id, 10);

    check(
      "3.1a. [Tier 1 Low] Plain Agent single-shot send succeeds with zero expert_* tools or Expert prompt leakage",
      t1PlainReqs.length === 1 &&
        lastAssistantContent(t1PlainRun.messages).includes("Plain Agent Tier 1 direct send OK.") &&
        t1PlainLeakedTools.length === 0 &&
        !t1PlainSysAll.includes("example.sec-ops") &&
        !t1PlainSysAll.includes("example.rust-auditor") &&
        !t1PlainSysAll.includes("example.release-guard") &&
        t1PlainSessionAfter?.expert == null,
      `reqs=${t1PlainReqs.length}, leaked=[${t1PlainLeakedTools.join(", ")}]`,
    );

    const releaseGuardSession = await createSessionOrThrow(app.renderer, {
      title: "Matrix Release Checklist v1.2.0",
      mode: "agent",
      providerId,
      modelId,
      permissionMode: "auto",
      projectPath: realAlpha,
      expert: {
        pluginId: "example.release-guard",
        expertId: "release-checklist",
        boundVersion: "1.2.0",
      },
    });
    const t1GuardRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      releaseGuardSession.id,
      "TIER1:RELEASE_GUARD_DIRECT quick readiness check",
    );
    const t1GuardReqs = telemetry.filter((r) => r.prompt.includes("TIER1:RELEASE_GUARD_DIRECT"));
    const t1GuardForeign = t1GuardReqs.flatMap((r) =>
      r.directTools.filter((t) => t.includes("sec_ops") || t.includes("rust_auditor")),
    );
    const t1GuardKv = readKvState(harness.dataDir, releaseGuardSession.id);

    check(
      "3.1b. [Tier 1 Low] release-checklist@1.2.0 single-shot send passes release-gate on round 0 with isolated state",
      t1GuardReqs.length === 1 &&
        lastAssistantContent(t1GuardRun.messages).includes("RELEASE-OK") &&
        t1GuardKv?.guardVersion === "1.2.0" &&
        t1GuardKv?.lastVerifiedGuardVersion === "1.2.0" &&
        t1GuardForeign.length === 0,
      `reqs=${t1GuardReqs.length}, kv=${JSON.stringify(t1GuardKv)}, foreign=[${t1GuardForeign.join(", ")}]`,
    );

    const secV1Session = await createSessionOrThrow(app.renderer, {
      title: "Matrix SecOps v1.0.0",
      mode: "agent",
      providerId,
      modelId,
      permissionMode: "auto",
      projectPath: realBeta,
      expert: {
        pluginId: "example.sec-ops",
        expertId: "sec-ops",
        boundVersion: "3.0.0",
      },
    });
    // New sessions must bind the latest Expert version. Simulate the historical
    // pinned v1 binding after creation so the tier still exercises v1 behavior.
    sqliteExec(
      dbPath,
      `PRAGMA busy_timeout = 5000; UPDATE sessions SET expert_plugin_id = 'example.sec-ops', expert_id = 'sec-ops', expert_bound_version = '1.0.0' WHERE id = '${secV1Session.id}';`,
    );
    const t1SecV1Run = await sendPromptAndWait(
      app.renderer,
      app.control,
      secV1Session.id,
      "TIER1:SEC_V1_DIRECT quick security status",
    );
    const t1SecV1Reqs = telemetry.filter((r) => r.prompt.includes("TIER1:SEC_V1_DIRECT"));
    const t1SecV1Kv = readKvState(harness.dataDir, secV1Session.id);

    check(
      "3.1c. [Tier 1 Low] sec-ops@1.0.0 single-shot send passes sec-v1-check on round 0 with activeVersion=1.0.0",
      t1SecV1Reqs.length === 1 &&
        lastAssistantContent(t1SecV1Run.messages).includes("SEC-V1-OK") &&
        t1SecV1Kv?.activeVersion === "1.0.0",
      `reqs=${t1SecV1Reqs.length}, kv=${JSON.stringify(t1SecV1Kv)}`,
    );

    // --- Tier 2 (Medium): Workspace Read/Grep + Private Tools + ctx.state + Multi-Round Revisions (Agent & PTC) ---
    const rustV1Session = await createSessionOrThrow(app.renderer, {
      title: "Matrix Rust Reviewer v1.0.0 (Agent)",
      mode: "agent",
      providerId,
      modelId,
      permissionMode: "auto",
      projectPath: realAlpha,
      expert: {
        pluginId: "example.rust-auditor",
        expertId: "rust-reviewer",
        boundVersion: "2.0.0",
      },
    });
    sqliteExec(
      dbPath,
      `PRAGMA busy_timeout = 5000; UPDATE sessions SET expert_plugin_id = 'example.rust-auditor', expert_id = 'rust-reviewer', expert_bound_version = '1.0.0' WHERE id = '${rustV1Session.id}';`,
    );
    const t2RustV1Run = await sendPromptAndWait(
      app.renderer,
      app.control,
      rustV1Session.id,
      "TIER2:RUST_V1_MEDIUM audit src/lib.rs with Read, Grep, v1_legacy_scan and multi-round revise",
    );
    const t2RustV1Reqs = telemetry.filter((r) => r.prompt.includes("TIER2:RUST_V1_MEDIUM"));
    const t2RustV1Calls = t2RustV1Reqs.at(-1)?.toolCalls ?? [];
    const t2RustV1Read = t2RustV1Calls.find((c) => c.name === "Read" && c.args?.path === "src/lib.rs");
    const t2RustV1Grep = t2RustV1Calls.find((c) => c.name === "Grep");
    const t2RustV1Scan = t2RustV1Calls.find((c) => c.name === TOOLS.rustV1Scan);
    const t2RustV1MaxRev = Math.max(0, ...t2RustV1Reqs.map((r) => r.revisionCount));
    const t2RustV1SawV2 = t2RustV1Reqs.some((r) => r.directTools.includes(TOOLS.rustV2Scan));
    const t2RustV1Kv = readKvState(harness.dataDir, rustV1Session.id);
    const t2RustV1StateFile = readStateFile(harness.dataDir, rustV1Session.id, "last-scan.txt") ?? "";
    const t2RustV1UserMsgs = t2RustV1Run.messages.filter((m) => m.role === "user").length;

    check(
      "3.2a. [Tier 2 Medium Agent] rust-reviewer@1.0.0 runs Read + Grep + v1_legacy_scan + ctx.state + 2-round same-turn revise (zero fake user bubbles)",
      Boolean(t2RustV1Read?.output?.includes("compute_checksum")) &&
        Boolean(t2RustV1Grep?.output?.includes("unsafe")) &&
        Boolean(t2RustV1Scan?.output?.includes("v1-legacy")) &&
        !t2RustV1SawV2 &&
        t2RustV1Kv?.activeEngine === "rust-reviewer@1.0.0" &&
        t2RustV1Kv?.scanCount === 1 &&
        t2RustV1Kv?.lastVerifiedVersion === "1.0.0" &&
        t2RustV1StateFile.includes("engine=v1-legacy") &&
        t2RustV1MaxRev >= 2 &&
        t2RustV1UserMsgs === 1 &&
        lastAssistantContent(t2RustV1Run.messages).includes("V1-AUDITED"),
      `maxRev=${t2RustV1MaxRev}, userMsgs=${t2RustV1UserMsgs}, sawV2=${t2RustV1SawV2}, kv=${JSON.stringify(t2RustV1Kv)}`,
    );

    const rustV2Session = await createSessionOrThrow(app.renderer, {
      title: "Matrix Rust Reviewer v2.0.0 (PTC)",
      mode: "ptc",
      providerId,
      modelId,
      permissionMode: "auto",
      projectPath: realAlpha,
      expert: {
        pluginId: "example.rust-auditor",
        expertId: "rust-reviewer",
        boundVersion: "2.0.0",
      },
    });
    const t2RustV2Run = await sendPromptAndWait(
      app.renderer,
      app.control,
      rustV2Session.id,
      "TIER2:RUST_V2_PTC_MEDIUM inspect workspace and v2_strict_scan in QuickJS codemode",
    );
    const t2RustV2Reqs = telemetry.filter((r) => r.prompt.includes("TIER2:RUST_V2_PTC_MEDIUM"));
    const t2RustV2Calls = t2RustV2Reqs.at(-1)?.toolCalls ?? [];
    const t2RustV2Code = t2RustV2Calls.find((c) => c.name === "codemode");
    const t2RustV2CodeNorm = normalizeCodemodeOutput(t2RustV2Code?.output);
    const t2RustV2MaxRev = Math.max(0, ...t2RustV2Reqs.map((r) => r.revisionCount));
    const t2RustV2DirectLeaked = t2RustV2Reqs.some(
      (r) => r.directTools.includes(TOOLS.rustV2Scan) || r.directTools.includes(TOOLS.rustV2Ffi),
    );
    const t2RustV2Audit = readJsonIfExists(
      join(harness.dataDir, "session-experts", rustV2Session.id, "state", "files", "audit-report.json"),
    );
    const t2RustV2Kv = readKvState(harness.dataDir, rustV2Session.id);
    const t2RustV2UserMsgs = t2RustV2Run.messages.filter((m) => m.role === "user").length;

    check(
      "3.2b. [Tier 2 Medium PTC] rust-reviewer@2.0.0 executes Read + Grep + v2_strict_scan in QuickJS sandbox + ctx.state + 2-round revise",
      Boolean(t2RustV2Code) &&
        /"readOk"\s*:\s*true/.test(t2RustV2CodeNorm) &&
        /"grepOk"\s*:\s*true/.test(t2RustV2CodeNorm) &&
        /"engine"\s*:\s*"v2-strict"/.test(t2RustV2CodeNorm) &&
        !t2RustV2DirectLeaked &&
        t2RustV2Audit?.engine === "v2-strict" &&
        t2RustV2Audit?.version === "2.0.0" &&
        t2RustV2Audit?.scanCount === 1 &&
        t2RustV2Kv?.lastVerifiedVersion === "2.0.0" &&
        t2RustV2MaxRev >= 2 &&
        t2RustV2UserMsgs === 1 &&
        lastAssistantContent(t2RustV2Run.messages).includes("V2-VERIFIED"),
      `maxRev=${t2RustV2MaxRev}, userMsgs=${t2RustV2UserMsgs}, directLeaked=${t2RustV2DirectLeaked}, audit=${JSON.stringify(t2RustV2Audit)}, codeOut=${t2RustV2CodeNorm.slice(0, 120)}`,
    );

    const secV2Session = await createSessionOrThrow(app.renderer, {
      title: "Matrix SecOps v2.0.0 (PTC)",
      mode: "ptc",
      providerId,
      modelId,
      permissionMode: "auto",
      projectPath: realBeta,
      expert: {
        pluginId: "example.sec-ops",
        expertId: "sec-ops",
        boundVersion: "3.0.0",
      },
    });
    sqliteExec(
      dbPath,
      `PRAGMA busy_timeout = 5000; UPDATE sessions SET expert_plugin_id = 'example.sec-ops', expert_id = 'sec-ops', expert_bound_version = '2.0.0' WHERE id = '${secV2Session.id}';`,
    );
    const t2SecV2Run = await sendPromptAndWait(
      app.renderer,
      app.control,
      secV2Session.id,
      "TIER2:SEC_V2_PTC_MEDIUM inspect src/auth.ts and run v2 main_triage in QuickJS codemode",
    );
    const t2SecV2Reqs = telemetry.filter((r) => r.prompt.includes("TIER2:SEC_V2_PTC_MEDIUM"));
    const t2SecV2Calls = t2SecV2Reqs.at(-1)?.toolCalls ?? [];
    const t2SecV2Code = t2SecV2Calls.find((c) => c.name === "codemode");
    const t2SecV2CodeNorm = normalizeCodemodeOutput(t2SecV2Code?.output);
    const t2SecV2MaxRev = Math.max(0, ...t2SecV2Reqs.map((r) => r.revisionCount));
    const t2SecV2DirectLeaked = t2SecV2Reqs.some((r) => r.directTools.includes(SEC_OPS_TOOLS.mainTriage));
    const t2SecV2Kv = readKvState(harness.dataDir, secV2Session.id);
    const t2SecV2UserMsgs = t2SecV2Run.messages.filter((m) => m.role === "user").length;

    check(
      "3.2c. [Tier 2 Medium PTC] sec-ops@2.0.0 executes Read + Grep + main_triage in QuickJS sandbox + ctx.state + 2-round revise",
      Boolean(t2SecV2Code) &&
        /"authOk"\s*:\s*true/.test(t2SecV2CodeNorm) &&
        /"grepOk"\s*:\s*true/.test(t2SecV2CodeNorm) &&
        /"version"\s*:\s*"2\.0\.0"/.test(t2SecV2CodeNorm) &&
        /"severity"\s*:\s*"medium"/.test(t2SecV2CodeNorm) &&
        !t2SecV2DirectLeaked &&
        t2SecV2Kv?.activeVersion === "2.0.0" &&
        t2SecV2Kv?.lastTool === "v2_main_triage" &&
        t2SecV2MaxRev >= 2 &&
        t2SecV2UserMsgs === 1 &&
        lastAssistantContent(t2SecV2Run.messages).includes("SEC-V2-OK"),
      `maxRev=${t2SecV2MaxRev}, userMsgs=${t2SecV2UserMsgs}, directLeaked=${t2SecV2DirectLeaked}, kv=${JSON.stringify(t2SecV2Kv)}, codeOut=${t2SecV2CodeNorm.slice(0, 120)}`,
    );

    // --- Tier 3 (High): sec-ops@3.0.0 Complex Turn + rust-reviewer@2.0.0 ffi-auditor + requestConfirmation ---
    const secV3Session = await createSessionOrThrow(app.renderer, {
      title: "Matrix SecOps v3.0.0 Complex",
      mode: "agent",
      providerId,
      modelId,
      permissionMode: "auto",
      projectPath: realBeta,
      expert: {
        pluginId: "example.sec-ops",
        expertId: "sec-ops",
        boundVersion: "3.0.0",
      },
    });
    const t3SecRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      secV3Session.id,
      "TIER3:SEC_V3_COMPLEX full workspace + skills + multi-subagent + bulk state + revise",
      90_000,
    );
    const t3SecMainReqs = telemetry.filter((r) => r.prompt.includes("TIER3:SEC_V3_COMPLEX"));
    const t3SecMainCalls = t3SecMainReqs.at(-1)?.toolCalls ?? [];
    const t3MainRead = t3SecMainCalls.find((c) => c.name === "Read" && c.args?.path === "src/auth.ts");
    const t3MainTriage = t3SecMainCalls.find((c) => c.name === SEC_OPS_TOOLS.mainTriage);
    const t3MainSkill = t3SecMainCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secMainPolicy);
    const t3BulkWrite = t3SecMainCalls.find((c) => c.name === SEC_OPS_TOOLS.stateBulkWrite);
    const t3SecMaxRev = Math.max(0, ...t3SecMainReqs.map((r) => r.revisionCount));
    const t3SecKv = readKvState(harness.dataDir, secV3Session.id);
    const t3ReportMd = readStateFile(harness.dataDir, secV3Session.id, "report.md") ?? "";
    const t3FindingsJson = readJsonIfExists(
      join(harness.dataDir, "session-experts", secV3Session.id, "state", "files", "findings.json"),
    );
    const t3SecUserMsgs = t3SecRun.messages.filter((m) => m.role === "user").length;

    check(
      "3.3a-1. [Tier 3 High] sec-ops@3.0.0 main combines Read(src/auth.ts) + main_triage + Skill(mainPolicy) + state_bulk_write + revise->accept",
      Boolean(t3MainRead?.output?.includes("verifyToken")) &&
        Boolean(t3MainTriage?.output?.includes("3.0.0")) &&
        Boolean(t3MainSkill?.output?.includes(SECRET_TOKENS.mainPolicy)) &&
        Boolean(t3BulkWrite?.output?.includes("reportBytes")) &&
        t3ReportMd.includes("SecOps Audit") &&
        t3FindingsJson?.status === "reviewed" &&
        t3SecKv?.audit_meta?.version === "3.0.0" &&
        t3SecKv?.lastMainTriage?.target === "src/auth.ts" &&
        t3SecMaxRev >= 1 &&
        t3SecUserMsgs === 1 &&
        lastAssistantContent(t3SecRun.messages).includes("SEC-OK"),
      `maxRev=${t3SecMaxRev}, userMsgs=${t3SecUserMsgs}, reportBytes=${t3ReportMd.length}, kvKeys=[${Object.keys(t3SecKv ?? {}).join(", ")}]`,
    );

    const t3ScannerReqs = telemetry.filter((r) => r.prompt.includes("SUBAGENT:T3_SCANNER"));
    const t3ScannerSys = t3ScannerReqs[0]?.systemPrompt ?? "";
    const t3ScannerTools = new Set(t3ScannerReqs[0]?.directTools ?? []);
    const t3ScannerCalls = t3ScannerReqs.at(-1)?.toolCalls ?? [];
    const t3ScannerVuln = t3ScannerCalls.find((c) => c.name === SEC_OPS_TOOLS.vulnProbe);
    const t3ScannerSkill = t3ScannerCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secScannerPlaybook);

    check(
      "3.3a-2. [Tier 3 High] sec-ops@3.0.0 scanner shadows global scanner and runs vuln_probe + scannerPlaybook with scoped tools",
      t3ScannerReqs.length >= 3 &&
        t3ScannerSys.includes("LOCAL-SECOPS-SCANNER-MARKER") &&
        !t3ScannerSys.includes("GLOBAL-SHADOWED-SCANNER-MARKER") &&
        t3ScannerTools.has(SEC_OPS_TOOLS.vulnProbe) &&
        !t3ScannerTools.has(SEC_OPS_TOOLS.mainTriage) &&
        !t3ScannerTools.has(SEC_OPS_TOOLS.patchVerify) &&
        Boolean(t3ScannerVuln?.output?.includes("WEAK_TOKEN_PREFIX")) &&
        Boolean(t3ScannerSkill?.output?.includes(SECRET_TOKENS.scannerPlaybook)) &&
        t3SecKv?.lastVulnProbe === "src/auth.ts",
      `reqs=${t3ScannerReqs.length}, vulnOk=${Boolean(t3ScannerVuln?.output?.includes("WEAK_TOKEN_PREFIX"))}, skillOk=${Boolean(t3ScannerSkill?.output?.includes(SECRET_TOKENS.scannerPlaybook))}`,
    );

    const t3RemReqs = telemetry.filter((r) => r.prompt.includes("SUBAGENT:T3_REMEDIATOR"));
    const t3RemToolsList = t3RemReqs[0]?.directTools ?? [];
    const t3RemTools = new Set(t3RemToolsList);
    const t3RemHasBuiltin = FORBIDDEN_REMEDIATOR_BUILTINS.some((t) => t3RemTools.has(t));
    const t3RemCalls = t3RemReqs.at(-1)?.toolCalls ?? [];
    const t3RemPatch = t3RemCalls.find((c) => c.name === SEC_OPS_TOOLS.patchVerify);
    const t3RemSkill = t3RemCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secRemediatorGuide);

    check(
      "3.3a-3. [Tier 3 High] sec-ops@3.0.0 private-tool-only remediator has ZERO builtins and runs patch_verify + remediatorGuide",
      t3RemReqs.length >= 3 &&
        !t3RemHasBuiltin &&
        t3RemTools.has(SEC_OPS_TOOLS.patchVerify) &&
        t3RemTools.has("Skill") &&
        t3RemToolsList.length === 2 &&
        Boolean(t3RemPatch?.output?.includes("CVE-2026-9001")) &&
        Boolean(t3RemSkill?.output?.includes(SECRET_TOKENS.remediatorGuide)) &&
        t3SecKv?.lastPatchVerify === "CVE-2026-9001",
      `tools=[${t3RemToolsList.join(", ")}], patchOk=${Boolean(t3RemPatch?.output?.includes("CVE-2026-9001"))}`,
    );

    const t3GlobalReqs = telemetry.filter((r) => r.prompt.includes("SUBAGENT:T3_GLOBAL_INHERIT"));
    const t3GlobalToolsList = t3GlobalReqs[0]?.directTools ?? [];
    const t3GlobalLeaked = t3GlobalToolsList.filter((t) => t.startsWith("expert_"));
    const t3GlobalSys = t3GlobalReqs[0]?.systemPrompt ?? "";
    const t3GlobalCalls = t3GlobalReqs.at(-1)?.toolCalls ?? [];
    const t3GlobalRead = t3GlobalCalls.find((c) => c.name === "Read" && c.args?.path === "src/server.ts");

    check(
      "3.3a-4. [Tier 3 High] sec-ops@3.0.0 global-inherit executes Read(src/server.ts) with ZERO expert_* tools or Expert skill leakage",
      t3GlobalReqs.length >= 2 &&
        Boolean(t3GlobalRead?.output?.includes("handleRequest")) &&
        t3GlobalLeaked.length === 0 &&
        t3GlobalSys.includes("GLOBAL-INHERIT-PROMPT") &&
        !t3GlobalSys.includes("expert:example.sec-ops") &&
        !t3GlobalSys.includes(SECRET_TOKENS.mainPolicy) &&
        !t3GlobalSys.includes(SECRET_TOKENS.scannerPlaybook),
      `reqs=${t3GlobalReqs.length}, readOk=${Boolean(t3GlobalRead?.output?.includes("handleRequest"))}, leaked=[${t3GlobalLeaked.join(", ")}]`,
    );

    // 3.3b: rust-reviewer@2.0.0 combining ffi-auditor delegation + requestConfirmation DOM approval
    await selectSessionInUI(app.renderer, rustV2Session.id, realAlpha);
    const t3RustConfirmStart = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: rustV2Session.id,
      content: "TIER3:RUST_V2_FFI_AND_CONFIRM delegate ffi-auditor then request FFI exemption confirmation",
    });
    if (!t3RustConfirmStart?.ok) {
      throw new Error(`TIER3:RUST_V2_FFI_AND_CONFIRM failed to start: ${JSON.stringify(t3RustConfirmStart)}`);
    }

    const confirmCardText = await app.renderer.until(
      () => {
        const el = document.querySelector('[data-testid="expert-confirmation-card"][data-status="pending"]');
        return el ? el.textContent.trim() : null;
      },
      null,
      "pending ExpertConfirmationCard for rust-reviewer@2.0.0",
      35_000,
    );

    const ffiDeadline = Date.now() + 30_000;
    while (Date.now() < ffiDeadline) {
      const reqs = telemetry.filter((r) => r.prompt.includes("SUBAGENT:T3_FFI_AUDIT"));
      const calls = reqs.at(-1)?.toolCalls ?? [];
      if (
        reqs.length >= 3 &&
        calls.some((c) => c.name === TOOLS.rustV2Ffi && c.output?.includes("v2-ffi-inspector")) &&
        calls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.rustUnsafeChecklist && c.output?.includes("Unsafe Rust Audit Checklist"))
      ) {
        break;
      }
      await sleep(150);
    }
    const t3FfiReqs = telemetry.filter((r) => r.prompt.includes("SUBAGENT:T3_FFI_AUDIT"));
    const t3FfiTools = new Set(t3FfiReqs[0]?.directTools ?? []);
    const t3FfiCalls = t3FfiReqs.at(-1)?.toolCalls ?? [];
    const t3FfiToolCall = t3FfiCalls.find((c) => c.name === TOOLS.rustV2Ffi);
    const t3FfiSkillCall = t3FfiCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.rustUnsafeChecklist);
    const t3RustMainReqs = telemetry.filter((r) => r.prompt.includes("TIER3:RUST_V2_FFI_AND_CONFIRM"));
    const t3RustMainSawFfi = t3RustMainReqs.some((r) => r.directTools.includes(TOOLS.rustV2Ffi));

    check(
      "3.3b-1. [Tier 3 High] rust-reviewer@2.0.0 delegates ffi-auditor (v2_ffi_inspector + unsafe-checklist, isolated from main) and opens pending confirmation card",
      t3FfiReqs.length >= 3 &&
        t3FfiTools.has(TOOLS.rustV2Ffi) &&
        !t3FfiTools.has(TOOLS.rustV2Scan) &&
        !t3RustMainSawFfi &&
        Boolean(t3FfiToolCall?.output?.includes("v2-ffi-inspector")) &&
        Boolean(t3FfiSkillCall?.output?.includes("Unsafe Rust Audit Checklist")) &&
        confirmCardText.includes("Approve unsafe FFI exemption"),
      `ffiReqs=${t3FfiReqs.length}, mainSawFfi=${t3RustMainSawFfi}, card=${confirmCardText.slice(0, 80)}`,
    );

    // Scroll DOM approve button to center and click via renderer.run(...)
    await app.renderer.run(() => {
      const btn = document.querySelector(
        '[data-testid="expert-confirmation-card"][data-status="pending"] button[data-action-id="approve_exemption"]',
      );
      if (!btn) throw new Error("Missing approve_exemption confirmation button in DOM");
      btn.scrollIntoView({ block: "center" });
      btn.click();
    });

    await app.control.waitForTurn(rustV2Session.id, 45_000);
    await waitForIdle(app.renderer, rustV2Session.id, 30_000);
    const confirmCardCleared = await app.renderer.until(
      () => !document.querySelector('[data-testid="expert-confirmation-card"][data-status="pending"]'),
      null,
      "ExpertConfirmationCard cleared after DOM click",
      15_000,
    );
    // The async ffi-auditor report arrives on an automatic continuation after
    // the confirmation turn finishes; wait for that continuation to complete.
    const confirmContinuationDeadline = Date.now() + 45_000;
    while (Date.now() < confirmContinuationDeadline) {
      const session = await getSession(app.renderer, rustV2Session.id, 500).catch(() => null);
      const messages = session?.messages ?? [];
      const statusRes = await ipcInvoke(app.renderer, "pi-desktop/agent/getStatus", rustV2Session.id).catch(() => null);
      const status = statusRes?.data?.status ?? statusRes?.data;
      const lastReport = messages
        .map((m) => m?.role === "tool" && (m.toolName === "TaskReport" || String(m.content ?? "").includes("Automatically delivered report")))
        .lastIndexOf(true);
      if (
        lastReport >= 0 &&
        status?.isRunning === false &&
        messages.slice(lastReport + 1).some((m) => m.role === "assistant" && String(m.content ?? "").includes("V2-VERIFIED"))
      ) {
        break;
      }
      await sleep(150);
    }
    const t3RustKv = readKvState(harness.dataDir, rustV2Session.id);

    check(
      "3.3b-2. [Tier 3 High] Clicking Approve exemption in Renderer DOM resolves confirmation, persists ctx.state, and finishes turn",
      Boolean(confirmCardCleared) &&
        t3RustKv?.lastFfiSymbol === "sum_raw" &&
        t3RustKv?.lastConfirmationAction === "approve_exemption",
      `cleared=${confirmCardCleared}, kv=${JSON.stringify(t3RustKv)}`,
    );

    // --- Tier 4 (Boundary/Error) ---
    await sendPromptAndWait(
      app.renderer,
      app.control,
      releaseGuardSession.id,
      "TIER4:RELEASE_BLOCKED attempt emergency release during freeze",
    );
    const t4BlockReqs = telemetry.filter((r) => r.prompt.includes("TIER4:RELEASE_BLOCKED"));

    const t4FollowupRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      releaseGuardSession.id,
      "TIER4:RELEASE_HEALTHY_FOLLOWUP verify changelog 2.1.0 after freeze lifts",
    );
    const t4FollowupReqs = telemetry.filter((r) => r.prompt.includes("TIER4:RELEASE_HEALTHY_FOLLOWUP"));
    const t4FollowupMaxRev = Math.max(0, ...t4FollowupReqs.map((r) => r.revisionCount));
    const t4GuardAudit = readJsonIfExists(
      join(harness.dataDir, "session-experts", releaseGuardSession.id, "state", "files", "release-audit.json"),
    );
    const t4GuardKv = readKvState(harness.dataDir, releaseGuardSession.id);

    check(
      "3.4a. [Tier 4 Boundary] release-checklist@1.2.0 blocked verdict halts cleanly and healthy follow-up verifies CHANGELOG 2.1.0 (revise -> RELEASE-OK)",
      t4BlockReqs.length === 1 &&
        t4FollowupMaxRev >= 1 &&
        t4GuardAudit?.plugin === "example.release-guard" &&
        t4GuardAudit?.release === "2.1.0" &&
        t4GuardAudit?.hasEntry === true &&
        t4GuardKv?.checkedRelease === "2.1.0" &&
        t4GuardKv?.changelogMatched === true &&
        lastAssistantContent(t4FollowupRun.messages).includes("RELEASE-OK"),
      `blockReqs=${t4BlockReqs.length}, followupMaxRev=${t4FollowupMaxRev}, audit=${JSON.stringify(t4GuardAudit)}`,
    );

    const t4RejectPtc = await ipcInvoke(app.renderer, "pi-desktop/session/configure", rustV1Session.id, {
      mode: "ptc",
    });
    const rustV1AfterReject = await getSession(app.renderer, rustV1Session.id, 5);

    check(
      "3.4b. [Tier 4 Boundary] Agent-only rust-reviewer@1.0.0 rejects PTC switch with EXPERT_BASE_MODE_NOT_ALLOWED",
      t4RejectPtc?.ok === false &&
        t4RejectPtc?.error?.code === "EXPERT_BASE_MODE_NOT_ALLOWED" &&
        rustV1AfterReject?.mode === "agent",
      `res=${JSON.stringify(t4RejectPtc?.error)}, mode=${rustV1AfterReject?.mode}`,
    );

    // =========================================================================
    // SECTION 4 — Post-Version-Update & Plugin Lifecycle Sending Matrix
    // =========================================================================

    // --- 4a: Smooth Single-Version Upgrade (`cargo-release`: 1.0.0 -> 2.0.0) ---
    const cargoReleaseSession = await createSessionOrThrow(app.renderer, {
      title: "Lifecycle Cargo Release v1->v2",
      mode: "agent",
      providerId,
      modelId,
      permissionMode: "auto",
      projectPath: realAlpha,
      expert: {
        pluginId: "example.rust-auditor",
        expertId: "cargo-release",
        boundVersion: "1.0.0",
      },
    });
    const cargoV1Run = await sendPromptAndWait(
      app.renderer,
      app.control,
      cargoReleaseSession.id,
      "S4:CARGO_V1_PRE_UPGRADE inspect Cargo.toml and run cargo_crate_check before upgrade",
    );
    const cargoV1Reqs = telemetry.filter((r) => r.prompt.includes("S4:CARGO_V1_PRE_UPGRADE"));
    const cargoV1Calls = cargoV1Reqs.at(-1)?.toolCalls ?? [];
    const cargoV1Read = cargoV1Calls.find((c) => c.name === "Read" && c.args?.path === "Cargo.toml");
    const cargoV1Tool = cargoV1Calls.find((c) => c.name === TOOLS.cargoCheck);
    const cargoV1Kv = readKvState(harness.dataDir, cargoReleaseSession.id);

    check(
      "4a-1. Pre-upgrade cargo-release@1.0.0 runs Read(Cargo.toml) + cargo_crate_check v1 + revise -> CARGO-V1-OK",
      Boolean(cargoV1Read?.output?.includes("alpha-rust-service")) &&
        Boolean(cargoV1Tool?.output?.includes("cargo-release-v1")) &&
        cargoV1Kv?.cargoReleaseVersion === "1.0.0" &&
        cargoV1Kv?.lastCrate === "alpha-rust-service" &&
        cargoV1Kv?.lastVerifiedCargoVersion === "1.0.0" &&
        lastAssistantContent(cargoV1Run.messages).includes("CARGO-V1-OK"),
      `kv=${JSON.stringify(cargoV1Kv)}`,
    );

    // Disk Upgrade #1 + Electron Reboot #1:
    //  - Upgrade `cargo-release` 1.0.0 -> 2.0.0 (dropping 1.0.0) in `example.rust-auditor`
    //  - Upgrade `example.sec-ops` with `dropV2: true` (keeping 1.0.0 and 3.0.0, removing 2.0.0)
    await app.shutdown();
    app = null;

    upgradeCargoReleaseToV2OnDisk(rustPluginDir);
    createSecOpsPluginFixture(secOpsDir, { dropV2: true });
    await resyncDevPluginsViaHost(harness, [rustPluginDir, secOpsDir]);

    app = await harness.bootDesktop();
    await waitForExpertsCatalog(
      app.renderer,
      (list) => {
        const cargo = list.find((e) => e.pluginId === "example.rust-auditor" && e.expertId === "cargo-release");
        const sec = list.find((e) => e.pluginId === "example.sec-ops" && e.expertId === "sec-ops");
        return Boolean(
          cargo &&
            cargo.latestVersion === "2.0.0" &&
            Array.isArray(cargo.versions) &&
            !cargo.versions.includes("1.0.0") &&
            sec &&
            Array.isArray(sec.versions) &&
            sec.versions.includes("1.0.0") &&
            sec.versions.includes("3.0.0") &&
            !sec.versions.includes("2.0.0"),
        );
      },
      "cargo-release@2.0.0 and sec-ops (dropV2) reloaded after reboot #1",
    );

    // Browse cargo-release session -> MUST report upgraded WITHOUT mutating DB boundVersion!
    await selectSessionInUI(app.renderer, cargoReleaseSession.id, realAlpha);
    const cargoUpgradeNoticeDom = await app.renderer
      .until(
        () => document.querySelector('[data-testid="expert-upgrade-notice"]')?.textContent?.trim() || null,
        null,
        "expert-upgrade-notice in DOM for cargo-release",
        10_000,
      )
      .catch(() => null);
    const cargoResolveBeforeSend = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: cargoReleaseSession.id,
    });
    const cargoDbBeforeSend = sqliteJson(
      dbPath,
      `SELECT expert_bound_version FROM sessions WHERE id=${sqlEscape(cargoReleaseSession.id)};`,
    )[0];

    check(
      "4a-2. After smooth upgrade + reboot, browsing cargo-release resolves upgraded (1.0.0->2.0.0) + DOM notice while DB boundVersion stays 1.0.0",
      cargoResolveBeforeSend?.data?.resolution?.status === "upgraded" &&
        cargoResolveBeforeSend?.data?.resolution?.fromVersion === "1.0.0" &&
        cargoResolveBeforeSend?.data?.resolution?.version === "2.0.0" &&
        cargoDbBeforeSend?.expert_bound_version === "1.0.0" &&
        Boolean(cargoUpgradeNoticeDom?.includes("1.0.0") && cargoUpgradeNoticeDom?.includes("2.0.0")),
      `resolve=${JSON.stringify(cargoResolveBeforeSend?.data?.resolution)}, dbBefore=${cargoDbBeforeSend?.expert_bound_version}, notice=${cargoUpgradeNoticeDom}`,
    );

    // Send medium tool turn after upgrade -> executes v2 AND lazily updates DB boundVersion = "2.0.0"!
    const cargoV2Run = await sendPromptAndWait(
      app.renderer,
      app.control,
      cargoReleaseSession.id,
      "S4:CARGO_V2_POST_UPGRADE inspect Cargo.toml and run upgraded cargo_crate_check",
    );
    const cargoV2Reqs = telemetry.filter((r) => r.prompt.includes("S4:CARGO_V2_POST_UPGRADE"));
    const cargoV2Calls = cargoV2Reqs.at(-1)?.toolCalls ?? [];
    const cargoV2Read = cargoV2Calls.find((c) => c.name === "Read" && c.args?.path === "Cargo.toml");
    const cargoV2Tool = cargoV2Calls.find((c) => c.name === TOOLS.cargoCheck);
    const cargoV2MaxRev = Math.max(0, ...cargoV2Reqs.map((r) => r.revisionCount));
    const cargoV2Kv = readKvState(harness.dataDir, cargoReleaseSession.id);
    const cargoDbAfterSend = sqliteJson(
      dbPath,
      `SELECT expert_bound_version FROM sessions WHERE id=${sqlEscape(cargoReleaseSession.id)};`,
    )[0];
    const cargoResolvePostSend = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: cargoReleaseSession.id,
    });

    check(
      "4a-3. Sending on cargo-release after upgrade executes Read(Cargo.toml) + v2 tool + revise (CARGO-V2-OK) and lazily updates DB boundVersion=2.0.0",
      Boolean(cargoV2Read?.output?.includes("alpha-rust-service")) &&
        Boolean(cargoV2Tool?.output?.includes("cargo-release-v2-upgraded")) &&
        cargoV2MaxRev >= 1 &&
        cargoV2Kv?.cargoReleaseVersion === "2.0.0" &&
        cargoV2Kv?.lastCrateV2 === "alpha-rust-service" &&
        cargoV2Kv?.lastVerifiedCargoVersion === "2.0.0" &&
        lastAssistantContent(cargoV2Run.messages).includes("CARGO-V2-OK") &&
        cargoDbAfterSend?.expert_bound_version === "2.0.0" &&
        cargoResolvePostSend?.data?.resolution?.status === "exact" &&
        cargoResolvePostSend?.data?.resolution?.version === "2.0.0",
      `maxRev=${cargoV2MaxRev}, dbAfter=${cargoDbAfterSend?.expert_bound_version}, kv=${JSON.stringify(cargoV2Kv)}, postResolve=${JSON.stringify(cargoResolvePostSend?.data?.resolution)}`,
    );

    // --- 4b: 3-Version Selective Middle-Version Removal (`sec-ops` dropV2: true) ---
    const secV1ResolveAfterDrop = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: secV1Session.id,
    });
    const secV1PostDropRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      secV1Session.id,
      "S4:SEC_V1_AFTER_DROP_V2 verify pinned 1.0.0 continues sending",
    );
    const secV1PostDropKv = readKvState(harness.dataDir, secV1Session.id);
    const secV1DbAfter = sqliteJson(
      dbPath,
      `SELECT expert_bound_version FROM sessions WHERE id=${sqlEscape(secV1Session.id)};`,
    )[0];

    check(
      "4b-1. After sec-ops dropV2, sec-ops@1.0.0 stays exact@1.0.0 and keeps executing v1_main_triage (SEC-V1-OK)",
      secV1ResolveAfterDrop?.data?.resolution?.status === "exact" &&
        secV1ResolveAfterDrop?.data?.resolution?.version === "1.0.0" &&
        secV1PostDropKv?.activeVersion === "1.0.0" &&
        secV1PostDropKv?.lastTool === "v1_main_triage" &&
        secV1DbAfter?.expert_bound_version === "1.0.0" &&
        lastAssistantContent(secV1PostDropRun.messages).includes("SEC-V1-OK"),
      `resolve=${JSON.stringify(secV1ResolveAfterDrop?.data?.resolution)}, kv=${JSON.stringify(secV1PostDropKv)}, db=${secV1DbAfter?.expert_bound_version}`,
    );

    const secV2ResolveBefore = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: secV2Session.id,
    });
    const secV2DbBefore = sqliteJson(
      dbPath,
      `SELECT expert_bound_version FROM sessions WHERE id=${sqlEscape(secV2Session.id)};`,
    )[0];

    const secV2HighRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      secV2Session.id,
      "S4:SEC_V2_UPGRADED_HIGH_V3 lazily upgrade 2.0.0->3.0.0 and delegate scanner + remediator",
      90_000,
    );
    const secV2HighReqs = telemetry.filter((r) => r.prompt.includes("S4:SEC_V2_UPGRADED_HIGH_V3"));
    const secV2HighCalls = secV2HighReqs.at(-1)?.toolCalls ?? [];
    const secV2HighCode = secV2HighCalls.find((c) => c.name === "codemode");
    const secV2HighCodeNorm = normalizeCodemodeOutput(secV2HighCode?.output);
    const secV2UpgScanReqs = telemetry.filter((r) => r.prompt.includes("SUBAGENT:S4_UPG_SCANNER"));
    const secV2UpgScanCalls = secV2UpgScanReqs.at(-1)?.toolCalls ?? [];
    const secV2UpgVuln = secV2UpgScanCalls.find((c) => c.name === SEC_OPS_TOOLS.vulnProbe);
    const secV2UpgScanSkill = secV2UpgScanCalls.find(
      (c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secScannerPlaybook,
    );
    const secV2UpgRemReqs = telemetry.filter((r) => r.prompt.includes("SUBAGENT:S4_UPG_REMEDIATOR"));
    const secV2UpgRemTools = new Set(secV2UpgRemReqs[0]?.directTools ?? []);
    const secV2UpgRemHasBuiltin = FORBIDDEN_REMEDIATOR_BUILTINS.some((t) => secV2UpgRemTools.has(t));
    const secV2UpgRemCalls = secV2UpgRemReqs.at(-1)?.toolCalls ?? [];
    const secV2UpgPatch = secV2UpgRemCalls.find((c) => c.name === SEC_OPS_TOOLS.patchVerify);
    const secV2UpgRemSkill = secV2UpgRemCalls.find(
      (c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secRemediatorGuide,
    );
    const secV2HighKv = readKvState(harness.dataDir, secV2Session.id);
    const secV2DbAfter = sqliteJson(
      dbPath,
      `SELECT expert_bound_version FROM sessions WHERE id=${sqlEscape(secV2Session.id)};`,
    )[0];

    check(
      "4b-2. After sec-ops dropV2, sec-ops@2.0.0 resolves upgraded (2.0.0->3.0.0), lazily updates DB on send, and runs HIGH-COMPLEXITY v3 turn (codemode + scanner + remediator)",
      secV2ResolveBefore?.data?.resolution?.status === "upgraded" &&
        secV2ResolveBefore?.data?.resolution?.fromVersion === "2.0.0" &&
        secV2ResolveBefore?.data?.resolution?.version === "3.0.0" &&
        secV2DbBefore?.expert_bound_version === "2.0.0" &&
        secV2DbAfter?.expert_bound_version === "3.0.0" &&
        /"version"\s*:\s*"3\.0\.0"/.test(secV2HighCodeNorm) &&
        Boolean(secV2UpgVuln?.output?.includes("WEAK_TOKEN_PREFIX")) &&
        Boolean(secV2UpgScanSkill?.output?.includes(SECRET_TOKENS.scannerPlaybook)) &&
        !secV2UpgRemHasBuiltin &&
        Boolean(secV2UpgPatch?.output?.includes("CVE-2026-UPG")) &&
        Boolean(secV2UpgRemSkill?.output?.includes(SECRET_TOKENS.remediatorGuide)) &&
        secV2HighKv?.activeVersion === "3.0.0" &&
        secV2HighKv?.lastMainTriage?.target === "upgraded-v2-to-v3" &&
        secV2HighKv?.lastVulnProbe === "src/auth.ts" &&
        secV2HighKv?.lastPatchVerify === "CVE-2026-UPG" &&
        lastAssistantContent(secV2HighRun.messages).includes("SEC-OK"),
      `db=${secV2DbBefore?.expert_bound_version}->${secV2DbAfter?.expert_bound_version}, scannerReqs=${secV2UpgScanReqs.length}, remReqs=${secV2UpgRemReqs.length}, kv=${JSON.stringify(secV2HighKv)}, codeOut=${secV2HighCodeNorm.slice(0, 120)}, last=${lastAssistantContent(secV2HighRun.messages).slice(0, 120)}`,
    );

    // --- 4c: Expert Removed from Upgraded Plugin (`expert_removed`) + Reboot #2 ---
    await app.shutdown();
    app = null;

    removeCargoReleaseFromRustManifest(rustPluginDir);
    await resyncDevPluginsViaHost(harness, [rustPluginDir]);

    app = await harness.bootDesktop();
    await waitForExpertsCatalog(
      app.renderer,
      (list) =>
        list.some((e) => e.pluginId === "example.rust-auditor" && e.expertId === "rust-reviewer") &&
        !list.some((e) => e.pluginId === "example.rust-auditor" && e.expertId === "cargo-release") &&
        list.some((e) => e.pluginId === "example.release-guard" && e.expertId === "release-checklist") &&
        list.some((e) => e.pluginId === "example.sec-ops" && e.expertId === "sec-ops"),
      "cargo-release removed while rust-reviewer/release-checklist/sec-ops remain loaded",
    );

    const cargoRemovedResolve = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: cargoReleaseSession.id,
    });
    const cargoRemovedSend = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: cargoReleaseSession.id,
      content: "S4:CARGO_SHOULD_FAIL_EXPERT_REMOVED",
    });
    await selectSessionInUI(app.renderer, cargoReleaseSession.id, realAlpha);
    const cargoRemovedBanner = await app.renderer
      .until(
        () => document.querySelector('[data-testid="expert-unavailable-banner"]')?.textContent?.trim() || null,
        null,
        "ExpertUnavailableBanner for expert_removed",
        10_000,
      )
      .catch(() => null);

    check(
      "4c-1. Removing cargo-release resolves unavailable (reason=expert_removed), shows unavailable DOM banner, and blocks send (EXPERT_UNAVAILABLE)",
      cargoRemovedResolve?.data?.resolution?.status === "unavailable" &&
        cargoRemovedResolve?.data?.resolution?.reason === "expert_removed" &&
        cargoRemovedSend?.ok === false &&
        cargoRemovedSend?.error?.code === "EXPERT_UNAVAILABLE" &&
        Boolean(cargoRemovedBanner),
      `resolve=${JSON.stringify(cargoRemovedResolve?.data?.resolution)}, sendErr=${cargoRemovedSend?.error?.code}, banner=${Boolean(cargoRemovedBanner)}`,
    );

    // Sibling Experts in the SAME plugin (`rust-reviewer@1.0.0` AND `rust-reviewer@2.0.0`) keep sending cleanly!
    const siblingV1Run = await sendPromptAndWait(
      app.renderer,
      app.control,
      rustV1Session.id,
      "S4:RUST_V1_SIBLING_ALIVE verify v1 sibling unaffected",
    );
    const siblingV2Run = await sendPromptAndWait(
      app.renderer,
      app.control,
      rustV2Session.id,
      "S4:RUST_V2_SIBLING_ALIVE verify v2 sibling unaffected",
    );
    const siblingV2Reqs = telemetry.filter((r) => r.prompt.includes("S4:RUST_V2_SIBLING_ALIVE"));
    const siblingV2CodeNorm = normalizeCodemodeOutput(
      siblingV2Reqs.at(-1)?.toolCalls?.find((c) => c.name === "codemode")?.output,
    );
    const siblingV1Kv = readKvState(harness.dataDir, rustV1Session.id);
    const siblingV2Kv = readKvState(harness.dataDir, rustV2Session.id);

    check(
      "4c-2. Sibling rust-reviewer@1.0.0 (Agent) AND rust-reviewer@2.0.0 (PTC) in example.rust-auditor keep sending cleanly after cargo-release removal",
      lastAssistantContent(siblingV1Run.messages).includes("V1-AUDITED") &&
        Number(siblingV1Kv?.scanCount) >= 2 &&
        lastAssistantContent(siblingV2Run.messages).includes("V2-VERIFIED") &&
        /"engine"\s*:\s*"v2-strict"/.test(siblingV2CodeNorm) &&
        Number(siblingV2Kv?.scanCount) >= 2,
      `v1ScanCount=${siblingV1Kv?.scanCount}, v2ScanCount=${siblingV2Kv?.scanCount}`,
    );

    // --- 4d: Full Plugin Uninstall (`plugin_uninstalled`) & Reinstall Recovery ---
    const uninstallRes = await ipcInvoke(app.renderer, "pi-desktop/plugin/uninstall", "example.release-guard");
    const pluginsAfterUninstall = await ipcInvoke(app.renderer, "pi-desktop/plugin/list");
    const guardStillListed = (pluginsAfterUninstall?.data?.plugins ?? []).some(
      (pl) => pl.id === "example.release-guard",
    );
    const guardDirRemoved = !existsSync(guardInstalledDir);

    const guardUninstalledResolve = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: releaseGuardSession.id,
    });
    const guardUninstalledSend = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: releaseGuardSession.id,
      content: "S4:GUARD_SHOULD_FAIL_PLUGIN_UNINSTALLED",
    });

    await selectSessionInUI(app.renderer, releaseGuardSession.id, realAlpha);
    const guardUninstalledBanner = await app.renderer
      .until(
        () => document.querySelector('[data-testid="expert-unavailable-banner"]')?.textContent?.trim() || null,
        null,
        "ExpertUnavailableBanner for plugin_uninstalled",
        10_000,
      )
      .catch(() => null);

    check(
      "4d-1. Uninstalling non-dev example.release-guard deletes installed dir, resolves unavailable (reason=plugin_uninstalled), renders UI banner, and blocks send (EXPERT_UNAVAILABLE)",
      uninstallRes?.ok === true &&
        !guardStillListed &&
        guardDirRemoved &&
        guardUninstalledResolve?.data?.resolution?.status === "unavailable" &&
        guardUninstalledResolve?.data?.resolution?.reason === "plugin_uninstalled" &&
        guardUninstalledSend?.ok === false &&
        guardUninstalledSend?.error?.code === "EXPERT_UNAVAILABLE" &&
        Boolean(guardUninstalledBanner),
      `uninstallOk=${uninstallRes?.ok}, listed=${guardStillListed}, dirRemoved=${guardDirRemoved}, reason=${guardUninstalledResolve?.data?.resolution?.reason}, sendErr=${guardUninstalledSend?.error?.code}, banner=${Boolean(guardUninstalledBanner)}`,
    );

    // Concurrent plugin (`example.sec-ops`) keeps sending cleanly while `example.release-guard` is uninstalled!
    const secDuringUninstallRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      secV3Session.id,
      "S4:SEC_V3_DURING_UNINSTALL verify sec-ops unaffected by release-guard uninstall",
    );
    const secDuringUninstallKv = readKvState(harness.dataDir, secV3Session.id);

    check(
      "4d-2. example.sec-ops keeps sending cleanly while example.release-guard is uninstalled",
      lastAssistantContent(secDuringUninstallRun.messages).includes("SEC-OK") &&
        secDuringUninstallKv?.lastMainTriage?.target === "while-guard-uninstalled",
      `lastMainTriage=${JSON.stringify(secDuringUninstallKv?.lastMainTriage)}`,
    );

    // Reinstall Recovery: reinstall `example.release-guard` via `plugins.installFromPath` and reboot Electron!
    await app.shutdown();
    app = null;

    const reinstallRes = await installNonDevPluginViaHost(harness, guardPluginDir);

    app = await harness.bootDesktop();
    await waitForExpertsCatalog(
      app.renderer,
      (list) =>
        list.some(
          (e) =>
            e.pluginId === "example.release-guard" &&
            e.expertId === "release-checklist" &&
            e.latestVersion === "1.2.0",
        ),
      "example.release-guard reinstalled and loaded after reboot #3",
    );

    const guardReinstalledResolve = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: releaseGuardSession.id,
    });
    await selectSessionInUI(app.renderer, releaseGuardSession.id, realAlpha);
    const guardBannerGoneAfterReinstall = await app.renderer
      .until(
        () => !document.querySelector('[data-testid="expert-unavailable-banner"]'),
        null,
        "ExpertUnavailableBanner cleared after reinstall",
        10_000,
      )
      .catch(() => false);

    const guardRestoredRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      releaseGuardSession.id,
      "S4:RELEASE_GUARD_REINSTALLED verify sending restored cleanly after reinstall",
    );
    const guardRestoredReqs = telemetry.filter((r) => r.prompt.includes("S4:RELEASE_GUARD_REINSTALLED"));
    const guardRestoredTool = (guardRestoredReqs.at(-1)?.toolCalls ?? []).find(
      (c) => c.name === TOOLS.releaseChangelog,
    );
    const guardRestoredSession = await getSession(app.renderer, releaseGuardSession.id, 50);
    const guardRestoredAllText = allMessagesText(guardRestoredSession?.messages);
    const guardRestoredKv = readKvState(harness.dataDir, releaseGuardSession.id);

    check(
      "4d-3. Reinstalling example.release-guard via plugins.installFromPath clears unavailable banner, resolves exact@1.2.0, and restores sending with history intact",
      reinstallRes?.result?.plugin?.id === "example.release-guard" &&
        existsSync(guardInstalledDir) &&
        guardReinstalledResolve?.data?.resolution?.status === "exact" &&
        guardReinstalledResolve?.data?.resolution?.version === "1.2.0" &&
        Boolean(guardBannerGoneAfterReinstall) &&
        Boolean(guardRestoredTool?.output?.includes("release-guard")) &&
        lastAssistantContent(guardRestoredRun.messages).includes("RELEASE-OK") &&
        guardRestoredAllText.includes("TIER1:RELEASE_GUARD_DIRECT") &&
        guardRestoredAllText.includes("Release Guard restored cleanly after full uninstall + reinstall. RELEASE-OK") &&
        guardRestoredKv?.lastVerifiedGuardVersion === "1.2.0",
      `resolve=${JSON.stringify(guardReinstalledResolve?.data?.resolution)}, bannerGone=${guardBannerGoneAfterReinstall}, installedDir=${existsSync(guardInstalledDir)}, kv=${JSON.stringify(guardRestoredKv)}`,
    );
  } finally {
    if (app) {
      await app.shutdown().catch(() => {});
    }
    await stub.close().catch(() => {});
    harness.cleanup();
  }

  const report = summary("Session Experts Migration, 4-Tier Sending & Lifecycle E2E");
  if (report.failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("FATAL E2E error:", err);
  process.exit(1);
});
