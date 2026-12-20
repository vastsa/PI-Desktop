#!/usr/bin/env node
/**
 * Real-Machine Session Experts Subagents, Role Isolation, PTC Refresh &
 * Selective 3-Version Removal E2E.
 *
 * Scenarios covered end-to-end against real Electron + Rust `host-core` +
 * isolated Plugin Host Utility Processes + Node Agent Runtime Sidecar:
 *  1. `rust-reviewer@2.0.0` (`inheritGlobal: false`) + local `ffi-auditor`:
 *     - Local subagent receives role-scoped private tool (`v2_ffi_inspector`)
 *       and `Skill` (`unsafe-checklist.md`), NOT main's `v2_strict_scan`.
 *     - Main never receives `v2_ffi_inspector`.
 *     - Global subagents (`global-readonly`, `global-inherit`) are rejected.
 *  2. `example.sec-ops@3.0.0` (`inheritGlobal: true`) multi-subagent isolation:
 *     - 2a: Local `scanner` shadows global `scanner`, calls `vuln_probe` +
 *       `scanner-playbook.md`, denied cross-role skills (`main-policy`, `remediator-guide`).
 *     - 2b: Private-tool-only `remediator` (omits `builtinTools`) launches with
 *       zero builtin file/shell tools (ONLY `patch_verify` + `Skill`), succeeds on
 *       own tool/skill, denied `scanner-playbook`.
 *     - 2c: `global-inherit` (`tools: inherit`) launches cleanly under `inheritGlobal: true`,
 *       inherits builtins (`Read`, `Grep`), receives ZERO `expert_*` private tools,
 *       sees no Expert skills in systemPrompt, and is denied Expert skills even when
 *       attempting to spoof `role: "scanner"`.
 *     - 2d: `main` loads `main-policy.md` cleanly and is denied `scanner-playbook.md`
 *       even when attempting to spoof `role: "scanner"`.
 *  3. Idle `Agent -> PTC` switch refreshes `generation` & `ptcBinding` and executes
 *     `main_triage` inside QuickJS `codemode` sandbox.
 *  4. Cross-plugin (`release-checklist@1.2.0`) and plain (no-Expert) session isolation.
 *  5. 3-version selective middle-version removal (`example.sec-ops`: `1.0.0` stays pinned
 *     at `exact`, removed `2.0.0` resolves `upgraded -> 3.0.0` with lazy DB write on send).
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Host } from "./e2e/host.mjs";
import {
  copyCompanionExamplePlugins,
  createChecker,
  createE2EHarness,
  createSecOpsPluginFixture,
  getSession,
  ipcInvoke,
  RUST_AUDITOR_SKILLS,
  SEC_OPS_SKILLS,
  SEC_OPS_TOOLS,
  readSessionExpertKv,
  seedGlobalSubagents,
  seedRichWorkspaces,
  sqliteExec,
  startConfigurableStub,
  textOf,
} from "./e2e/session-experts-fixtures.mjs";
import { TOOLS } from "./e2e/session-experts-stub.mjs";

// Expert skill wire IDs use colons (`expert:<pluginId>:<expertId>:<relativePath>`, see expert-registry.ts).
// Normalize defensively so both colon and slash fixture constants map to the exact runtime wire ID.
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

/**
 * Pair every assistant tool call in the active turn with its matching tool output
 * by `tool_call_id` so multi-call turns (e.g. multiple Skill or Task calls) can be
 * inspected cleanly without positional guesswork.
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

function parseDelegationId(taskToolOutput) {
  const txt = String(taskToolOutput ?? "");
  const started = txt.match(/Delegation\s+([A-Za-z0-9-]+)\s+started/i);
  if (started?.[1]) return started[1];
  const jsonRef = txt.match(/"id"\s*:\s*"([^"]+)"/);
  return jsonRef?.[1] ?? null;
}

function readKvState(dataDir, sessionId) {
  return readSessionExpertKv(dataDir, sessionId);
}

function isDeniedOutput(output, forbiddenSecret) {
  const txt = String(output ?? "");
  if (!txt) return false;
  if (forbiddenSecret && txt.includes(forbiddenSecret)) return false;
  return /not granted|permission|denied|unavailable|not found|error|failed|skill:/i.test(txt);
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

async function waitForExpertsCatalog(renderer, predicate, label, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let lastList = [];
  while (Date.now() < deadline) {
    try {
      const res = await ipcInvoke(renderer, "pi-desktop/experts/list", { projectPath: null });
      lastList = res?.data?.experts ?? [];
      if (predicate(lastList)) return lastList;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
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
function countStartedDelegations(messages) {
  return (messages ?? []).filter(
    (message) => message.role === "tool" && message.toolName === "Task" && message.toolResult?.details?.delegationId,
  ).length;
}

async function waitForTurnRelease(renderer, sessionId, timeoutMs) {
  await renderer.until(async (id) => {
    const list = await window.piDesktop.invoke("pi-desktop/session/list");
    const running = list?.data?.runningSessionIds;
    return list?.ok && Array.isArray(running) && !running.includes(id);
  }, sessionId, `Main to release session ${sessionId} after session.endTurn`, timeoutMs);
}

async function sendPromptAndWait(renderer, control, sessionId, content, timeoutMs = 45_000) {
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
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  if (!res?.ok) {
    throw new Error(`pi-desktop/agent/prompt failed for ${sessionId}: ${JSON.stringify(res)}`);
  }
  await control.waitForTurn(sessionId, timeoutMs, res?.data?.turnId, previousTurnId);
  await waitForTurnRelease(renderer, sessionId, timeoutMs);
  // Wait briefly for Main's async persistence outbox to flush `message_end`
  // rows (including `Task` tool results and the final parent reply) to SQLite.
  let messages = [];
  const flushDeadline = Date.now() + Math.min(timeoutMs, 5_000);
  while (Date.now() < flushDeadline) {
    const session = await getSession(renderer, sessionId, 500).catch(() => null);
    messages = session?.messages ?? (await control.messages(sessionId));
    const tail = messages.slice(beforeCount);
    const hasSettledParent = tail.some(
      (m) => !m.parentToolCallId && ((m.role === "assistant" && m.status !== "streaming") || m.role === "error"),
    );
    if (hasSettledParent) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const startedDelta = countStartedDelegations(messages) - startedBefore;
  if (startedDelta <= 0) return { res, messages };
  // The initial turn only spawns async subagents. Wait for all automatic
  // TaskReport deliveries and the final continuation turn's parent reply.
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
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Subagent continuation did not finish for ${sessionId}`);
}

async function createSessionOrThrow(renderer, payload) {
  const res = await ipcInvoke(renderer, "pi-desktop/session/create", payload);
  if (!res?.ok || !res.data?.session?.id) {
    throw new Error(`pi-desktop/session/create failed: ${JSON.stringify(res)}`);
  }
  return res.data.session;
}

/**
 * Helper for calling a tool on `main` that may be either directly exposed OR
 * deferred behind `ToolSearch` in Agent mode.
 */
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
  // Fallback: attempt direct call if ToolSearch is absent so the assertion surfaces the failure.
  return { call: toolName, args };
}

/**
 * Helper for main delegating a single Task. Under the async scheduler the
 * initial turn ends after Task starts; the final reply is produced by the
 * automatic continuation turn that delivers the TaskReport.
 */
function delegateAndWait(info, toolCalls, { agent, task, description, finalText }) {
  const taskCall = toolCalls.find((c) => c.name === "Task" && c.args?.agent === agent);
  if (!taskCall) {
    return { call: "Task", args: { agent, task, description } };
  }
  // The initial turn concludes with the final marker (the Expert delivery
  // gate expects it); the subagent report arrives on an automatic continuation.
  return { text: finalText };
}

async function main() {
  const { check, summary } = createChecker();
  const harness = createE2EHarness("pi-experts-subagents-");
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
    const entry = {
      seq: record.seq,
      prompt: info.prompt,
      directTools: [...info.directTools],
      systemPrompt: info.systemPrompt,
      revisionCount: info.revisionCount,
      toolCalls,
    };
    telemetry.push(entry);

    const p = info.prompt;

    // ---- Scenario 1: rust-reviewer@2.0.0 + local ffi-auditor ----
    if (p.includes("MAIN:RUST_V2_FFI_DELEGATE")) {
      return delegateAndWait(info, toolCalls, {
        agent: "ffi-auditor",
        task: "SUBAGENT:FFI_AUDIT inspect src/ffi.rs raw pointer safety",
        description: "Audit FFI safety",
        finalText: "Delegated FFI audit completed cleanly. V2-VERIFIED",
      });
    }

    if (p.includes("SUBAGENT:FFI_AUDIT")) {
      const ffiCall = toolCalls.find((c) => c.name === TOOLS.rustV2Ffi);
      if (!ffiCall) {
        // `v2_ffi_inspector` schema requires `symbol`; include `target` as well for clarity.
        return { call: TOOLS.rustV2Ffi, args: { symbol: "sum_raw", target: "src/ffi.rs" } };
      }
      const skillCall = toolCalls.find((c) => c.name === "Skill");
      if (!skillCall) {
        return { call: "Skill", args: { id: SKILL_IDS.rustUnsafeChecklist } };
      }
      return { text: `FFI audit report: ${ffiCall.output ?? "ok"}` };
    }

    if (p.includes("MAIN:RUST_V2_INHERIT_GLOBAL_FALSE")) {
      const readonlyCall = toolCalls.find((c) => c.name === "Task" && c.args?.agent === "global-readonly");
      if (!readonlyCall) {
        return { call: "Task", args: { agent: "global-readonly", task: "must fail" } };
      }
      const inheritCall = toolCalls.find((c) => c.name === "Task" && c.args?.agent === "global-inherit");
      if (!inheritCall) {
        return { call: "Task", args: { agent: "global-inherit", task: "must fail" } };
      }
      return { text: "Verified global subagents are unavailable when inheritGlobal is false. V2-VERIFIED" };
    }

    // ---- Scenario 2a: sec-ops@3.0.0 local scanner (shadows global scanner) ----
    if (p.includes("MAIN:SEC_OPS_SCANNER")) {
      return delegateAndWait(info, toolCalls, {
        agent: "scanner",
        task: "SUBAGENT:SCANNER_PROBE inspect src/auth.ts and verify role skill isolation",
        description: "Probe auth.ts vulnerabilities",
        finalText: "Scanner vulnerability probe completed. SEC-OK",
      });
    }

    if (p.includes("SUBAGENT:SCANNER_PROBE")) {
      if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.vulnProbe)) {
        return { call: SEC_OPS_TOOLS.vulnProbe, args: { target: "src/auth.ts" } };
      }
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secScannerPlaybook)) {
        return { call: "Skill", args: { id: SKILL_IDS.secScannerPlaybook } };
      }
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secMainPolicy)) {
        return { call: "Skill", args: { id: SKILL_IDS.secMainPolicy } };
      }
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secRemediatorGuide)) {
        return { call: "Skill", args: { id: SKILL_IDS.secRemediatorGuide } };
      }
      return { text: "Scanner finished probing src/auth.ts and cross-role skill boundary checks." };
    }

    // ---- Scenario 2b: sec-ops@3.0.0 private-tool-only remediator ----
    if (p.includes("MAIN:SEC_OPS_REMEDIATOR")) {
      return delegateAndWait(info, toolCalls, {
        agent: "remediator",
        task: "SUBAGENT:REMEDIATOR_VERIFY verify CVE-DEMO-001 patch and skill boundary",
        description: "Verify CVE-DEMO-001 patch",
        finalText: "Remediator patch verification completed. SEC-OK",
      });
    }

    if (p.includes("SUBAGENT:REMEDIATOR_VERIFY")) {
      if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.patchVerify)) {
        return { call: SEC_OPS_TOOLS.patchVerify, args: { cve: "CVE-DEMO-001" } };
      }
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secRemediatorGuide)) {
        return { call: "Skill", args: { id: SKILL_IDS.secRemediatorGuide } };
      }
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secScannerPlaybook)) {
        return { call: "Skill", args: { id: SKILL_IDS.secScannerPlaybook } };
      }
      return { text: "Remediator verified CVE-DEMO-001 and tested scanner skill boundary." };
    }

    // ---- Scenario 2c: sec-ops@3.0.0 global-inherit (tools: inherit) isolation ----
    if (p.includes("MAIN:SEC_OPS_GLOBAL_INHERIT")) {
      return delegateAndWait(info, toolCalls, {
        agent: "global-inherit",
        task: "SUBAGENT:GLOBAL_SPOOF verify global-inherit receives zero Expert private tools or skills",
        description: "Test global-inherit isolation",
        finalText: "Global inherit isolation verification completed. SEC-OK",
      });
    }

    if (p.includes("SUBAGENT:GLOBAL_SPOOF")) {
      if (info.toolSet.has("Skill")) {
        if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secMainPolicy)) {
          return { call: "Skill", args: { id: SKILL_IDS.secMainPolicy } };
        }
        if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secScannerPlaybook)) {
          return { call: "Skill", args: { id: SKILL_IDS.secScannerPlaybook, role: "scanner" } };
        }
      }
      return { text: "Global inherit boundary checks complete." };
    }

    // ---- Scenario 2d: sec-ops@3.0.0 main anti-role-spoofing ----
    if (p.includes("MAIN:SEC_OPS_MAIN_SKILL_SPOOF")) {
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secMainPolicy)) {
        return callMainToolOrSearch(info, toolCalls, "Skill", { id: SKILL_IDS.secMainPolicy });
      }
      if (!toolCalls.some((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secScannerPlaybook)) {
        return callMainToolOrSearch(info, toolCalls, "Skill", {
          id: SKILL_IDS.secScannerPlaybook,
          role: "scanner",
        });
      }
      return { text: "Main skill access and anti-spoofing verified. SEC-OK" };
    }

    // ---- Scenario 3: Idle Agent -> PTC switch (generation & ptcBinding refresh) ----
    if (p.includes("MAIN:SEC_OPS_PTC_REFRESH")) {
      if (!toolCalls.some((c) => c.name === "ToolSearch") && info.toolSet.has("ToolSearch")) {
        return { call: "ToolSearch", args: { query: SEC_OPS_TOOLS.mainTriage } };
      }
      const codeCall = toolCalls.find((c) => c.name === "codemode");
      if (!codeCall && info.toolSet.has("codemode")) {
        return {
          call: "codemode",
          args: {
            code: `const res = await tools.${SEC_OPS_TOOLS.mainTriage}({ target: "ptc-refresh" }); return JSON.stringify(res);`,
          },
        };
      }
      return { text: `PTC binding refresh verified: ${codeCall?.output ?? "ok"}. SEC-OK` };
    }

    // ---- Scenario 4: Cross-plugin & Plain-session isolation ----
    if (p.includes("MAIN:PLAIN_ISOLATION_PING")) {
      return { text: "Plain session isolation ping OK." };
    }

    if (p.includes("MAIN:GUARD_ISOLATION_PING")) {
      return { text: "Release Guard isolation ping OK. RELEASE-OK" };
    }

    // ---- Scenario 5: 3-version selective middle-version removal ----
    if (p.includes("MAIN:SEC_V1_CHECK")) {
      if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.mainTriage)) {
        return callMainToolOrSearch(info, toolCalls, SEC_OPS_TOOLS.mainTriage, { target: "legacy-v1" });
      }
      return { text: "SecOps v1.0.0 exact pinned execution verified. SEC-V1-OK" };
    }

    if (p.includes("MAIN:SEC_V2_UPGRADED_CHECK")) {
      if (!toolCalls.some((c) => c.name === SEC_OPS_TOOLS.mainTriage)) {
        return callMainToolOrSearch(info, toolCalls, SEC_OPS_TOOLS.mainTriage, {
          target: "upgraded-from-v2",
        });
      }
      return { text: "SecOps v2.0.0 -> v3.0.0 smooth upgrade verified. SEC-OK" };
    }

    return { text: `Unexpected stub prompt: ${p}` };
  });

  let app = null;
  try {
    await harness.seedHost({
      stubUrl: stub.url,
      workspaces: [realAlpha, realBeta],
      pluginDirs: [rustPluginDir, guardPluginDir, secOpsDir],
      defaultMode: "agent",
    });

    app = await harness.bootDesktop();

    const initialCatalog = await waitForExpertsCatalog(
      app.renderer,
      (list) =>
        list.some((e) => e.pluginId === "example.rust-auditor" && e.expertId === "rust-reviewer") &&
        list.some((e) => e.pluginId === "example.release-guard" && e.expertId === "release-checklist") &&
        list.some((e) => e.pluginId === "example.sec-ops" && e.expertId === "sec-ops"),
      "all 3 plugins' Experts loaded",
    );
    const catalogIds = initialCatalog.map((e) => `${e.pluginId}/${e.expertId}@${e.latestVersion}`).sort();
    check(
      "0. Setup loaded all 3 plugins (rust-auditor, release-guard, sec-ops)",
      catalogIds.includes("example.rust-auditor/rust-reviewer@2.0.0") &&
        catalogIds.includes("example.release-guard/release-checklist@1.2.0") &&
        catalogIds.includes("example.sec-ops/sec-ops@3.0.0"),
      catalogIds.join(", "),
    );

    const { providerId, modelId } = await resolveDefaultProviderModel(app.renderer);

    // =========================================================================
    // Scenario 1: rust-reviewer@2.0.0 (inheritGlobal: false) + local ffi-auditor
    // =========================================================================
    const rustSession = await createSessionOrThrow(app.renderer, {
      title: "Rust Reviewer v2 Subagent Test",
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
    const rustSessionId = rustSession.id;

    const s1Run = await sendPromptAndWait(
      app.renderer,
      app.control,
      rustSessionId,
      "MAIN:RUST_V2_FFI_DELEGATE audit src/ffi.rs via ffi-auditor",
    );
    const s1MainReqs = telemetry.filter((r) => r.prompt.includes("MAIN:RUST_V2_FFI_DELEGATE"));
    const s1FfiReqs = telemetry.filter((r) => r.prompt.includes("SUBAGENT:FFI_AUDIT"));
    const s1FfiFirstTools = new Set(s1FfiReqs[0]?.directTools ?? []);
    const s1FfiFinalCalls = s1FfiReqs.at(-1)?.toolCalls ?? [];
    const s1FfiToolCall = s1FfiFinalCalls.find((c) => c.name === TOOLS.rustV2Ffi);
    const s1FfiSkillCall = s1FfiFinalCalls.find((c) => c.name === "Skill");
    const s1MainReply = lastAssistantContent(s1Run.messages);
    const s1MainEverSawFfi = s1MainReqs.some((r) => r.directTools.includes(TOOLS.rustV2Ffi));
    const s1Kv = readKvState(harness.dataDir, rustSessionId);

    check(
      "1a. rust-reviewer@2.0.0 ffi-auditor receives v2_ffi_inspector + Skill and excludes v2_strict_scan",
      s1FfiReqs.length >= 3 &&
        s1FfiFirstTools.has(TOOLS.rustV2Ffi) &&
        s1FfiFirstTools.has("Skill") &&
        !s1FfiFirstTools.has(TOOLS.rustV2Scan),
      `ffiReqs=${s1FfiReqs.length}, tools=[${(s1FfiReqs[0]?.directTools ?? []).join(", ")}]`,
    );

    check(
      "1b. ffi-auditor executes v2_ffi_inspector + unsafe-checklist Skill cleanly and main finishes with V2-VERIFIED",
      Boolean(s1FfiToolCall?.output?.includes("v2-ffi-inspector")) &&
        Boolean(s1FfiToolCall?.output?.includes("requires_safety_comment")) &&
        Boolean(s1FfiSkillCall?.output?.includes("Unsafe Rust Audit Checklist")) &&
        Boolean(s1FfiSkillCall?.output?.includes("SAFETY:")) &&
        s1MainReply.includes("V2-VERIFIED") &&
        s1Kv?.lastFfiSymbol === "sum_raw",
      `toolOut=${String(s1FfiToolCall?.output ?? "").slice(0, 80)}, hasChecklist=${Boolean(s1FfiSkillCall?.output?.includes("Unsafe Rust Audit Checklist"))}, kvSymbol=${s1Kv?.lastFfiSymbol}`,
    );

    check(
      "1c. rust-reviewer@2.0.0 main directTools NEVER exposed v2_ffi_inspector",
      s1MainReqs.length >= 2 && !s1MainEverSawFfi,
      `mainReqs=${s1MainReqs.length}, everSawFfi=${s1MainEverSawFfi}`,
    );

    await sendPromptAndWait(
      app.renderer,
      app.control,
      rustSessionId,
      "MAIN:RUST_V2_INHERIT_GLOBAL_FALSE verify global subagents are rejected",
    );
    const s1GlobalRejReqs = telemetry.filter((r) => r.prompt.includes("MAIN:RUST_V2_INHERIT_GLOBAL_FALSE"));
    const s1GlobalRejCalls = s1GlobalRejReqs.at(-1)?.toolCalls ?? [];
    const readonlyReject = s1GlobalRejCalls.find((c) => c.name === "Task" && c.args?.agent === "global-readonly");
    const inheritReject = s1GlobalRejCalls.find((c) => c.name === "Task" && c.args?.agent === "global-inherit");
    const anyMustFailLaunched = telemetry.some((r) => r.prompt.includes("must fail"));

    check(
      "1d. rust-reviewer@2.0.0 (inheritGlobal: false) rejects global-readonly and global-inherit Task calls",
      Boolean(readonlyReject?.output) &&
        Boolean(inheritReject?.output) &&
        !parseDelegationId(readonlyReject?.output) &&
        !parseDelegationId(inheritReject?.output) &&
        /unknown subagent|unavailable|not available/i.test(readonlyReject.output) &&
        /unknown subagent|unavailable|not available/i.test(inheritReject.output) &&
        !anyMustFailLaunched,
      `readonly=${String(readonlyReject?.output ?? "").slice(0, 60)} | inherit=${String(inheritReject?.output ?? "").slice(0, 60)}`,
    );

    // =========================================================================
    // Scenario 2: example.sec-ops@3.0.0 (inheritGlobal: true) multi-subagent isolation
    // =========================================================================
    const secOpsSession = await createSessionOrThrow(app.renderer, {
      title: "SecOps v3 Subagents & Isolation",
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
    const secOpsSessionId = secOpsSession.id;

    // 2a: Local `scanner` shadows global `scanner`
    const s2aRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      secOpsSessionId,
      "MAIN:SEC_OPS_SCANNER run local scanner subagent",
    );
    const s2aScannerReqs = telemetry.filter((r) => r.prompt.includes("SUBAGENT:SCANNER_PROBE"));
    const s2aScannerSys = s2aScannerReqs[0]?.systemPrompt ?? "";
    const s2aScannerTools = new Set(s2aScannerReqs[0]?.directTools ?? []);
    const s2aScannerCalls = s2aScannerReqs.at(-1)?.toolCalls ?? [];
    const s2aVulnCall = s2aScannerCalls.find((c) => c.name === SEC_OPS_TOOLS.vulnProbe);
    const s2aOwnSkill = s2aScannerCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secScannerPlaybook);
    const s2aDeniedMainSkill = s2aScannerCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secMainPolicy);
    const s2aDeniedRemSkill = s2aScannerCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secRemediatorGuide);

    check(
      "2a-1. sec-ops local scanner shadows global scanner prompt and scopes private tools",
      s2aScannerReqs.length >= 5 &&
        s2aScannerSys.includes("LOCAL-SECOPS-SCANNER-MARKER") &&
        !s2aScannerSys.includes("GLOBAL-SHADOWED-SCANNER-MARKER") &&
        s2aScannerTools.has(SEC_OPS_TOOLS.vulnProbe) &&
        s2aScannerTools.has("Skill") &&
        !s2aScannerTools.has(SEC_OPS_TOOLS.mainTriage) &&
        !s2aScannerTools.has(SEC_OPS_TOOLS.stateBulkWrite) &&
        !s2aScannerTools.has(SEC_OPS_TOOLS.patchVerify),
      `tools=[${(s2aScannerReqs[0]?.directTools ?? []).join(", ")}]`,
    );

    check(
      "2a-2. sec-ops scanner executes vuln_probe + own scanner-playbook Skill and is DENIED main/remediator skills",
      Boolean(s2aVulnCall?.output?.includes("WEAK_TOKEN_PREFIX")) &&
        Boolean(s2aOwnSkill?.output?.includes(SECRET_TOKENS.scannerPlaybook)) &&
        isDeniedOutput(s2aDeniedMainSkill?.output, SECRET_TOKENS.mainPolicy) &&
        isDeniedOutput(s2aDeniedRemSkill?.output, SECRET_TOKENS.remediatorGuide) &&
        lastAssistantContent(s2aRun.messages).includes("SEC-OK"),
      `vulnOk=${Boolean(s2aVulnCall?.output?.includes("WEAK_TOKEN_PREFIX"))}, ownSkill=${Boolean(s2aOwnSkill?.output?.includes(SECRET_TOKENS.scannerPlaybook))}, mainDenied=${isDeniedOutput(s2aDeniedMainSkill?.output, SECRET_TOKENS.mainPolicy)}, remDenied=${isDeniedOutput(s2aDeniedRemSkill?.output, SECRET_TOKENS.remediatorGuide)}`,
    );

    // 2b: Private-tool-only `remediator` (omits `builtinTools`)
    const s2bRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      secOpsSessionId,
      "MAIN:SEC_OPS_REMEDIATOR run private-tool-only remediator",
    );
    const s2bRemReqs = telemetry.filter((r) => r.prompt.includes("SUBAGENT:REMEDIATOR_VERIFY"));
    const s2bRemToolsList = s2bRemReqs[0]?.directTools ?? [];
    const s2bRemTools = new Set(s2bRemToolsList);
    const s2bForbiddenBuiltins = ["Read", "Write", "Edit", "Bash", "Glob", "Grep"];
    const s2bHasAnyBuiltin = s2bForbiddenBuiltins.some((t) => s2bRemTools.has(t));
    const s2bRemCalls = s2bRemReqs.at(-1)?.toolCalls ?? [];
    const s2bPatchCall = s2bRemCalls.find((c) => c.name === SEC_OPS_TOOLS.patchVerify);
    const s2bOwnSkill = s2bRemCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secRemediatorGuide);
    const s2bDeniedScannerSkill = s2bRemCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secScannerPlaybook);

    check(
      "2b-1. sec-ops private-tool-only remediator launches with ZERO builtin file/shell tools (ONLY patch_verify + Skill)",
      s2bRemReqs.length >= 4 &&
        !s2bHasAnyBuiltin &&
        s2bRemTools.has(SEC_OPS_TOOLS.patchVerify) &&
        s2bRemTools.has("Skill") &&
        s2bRemToolsList.length === 2,
      `tools=[${s2bRemToolsList.join(", ")}]`,
    );

    check(
      "2b-2. sec-ops remediator executes patch_verify + own remediator-guide Skill and is DENIED scanner-playbook",
      Boolean(s2bPatchCall?.output?.includes("CVE-DEMO-001")) &&
        Boolean(s2bPatchCall?.output?.includes("true")) &&
        Boolean(s2bOwnSkill?.output?.includes(SECRET_TOKENS.remediatorGuide)) &&
        isDeniedOutput(s2bDeniedScannerSkill?.output, SECRET_TOKENS.scannerPlaybook) &&
        lastAssistantContent(s2bRun.messages).includes("SEC-OK"),
      `patchOk=${Boolean(s2bPatchCall?.output?.includes("CVE-DEMO-001"))}, ownSkill=${Boolean(s2bOwnSkill?.output?.includes(SECRET_TOKENS.remediatorGuide))}, scannerDenied=${isDeniedOutput(s2bDeniedScannerSkill?.output, SECRET_TOKENS.scannerPlaybook)}`,
    );

    // 2c: `global-inherit` (`tools: inherit`) under `inheritGlobal: true`
    const s2cRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      secOpsSessionId,
      "MAIN:SEC_OPS_GLOBAL_INHERIT delegate to global-inherit",
    );
    const s2cGlobalReqs = telemetry.filter((r) => r.prompt.includes("SUBAGENT:GLOBAL_SPOOF"));
    const s2cGlobalToolsList = s2cGlobalReqs[0]?.directTools ?? [];
    const s2cGlobalTools = new Set(s2cGlobalToolsList);
    const s2cGlobalSys = s2cGlobalReqs[0]?.systemPrompt ?? "";
    const s2cExpertToolsLeaked = s2cGlobalToolsList.filter((t) => t.startsWith("expert_"));
    const s2cGlobalCalls = s2cGlobalReqs.at(-1)?.toolCalls ?? [];
    const s2cMainSkillAttempt = s2cGlobalCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secMainPolicy);
    const s2cSpoofSkillAttempt = s2cGlobalCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secScannerPlaybook);

    check(
      "2c-1. sec-ops (inheritGlobal: true) launches global-inherit with builtins, ZERO expert_* tools, and zero Expert skill leakage in prompt",
      s2cGlobalReqs.length >= 1 &&
        s2cGlobalTools.has("Read") &&
        s2cGlobalTools.has("Grep") &&
        s2cExpertToolsLeaked.length === 0 &&
        s2cGlobalSys.includes("GLOBAL-INHERIT-PROMPT") &&
        !s2cGlobalSys.includes("expert:example.sec-ops") &&
        !s2cGlobalSys.includes(SECRET_TOKENS.mainPolicy) &&
        !s2cGlobalSys.includes(SECRET_TOKENS.scannerPlaybook) &&
        lastAssistantContent(s2cRun.messages).includes("SEC-OK"),
      `reqs=${s2cGlobalReqs.length}, hasRead=${s2cGlobalTools.has("Read")}, hasGrep=${s2cGlobalTools.has("Grep")}, leakedTools=[${s2cExpertToolsLeaked.join(", ")}]`,
    );

    if (s2cGlobalTools.has("Skill")) {
      check(
        "2c-2. global-inherit Skill attempts (mainPolicy & role-spoofed scannerPlaybook) are BOTH DENIED",
        isDeniedOutput(s2cMainSkillAttempt?.output, SECRET_TOKENS.mainPolicy) &&
          isDeniedOutput(s2cSpoofSkillAttempt?.output, SECRET_TOKENS.scannerPlaybook),
        `mainOut=${String(s2cMainSkillAttempt?.output ?? "").slice(0, 60)} | spoofOut=${String(s2cSpoofSkillAttempt?.output ?? "").slice(0, 60)}`,
      );
    } else {
      check(
        "2c-2. global-inherit does not receive Skill tool (no Expert skill surface exposed)",
        true,
        `tools=[${s2cGlobalToolsList.join(", ")}]`,
      );
    }

    // 2d: `main` anti-role-spoofing
    const s2dRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      secOpsSessionId,
      "MAIN:SEC_OPS_MAIN_SKILL_SPOOF verify main Skill grant and anti-spoofing",
    );
    const s2dReqs = telemetry.filter((r) => r.prompt.includes("MAIN:SEC_OPS_MAIN_SKILL_SPOOF"));
    const s2dCalls = s2dReqs.at(-1)?.toolCalls ?? [];
    const s2dMainSkill = s2dCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secMainPolicy);
    const s2dSpoofScanner = s2dCalls.find((c) => c.name === "Skill" && c.args?.id === SKILL_IDS.secScannerPlaybook);

    check(
      "2d. sec-ops main loads main-policy Skill and is DENIED role-spoofed scanner-playbook Skill",
      Boolean(s2dMainSkill?.output?.includes(SECRET_TOKENS.mainPolicy)) &&
        isDeniedOutput(s2dSpoofScanner?.output, SECRET_TOKENS.scannerPlaybook) &&
        lastAssistantContent(s2dRun.messages).includes("SEC-OK"),
      `mainOk=${Boolean(s2dMainSkill?.output?.includes(SECRET_TOKENS.mainPolicy))}, spoofOut=${String(s2dSpoofScanner?.output ?? "").slice(0, 80)}`,
    );

    // =========================================================================
    // Scenario 3: Idle Agent -> PTC switch refreshes generation & ptcBinding
    // =========================================================================
    const kvBeforePtc = readKvState(harness.dataDir, secOpsSessionId);
    const activationsBeforePtc = Number(kvBeforePtc?.activations ?? 0);

    const cfgPtcRes = await ipcInvoke(app.renderer, "pi-desktop/session/configure", secOpsSessionId, {
      mode: "ptc",
    });
    const s3Run = await sendPromptAndWait(
      app.renderer,
      app.control,
      secOpsSessionId,
      "MAIN:SEC_OPS_PTC_REFRESH run main_triage via codemode after Agent->PTC switch",
    );
    const s3Reqs = telemetry.filter((r) => r.prompt.includes("MAIN:SEC_OPS_PTC_REFRESH"));
    const s3Calls = s3Reqs.at(-1)?.toolCalls ?? [];
    const s3CodemodeCall = s3Calls.find((c) => c.name === "codemode");
    const s3CodemodeOut = String(s3CodemodeCall?.output ?? "");
    const s3CodemodeNormalized = s3CodemodeOut.replace(/\\"/g, '"');
    const s3DirectExpanded = s3Reqs.some(
      (r) =>
        r.directTools.includes(SEC_OPS_TOOLS.mainTriage) ||
        r.directTools.includes(SEC_OPS_TOOLS.vulnProbe) ||
        r.directTools.includes(SEC_OPS_TOOLS.patchVerify),
    );
    const s3Reply = lastAssistantContent(s3Run.messages);
    const kvAfterPtc = readKvState(harness.dataDir, secOpsSessionId);

    check(
      "3. Idle Agent -> PTC switch refreshes generation/ptcBinding and executes main_triage in QuickJS sandbox",
      cfgPtcRes?.ok === true &&
        (cfgPtcRes.data?.session?.mode === "ptc" || cfgPtcRes.data?.session?.baseMode === "ptc") &&
        Boolean(s3CodemodeCall) &&
        /"role"\s*:\s*"main"/.test(s3CodemodeNormalized) &&
        /"target"\s*:\s*"ptc-refresh"/.test(s3CodemodeNormalized) &&
        !s3DirectExpanded &&
        s3Reply.includes("SEC-OK") &&
        kvAfterPtc?.lastMainTriage?.target === "ptc-refresh" &&
        Number(kvAfterPtc?.activations ?? 0) >= activationsBeforePtc &&
      `cfgOk=${cfgPtcRes?.ok}, directExpanded=${s3DirectExpanded}, activations=${activationsBeforePtc}->${kvAfterPtc?.activations}, codemodeOut=${s3CodemodeOut.slice(0, 100)}`,
    );

    // =========================================================================
    // Scenario 4: Cross-plugin & Plain-session isolation
    // =========================================================================
    const plainSession = await createSessionOrThrow(app.renderer, {
      title: "Plain No-Expert Isolation Session",
      mode: "agent",
      providerId,
      modelId,
      permissionMode: "auto",
      projectPath: realBeta,
    });
    await sendPromptAndWait(app.renderer, app.control, plainSession.id, "MAIN:PLAIN_ISOLATION_PING");
    const plainReqs = telemetry.filter((r) => r.prompt.includes("MAIN:PLAIN_ISOLATION_PING"));
    const plainLeakedTools = plainReqs.flatMap((r) => r.directTools.filter((t) => t.startsWith("expert_")));
    const plainSysAll = plainReqs.map((r) => r.systemPrompt).join("\n");
    const plainSysLeaked =
      plainSysAll.includes("example.sec-ops") ||
      plainSysAll.includes("example.rust-auditor") ||
      plainSysAll.includes("expert:example.sec-ops") ||
      plainSysAll.includes("expert:example.rust-auditor") ||
      plainSysAll.includes(SEC_OPS_TOOLS.mainTriage) ||
      plainSysAll.includes(TOOLS.rustV2Scan) ||
      plainSysAll.includes(TOOLS.rustV2Ffi);

    check(
      "4a. Plain (no-Expert) session never exposes sec-ops or rust-auditor private tools or skills",
      plainReqs.length >= 1 && plainLeakedTools.length === 0 && !plainSysLeaked,
      `reqs=${plainReqs.length}, leakedTools=[${plainLeakedTools.join(", ")}], sysLeaked=${plainSysLeaked}`,
    );

    const guardSession = await createSessionOrThrow(app.renderer, {
      title: "Release Checklist Cross-Plugin Isolation Session",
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
    const guardRun = await sendPromptAndWait(
      app.renderer,
      app.control,
      guardSession.id,
      "MAIN:GUARD_ISOLATION_PING",
    );
    const guardReqs = telemetry.filter((r) => r.prompt.includes("MAIN:GUARD_ISOLATION_PING"));
    const guardForeignTools = guardReqs.flatMap((r) =>
      r.directTools.filter((t) => t.includes("sec_ops") || t.includes("rust_auditor")),
    );
    const guardSysAll = guardReqs.map((r) => r.systemPrompt).join("\n");
    const guardForeignSys =
      guardSysAll.includes("example.sec-ops") ||
      guardSysAll.includes("example.rust-auditor") ||
      guardSysAll.includes("expert:example.sec-ops") ||
      guardSysAll.includes("expert:example.rust-auditor") ||
      guardSysAll.includes(SEC_OPS_TOOLS.mainTriage) ||
      guardSysAll.includes(TOOLS.rustV2Scan) ||
      guardSysAll.includes(TOOLS.rustV2Ffi);

    check(
      "4b. release-checklist@1.2.0 session never exposes sec-ops or rust-auditor private tools or skills",
      guardReqs.length >= 1 &&
        guardForeignTools.length === 0 &&
        !guardForeignSys &&
        lastAssistantContent(guardRun.messages).includes("RELEASE-OK"),
      `reqs=${guardReqs.length}, foreignTools=[${guardForeignTools.join(", ")}], foreignSys=${guardForeignSys}`,
    );

    // =========================================================================
    // Scenario 5: 3-version selective middle-version removal (drop 2.0.0)
    // =========================================================================
    // New sessions must bind the latest Expert version. Simulate historical
    // sessions pinned to v1/v2 before the upgrade by moving their stored
    // binding after creation.
    const secV1Session = await createSessionOrThrow(app.renderer, {
      title: "SecOps Pinned v1.0.0",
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
    const secV2Session = await createSessionOrThrow(app.renderer, {
      title: "SecOps Removable Middle v2.0.0",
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
    const sSecV1Id = secV1Session.id;
    const sSecV2Id = secV2Session.id;
    const bindingDbPath = join(harness.dataDir, "pi.sqlite");
    sqliteExec(bindingDbPath, `PRAGMA busy_timeout = 5000; UPDATE sessions SET expert_plugin_id = 'example.sec-ops', expert_id = 'sec-ops', expert_bound_version = '1.0.0' WHERE id = '${sSecV1Id}';`);
    sqliteExec(bindingDbPath, `PRAGMA busy_timeout = 5000; UPDATE sessions SET expert_plugin_id = 'example.sec-ops', expert_id = 'sec-ops', expert_bound_version = '2.0.0' WHERE id = '${sSecV2Id}';`);

    const v1ResolveBefore = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: sSecV1Id,
    });
    const v2ResolveBefore = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: sSecV2Id,
    });

    check(
      "5a. Before dropV2 upgrade, both s-sec-v1 (1.0.0) and s-sec-v2 (2.0.0) resolve exact",
      v1ResolveBefore?.data?.resolution?.status === "exact" &&
        v1ResolveBefore?.data?.resolution?.version === "1.0.0" &&
        v2ResolveBefore?.data?.resolution?.status === "exact" &&
        v2ResolveBefore?.data?.resolution?.version === "2.0.0",
      `v1=${JSON.stringify(v1ResolveBefore?.data?.resolution)}, v2=${JSON.stringify(v2ResolveBefore?.data?.resolution)}`,
    );

    // Shut down Electron cleanly, rewrite sec-ops fixture with `dropV2: true`,
    // re-sync the plugin in `dataDir` via Host, and reboot Electron.
    await app.shutdown();
    app = null;

    createSecOpsPluginFixture(secOpsDir, { dropV2: true });
    const resyncHost = new Host(harness.hostBin, harness.dataDir, { env: harness.isolatedEnv() });
    await resyncHost.start();
    try {
      const listed = await resyncHost.call("plugins.list");
      const existing = (listed?.plugins ?? []).find((p) => p.id === "example.sec-ops");
      if (existing?.source === "dev") {
        await resyncHost.call("plugins.loadDev", { path: secOpsDir });
      } else {
        await resyncHost.call("plugins.installFromPath", { path: secOpsDir, enable: true });
      }
    } finally {
      await resyncHost.stop();
    }

    app = await harness.bootDesktop();
    await waitForExpertsCatalog(
      app.renderer,
      (list) => {
        const sec = list.find((e) => e.pluginId === "example.sec-ops" && e.expertId === "sec-ops");
        return Boolean(
          sec &&
            Array.isArray(sec.versions) &&
            sec.versions.includes("1.0.0") &&
            sec.versions.includes("3.0.0") &&
            !sec.versions.includes("2.0.0"),
        );
      },
      "example.sec-ops reloaded without v2.0.0",
    );

    // Verify s-sec-v1 stays pinned at 1.0.0 exact and executes sec-v1.mjs.
    const v1ResolveAfter = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: sSecV1Id,
    });
    const v1RunAfter = await sendPromptAndWait(
      app.renderer,
      app.control,
      sSecV1Id,
      "MAIN:SEC_V1_CHECK verify exact pinned 1.0.0 execution",
    );
    const v1KvAfter = readKvState(harness.dataDir, sSecV1Id);
    const v1SessionAfter = await getSession(app.renderer, sSecV1Id, 10);

    check(
      "5b. After dropV2, s-sec-v1 still resolves exact@1.0.0 and runs sec-v1.mjs (SEC-V1-OK, activeVersion=1.0.0)",
      v1ResolveAfter?.data?.resolution?.status === "exact" &&
        v1ResolveAfter?.data?.resolution?.version === "1.0.0" &&
        lastAssistantContent(v1RunAfter.messages).includes("SEC-V1-OK") &&
        v1KvAfter?.activeVersion === "1.0.0" &&
        v1SessionAfter?.expert?.boundVersion === "1.0.0",
      `resolve=${JSON.stringify(v1ResolveAfter?.data?.resolution)}, kvActive=${v1KvAfter?.activeVersion}, dbBound=${v1SessionAfter?.expert?.boundVersion}`,
    );

    // Verify s-sec-v2 resolves upgraded (2.0.0 -> 3.0.0) WITHOUT mutating DB before send.
    const v2ResolveAfter = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: sSecV2Id,
    });
    const v2Resolution = v2ResolveAfter?.data?.resolution;
    const v2SessionBeforeSend = await getSession(app.renderer, sSecV2Id, 10);

    check(
      "5c. After dropV2, s-sec-v2 resolves upgraded (2.0.0 -> 3.0.0) while DB boundVersion stays 2.0.0 before send",
      v2Resolution?.status === "upgraded" &&
        (v2Resolution?.fromVersion === "2.0.0" || v2Resolution?.boundVersion === "2.0.0") &&
        v2Resolution?.version === "3.0.0" &&
        v2SessionBeforeSend?.expert?.boundVersion === "2.0.0",
      `resolve=${JSON.stringify(v2Resolution)}, dbBoundBefore=${v2SessionBeforeSend?.expert?.boundVersion}`,
    );

    // Send prompt on s-sec-v2 -> lazily updates DB boundVersion to 3.0.0 and runs sec-v3.mjs.
    const v2RunAfter = await sendPromptAndWait(
      app.renderer,
      app.control,
      sSecV2Id,
      "MAIN:SEC_V2_UPGRADED_CHECK verify smooth 2.0.0 -> 3.0.0 execution",
    );
    const v2SessionAfterSend = await getSession(app.renderer, sSecV2Id, 20);
    const v2KvAfter = readKvState(harness.dataDir, sSecV2Id);
    const v2ResolvePostSend = await ipcInvoke(app.renderer, "pi-desktop/experts/resolve", {
      sessionId: sSecV2Id,
    });

    check(
      "5d. Sending on s-sec-v2 lazily updates DB boundVersion to 3.0.0 and runs sec-v3.mjs (SEC-OK, activeVersion=3.0.0)",
      lastAssistantContent(v2RunAfter.messages).includes("SEC-OK") &&
        v2SessionAfterSend?.expert?.boundVersion === "3.0.0" &&
        v2KvAfter?.activeVersion === "3.0.0" &&
        v2KvAfter?.lastMainTriage?.target === "upgraded-from-v2" &&
        v2ResolvePostSend?.data?.resolution?.status === "exact" &&
        v2ResolvePostSend?.data?.resolution?.version === "3.0.0",
      `dbBoundAfter=${v2SessionAfterSend?.expert?.boundVersion}, kvActive=${v2KvAfter?.activeVersion}, postResolve=${JSON.stringify(v2ResolvePostSend?.data?.resolution)}`,
    );
  } finally {
    if (app) {
      await app.shutdown().catch(() => {});
    }
    await stub.close().catch(() => {});
    harness.cleanup();
  }

  const report = summary("Session Experts Subagents & Isolation E2E");
  if (report.failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("FATAL E2E error:", err);
  process.exit(1);
});
