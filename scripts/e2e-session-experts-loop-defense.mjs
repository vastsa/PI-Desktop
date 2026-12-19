#!/usr/bin/env node
/**
 * Real-Machine Electron E2E: Session Experts Round / Loop Defense Suite.
 *
 * Launches the real built Electron Desktop app, real Rust `pi-desktop-host-core`,
 * real Plugin Host Utility Process (`example.loop-guard` v1.0.0 / `loop-auditor@1.0.0`),
 * real Node Agent Runtime Sidecar, real SQLite v41 DB, and drives real Renderer DOM over CDP.
 *
 * Scenarios covered end-to-end:
 *  1. Plugin-controlled moderate revisions (10 rounds, ZERO premature host cap,
 *     same turnId, zero loop-guard cards, zero fake user messages).
 *  2. REAL 256-round soft guard (`revision_loop_guard`) — Branch A (`continue` ->
 *     accept on attempt 257), Steer rejected with `EXPERT_CONFIRMATION_PENDING` while open.
 *  3. Per-turn counter reset (`256 -> 0`) + REAL 256-round soft guard — Branch B
 *     (`stop` -> clean `EXPERT_CHECK_BLOCKED` halt, no 257th request, follow-up recovery).
 *  4. Double-threshold 512-round guard (`2 x 256`: `continue` at 256 -> fires AGAIN
 *     at 512 -> `stop` at 512, both confirmations persisted as `resolved`, follow-up passes).
 *  5. Mid-loop Abort & Steer interruption (`LOOP-DELAY` cancelled far before 256,
 *     rapid abort & steer completion, clean follow-up recovery).
 *  6. Same-digest dedup across sequential checks (`check-primary` -> `check-secondary`
 *     confirmation: `primaryDedupRuns === 1`, `secondaryDedupRuns === 2`).
 *  7. `planDraft` multi-round revision defense (3 revisions -> accept on 4th with ONLY
 *     draft #4 in PlanApprovalBar and 1 `.pi/plan/*.md` file) & `planDraft` `blocked`
 *     verdict (zero pending plan approval, zero spurious `delivery` revision loop).
 *  8. Real Electron restart while `revision_loop_guard` is pending at 256 ->
 *     post-restart `interrupted` status, 0 clickable action buttons, and clean follow-up.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createChecker,
  createE2EHarness,
  createLoopDefensePluginFixture,
  getSession,
  ipcInvoke,
  LOOP_GUARD_TOOLS,
  seedRichWorkspaces,
  sleep,
  startConfigurableStub,
} from "./e2e/session-experts-fixtures.mjs";

function readJsonIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function messageText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
  }
  return JSON.stringify(msg.content ?? "");
}

function listPlanMarkdownFiles(workspaceDir) {
  const dir = join(workspaceDir, ".pi", "plan");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort();
}

function kvPathForSession(dataDir, sessionId) {
  return join(dataDir, "session-experts", sessionId, "state", "kv.json");
}

async function waitForTurnIdle(renderer, sessionId, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await ipcInvoke(renderer, "pi-desktop/agent/getStatus", sessionId);
    const status = res?.data?.status ?? res?.data;
    if (res?.ok && status?.isRunning === false) return status;
    await sleep(150);
  }
  throw new Error(`Session ${sessionId} did not become idle within ${timeoutMs}ms`);
}

async function waitUntil(predicate, label, timeoutMs = 25_000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(last)})`);
}

async function waitForSessionSnapshot(renderer, sessionId, predicate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await getSession(renderer, sessionId, 1000);
    if (last && predicate(last)) return last;
    await sleep(100);
  }
  return last;
}

async function waitForExpertsReady(renderer, expectedKeys, timeoutMs = 30_000) {
  return renderer.until(
    async (keys) => {
      const res = await window.piDesktop.invoke("pi-desktop/experts/list", { projectPath: null });
      const list = res?.data?.experts ?? [];
      const present = new Set(list.map((entry) => `${entry.pluginId}/${entry.expertId}@${entry.latestVersion}`));
      return keys.every((key) => present.has(key)) ? list : null;
    },
    expectedKeys,
    `experts ready (${expectedKeys.join(", ")})`,
    timeoutMs,
  );
}

async function selectSessionInUI(renderer, sessionId, { waitSidebarMs = 15_000 } = {}) {
  let clickedSidebar = false;
  const deadline = Date.now() + waitSidebarMs;
  while (Date.now() < deadline) {
    const found = await renderer.run(({ id }) => {
      const row = document.querySelector(`[data-sidebar-session-row="${CSS.escape(id)}"]`);
      if (!row) return false;
      const btn = row.querySelector("button.thread-item-main") ?? row.querySelector("button") ?? row;
      btn.scrollIntoView({ block: "center" });
      btn.click();
      return true;
    }, { id: sessionId });
    if (found) {
      clickedSidebar = true;
      break;
    }
    await sleep(150);
  }
  if (!clickedSidebar) {
    await renderer.run(async ({ id }) => {
      if (typeof window.__PI_DESKTOP__?.selectSession === "function") {
        await window.__PI_DESKTOP__.selectSession(id);
      }
    }, { id: sessionId });
  }
  await sleep(300);
}

async function createLoopAuditorSession(renderer, projectPath, title) {
  const res = await ipcInvoke(renderer, "pi-desktop/session/create", {
    title,
    mode: "agent",
    permissionMode: "auto",
    projectPath,
    expert: {
      pluginId: "example.loop-guard",
      expertId: "loop-auditor",
      boundVersion: "1.0.0",
    },
  });
  const sessionId = res?.data?.session?.id;
  if (!res?.ok || !sessionId) {
    throw new Error(`Failed creating loop-auditor@1.0.0 session "${title}": ${JSON.stringify(res)}`);
  }
  await selectSessionInUI(renderer, sessionId);
  return sessionId;
}

async function waitForConfirmationCard(
  renderer,
  { kind, status = "pending", textIncludes = null, timeoutMs = 90_000 },
) {
  return renderer.until(
    ({ kind, status, textIncludes }) => {
      const sel = `[data-testid="expert-confirmation-card"][data-kind="${kind}"][data-status="${status}"]`;
      const card = document.querySelector(sel);
      if (!card) return null;
      const text = (card.textContent ?? "").trim();
      if (textIncludes && !text.includes(textIncludes)) return null;
      const actionIds = [...card.querySelectorAll("button[data-action-id]")]
        .map((btn) => btn.getAttribute("data-action-id"))
        .filter(Boolean);
      return {
        kind: card.getAttribute("data-kind"),
        status: card.getAttribute("data-status"),
        ariaLabel: card.getAttribute("aria-label"),
        text,
        actionIds,
      };
    },
    { kind, status, textIncludes },
    `confirmation card kind=${kind} status=${status}${textIncludes ? ` text~=${textIncludes}` : ""}`,
    timeoutMs,
  );
}

async function clickConfirmationAction(renderer, { kind, actionId }) {
  const clicked = await renderer.run(({ kind, actionId }) => {
    const sel = `[data-testid="expert-confirmation-card"][data-kind="${kind}"][data-status="pending"] button[data-action-id="${CSS.escape(actionId)}"]`;
    const btn = document.querySelector(sel);
    if (!btn) return false;
    btn.scrollIntoView({ block: "center" });
    btn.click();
    return true;
  }, { kind, actionId });
  if (!clicked) {
    throw new Error(`Failed to click confirmation action button kind=${kind} actionId=${actionId}`);
  }
}

async function listSessionConfirmations(renderer, sessionId) {
  const res = await ipcInvoke(renderer, "pi-desktop/experts/pendingConfirmations", sessionId);
  return res?.ok ? (res.data?.confirmations ?? []) : [];
}

function buildStubDecider() {
  return (info) => {
    const p = info.prompt ?? "";

    // Scenario 5b: Accepted steer override during mid-loop delayed revision.
    if (p.includes("STEER-FIX-NOW")) {
      return { text: "Steered out of loop STEER-FIX-NOW" };
    }
    if (p.includes("SCENARIO:LOOP_STEER")) {
      const steerIdx = info.allUserTexts.findLastIndex((t) => t.includes("SCENARIO:LOOP_STEER"));
      const hasSteerAfter =
        steerIdx >= 0 && info.allUserTexts.slice(steerIdx + 1).some((t) => t.includes("STEER-FIX-NOW"));
      if (hasSteerAfter) {
        return { text: "Steered out of loop STEER-FIX-NOW" };
      }
      return { text: `R${info.revisionCount + 1} LOOP-TARGET:256 LOOP-DELAY:250` };
    }

    // Scenario 1: Plugin-controlled 10-round revision loop (no premature host cap).
    if (p.includes("SCENARIO:LOOP_10")) {
      if (info.revisionCount < 10) {
        return { text: `Draft r${info.revisionCount + 1} LOOP-TARGET:10` };
      }
      return { text: "Final verified r11 LOOP-PASS" };
    }

    // Scenario 2: Real 256-round soft guard — continue -> accept on attempt 257.
    if (p.includes("SCENARIO:LOOP_256_CONTINUE")) {
      if (info.revisionCount < 256) {
        return { text: `R${info.revisionCount + 1} LOOP-TARGET:256` };
      }
      return { text: "Resolved after 256 guard LOOP-PASS" };
    }

    // Scenario 3a: Per-turn counter reset sanity check.
    if (p.includes("SCENARIO:QUICK_PASS")) {
      return { text: "Clean turn LOOP-PASS" };
    }

    // Scenario 3b: Real 256-round soft guard — stop.
    if (p.includes("SCENARIO:LOOP_256_STOP")) {
      return { text: `R${info.revisionCount + 1} LOOP-TARGET:256` };
    }

    // Scenario 3c: Recovery follow-up after stop at 256.
    if (p.includes("SCENARIO:AFTER_STOP")) {
      return { text: "Recovered cleanly after stop LOOP-PASS" };
    }

    // Scenario 4: Double-threshold 512-round guard (continue at 256 -> stop at 512).
    if (p.includes("SCENARIO:LOOP_512_STOP")) {
      return { text: `R${info.revisionCount + 1} LOOP-TARGET:512` };
    }
    if (p.includes("SCENARIO:AFTER_512_STOP")) {
      return { text: "Recovered cleanly after 512 stop LOOP-PASS" };
    }

    // Scenario 5a: Delayed mid-loop abort + recovery follow-up.
    if (p.includes("SCENARIO:LOOP_ABORT")) {
      return { text: `R${info.revisionCount + 1} LOOP-TARGET:256 LOOP-DELAY:200` };
    }
    if (p.includes("SCENARIO:AFTER_MIDLOOP_ABORT")) {
      return { text: "Post-midloop-abort recovery LOOP-PASS" };
    }

    // Scenario 6: Same-digest dedup across sequential checks (`check-primary` -> `check-secondary`).
    if (p.includes("SCENARIO:DEDUP_CONFIRM")) {
      return { text: "Identical candidate DEDUP-CONFIRM" };
    }

    // Scenario 7a: planDraft 4-stage revision defense (3 revisions -> accept on 4th).
    if (p.includes("SCENARIO:PLAN_LOOP_4")) {
      const submitCalls = info.calledNames.filter((name) => name === "SubmitPlan").length;
      if (!info.toolSet.has("SubmitPlan") && info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
        return { call: "ToolSearch", args: { query: "SubmitPlan" } };
      }
      if (submitCalls < 4) {
        const stage = submitCalls + 1;
        return {
          call: "SubmitPlan",
          args: {
            title: `Loop Defense Plan (PLAN-STAGE:${stage})`,
            markdown: [
              `# Loop Defense Plan (PLAN-STAGE:${stage})`,
              "",
              "NEED-PLAN-STAGE:4",
              "",
              "## Stage",
              `Current stage marker: PLAN-STAGE:${stage}`,
            ].join("\n"),
            question: `Approve PLAN-STAGE:${stage} draft?`,
          },
        };
      }
      // Intentionally include LOOP-TARGET:5 so any spurious delivery check would fail the test.
      return { text: "Plan draft 4 submitted LOOP-TARGET:5" };
    }

    // Scenario 7b: planDraft blocked verdict (zero pending approval, zero delivery loop).
    if (p.includes("SCENARIO:PLAN_BLOCK")) {
      const submitCalls = info.calledNames.filter((name) => name === "SubmitPlan").length;
      if (!info.toolSet.has("SubmitPlan") && info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
        return { call: "ToolSearch", args: { query: "SubmitPlan" } };
      }
      if (submitCalls === 0) {
        return {
          call: "SubmitPlan",
          args: {
            title: "Blocked Policy Plan Draft",
            markdown: "# Policy Violating Plan\n\nPLAN-BLOCK-NOW\n",
            question: "Should this blocked draft submit?",
          },
        };
      }
      // Intentionally include LOOP-TARGET:5 so any spurious delivery check would fail the test.
      return { text: "Blocked plan halted LOOP-TARGET:5" };
    }

    // Scenario 8: Pending 256-round soft guard across real Electron restart + recovery follow-up.
    if (p.includes("SCENARIO:LOOP_256_RESTART")) {
      return { text: `R${info.revisionCount + 1} LOOP-TARGET:256` };
    }
    if (p.includes("SCENARIO:POST_RESTART_OK")) {
      return { text: "Post-restart loop defense recovery LOOP-PASS" };
    }

    return { text: "Default reply LOOP-PASS" };
  };
}

async function main() {
  const { check, summary } = createChecker();
  const harness = createE2EHarness("pi-experts-loop-defense-");
  const { alpha } = seedRichWorkspaces(harness.runRoot);
  const loopPluginDir = join(harness.runRoot, "plugins", "example-loop-guard");
  createLoopDefensePluginFixture(loopPluginDir);

  const stub = await startConfigurableStub(buildStubDecider());
  let app = null;

  try {
    await harness.seedHost({
      stubUrl: stub.url,
      workspaces: [alpha],
      pluginDirs: [loopPluginDir],
      defaultMode: "agent",
    });

    app = await harness.bootDesktop();
    const expectedExperts = ["example.loop-guard/loop-auditor@1.0.0"];
    const catalog = await waitForExpertsReady(app.renderer, expectedExperts, 30_000);
    const primarySessionId = await createLoopAuditorSession(
      app.renderer,
      alpha,
      "Loop Defense Primary Session",
    );
    const primaryKvPath = kvPathForSession(harness.dataDir, primarySessionId);

    check(
      "0. Setup loaded example.loop-guard/loop-auditor@1.0.0 and created primary bound session",
      catalog.some((e) => e.pluginId === "example.loop-guard" && e.expertId === "loop-auditor" && e.latestVersion === "1.0.0") &&
        Boolean(primarySessionId),
      `sessionId=${primarySessionId}, catalog=${catalog.map((e) => `${e.pluginId}/${e.expertId}@${e.latestVersion}`).join(", ")}`,
    );

    // =========================================================================
    // Scenario 1: Plugin-Controlled Moderate Revisions (10 rounds, ZERO premature host cap)
    // =========================================================================
    const sessionBefore1 = await getSession(app.renderer, primarySessionId, 1000);
    const userMsgsBefore1 = (sessionBefore1?.messages ?? []).filter((m) => m.role === "user").length;
    const reqStart1 = stub.requests.length;

    const promptRes1 = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: primarySessionId,
      content: "SCENARIO:LOOP_10 run 10 consecutive plugin-controlled revisions",
    });
    const turnId1 = promptRes1?.data?.turnId;
    if (!promptRes1?.ok || !turnId1) {
      throw new Error(`SCENARIO:LOOP_10 prompt failed: ${JSON.stringify(promptRes1)}`);
    }
    await waitForTurnIdle(app.renderer, primarySessionId, 60_000);

    const reqs1 = stub.requests.slice(reqStart1);
    const kv1 = readJsonIfExists(primaryKvPath);
    const sessionAfter1 = await waitForSessionSnapshot(
      app.renderer,
      primarySessionId,
      (s) => {
        const last = [...(s?.messages ?? [])].reverse().find((m) => m.role === "assistant");
        return messageText(last).includes("LOOP-PASS");
      },
    );
    const msgsAfter1 = sessionAfter1?.messages ?? [];
    const userMsgsAfter1 = msgsAfter1.filter((m) => m.role === "user");
    const lastAssistant1 = [...msgsAfter1].reverse().find((m) => m.role === "assistant");
    const hasFakeUser1 = userMsgsAfter1.some((m) => messageText(m).includes("<expert-check-feedback"));
    const confirmations1 = await listSessionConfirmations(app.renderer, primarySessionId);
    const loopGuardCardsDom1 = await app.renderer.run(
      () => document.querySelectorAll('[data-testid="expert-confirmation-card"][data-kind="revision_loop_guard"]').length,
    );
    const sawLoopProbeTool = reqs1.some(
      (r) =>
        r.directTools.includes(LOOP_GUARD_TOOLS.loopProbe) ||
        r.systemPrompt.includes(LOOP_GUARD_TOOLS.loopProbe),
    );

    check(
      "1a. 10-round plugin-controlled revision completes in 11 model calls within same turnId (no premature cap)",
      reqs1.length === 11 &&
        kv1?.lastAcceptedTurn?.turnId === turnId1 &&
        kv1?.lastAcceptedTurn?.revisionCount === 10 &&
        messageText(lastAssistant1).includes("LOOP-PASS") &&
        sawLoopProbeTool,
      `reqs=${reqs1.length}, kvTurn=${JSON.stringify(kv1?.lastAcceptedTurn)}, toolVisible=${sawLoopProbeTool}`,
    );
    check(
      "1b. 10-round revision creates ZERO revision_loop_guard cards in DB/DOM and ZERO fake user messages in SQLite",
      confirmations1.filter((c) => c.kind === "revision_loop_guard").length === 0 &&
        loopGuardCardsDom1 === 0 &&
        userMsgsAfter1.length === userMsgsBefore1 + 1 &&
        !hasFakeUser1,
      `dbGuardCards=${confirmations1.filter((c) => c.kind === "revision_loop_guard").length}, domGuardCards=${loopGuardCardsDom1}, userMsgs=${userMsgsBefore1}->${userMsgsAfter1.length}, fakeUser=${hasFakeUser1}`,
    );

    // =========================================================================
    // Scenario 2: REAL 256-Round Soft Guard — Branch A (`continue` -> accept on attempt 257)
    // =========================================================================
    const userMsgsBefore2 = userMsgsAfter1.length;
    const reqStart2 = stub.requests.length;

    const promptRes2 = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: primarySessionId,
      content: "SCENARIO:LOOP_256_CONTINUE reach 256 loop guard then continue and pass",
    });
    const turnId2 = promptRes2?.data?.turnId;
    if (!promptRes2?.ok || !turnId2) {
      throw new Error(`SCENARIO:LOOP_256_CONTINUE prompt failed: ${JSON.stringify(promptRes2)}`);
    }

    const guardCard2 = await waitForConfirmationCard(app.renderer, {
      kind: "revision_loop_guard",
      status: "pending",
      textIncludes: "256",
      timeoutMs: 90_000,
    });
    check(
      "2a. Real 256-round loop triggers pending revision_loop_guard card in DOM with 256 count, continue, and stop buttons",
      guardCard2?.kind === "revision_loop_guard" &&
        guardCard2?.status === "pending" &&
        guardCard2?.text?.includes("256") &&
        guardCard2?.actionIds?.includes("continue") &&
        guardCard2?.actionIds?.includes("stop"),
      `actions=${JSON.stringify(guardCard2?.actionIds)}, reqsAtGuard=${stub.requests.length - reqStart2}`,
    );

    // Steer MUST be rejected with EXPERT_CONFIRMATION_PENDING while loop-guard card is pending.
    const statusWhileGuard2 = await ipcInvoke(app.renderer, "pi-desktop/agent/getStatus", primarySessionId);
    const activeTurnId2 =
      statusWhileGuard2?.data?.status?.turnId ?? statusWhileGuard2?.data?.turnId ?? turnId2;
    const steerWhileGuard2 = await ipcInvoke(app.renderer, "pi-desktop/agent/steer", {
      sessionId: primarySessionId,
      expectedTurnId: activeTurnId2,
      content: "Attempt steer while 256 loop guard is open",
    });
    check(
      "2b. pi-desktop/agent/steer is rejected with EXPERT_CONFIRMATION_PENDING while revision_loop_guard card is open",
      steerWhileGuard2?.ok === false && steerWhileGuard2?.error?.code === "EXPERT_CONFIRMATION_PENDING",
      JSON.stringify(steerWhileGuard2?.error),
    );

    await clickConfirmationAction(app.renderer, { kind: "revision_loop_guard", actionId: "continue" });
    await waitForTurnIdle(app.renderer, primarySessionId, 90_000);
    await app.renderer.until(
      () => !document.querySelector('[data-testid="expert-confirmation-card"][data-kind="revision_loop_guard"][data-status="pending"]'),
      null,
      "256 continue loop-guard card cleared from DOM",
      15_000,
    );

    const reqs2 = stub.requests.slice(reqStart2);
    const kv2 = readJsonIfExists(primaryKvPath);
    const sessionAfter2 = await waitForSessionSnapshot(
      app.renderer,
      primarySessionId,
      (s) => {
        const last = [...(s?.messages ?? [])].reverse().find((m) => m.role === "assistant");
        return messageText(last).includes("Resolved after 256 guard LOOP-PASS");
      },
    );
    const msgsAfter2 = sessionAfter2?.messages ?? [];
    const userMsgsAfter2 = msgsAfter2.filter((m) => m.role === "user");
    const lastAssistant2 = [...msgsAfter2].reverse().find((m) => m.role === "assistant");
    const hasFakeUser2 = userMsgsAfter2.some((m) => messageText(m).includes("<expert-check-feedback"));
    check(
      "2c. Clicking continue resumes attempt 257 -> accepts with revisionCount=256, 257 model calls, and zero fake user messages",
      kv2?.lastAcceptedTurn?.turnId === turnId2 &&
        kv2?.lastAcceptedTurn?.revisionCount === 256 &&
        messageText(lastAssistant2).includes("Resolved after 256 guard LOOP-PASS") &&
        reqs2.length === 257 &&
        userMsgsAfter2.length === userMsgsBefore2 + 1 &&
        !hasFakeUser2,
      `reqs=${reqs2.length}, kvTurn=${JSON.stringify(kv2?.lastAcceptedTurn)}, userMsgs=${userMsgsBefore2}->${userMsgsAfter2.length}, fakeUser=${hasFakeUser2}`,
    );

    // =========================================================================
    // Scenario 3: Per-Turn Counter Reset + REAL 256-Round Soft Guard — Branch B (`stop`)
    // =========================================================================
    const quickPassRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: primarySessionId,
      content: "SCENARIO:QUICK_PASS verify revision counter resets to 0 on new turn",
    });
    const quickTurnId = quickPassRes?.data?.turnId;
    if (!quickPassRes?.ok || !quickTurnId) {
      throw new Error(`SCENARIO:QUICK_PASS prompt failed: ${JSON.stringify(quickPassRes)}`);
    }
    await waitForTurnIdle(app.renderer, primarySessionId, 45_000);
    const kvAfterQuick = readJsonIfExists(primaryKvPath);
    const sessionAfterQuick = await waitForSessionSnapshot(
      app.renderer,
      primarySessionId,
      (s) => {
        const last = [...(s?.messages ?? [])].reverse().find((m) => m.role === "assistant");
        return messageText(last).includes("Clean turn LOOP-PASS");
      },
    );
    const lastAssistantQuick = [...(sessionAfterQuick?.messages ?? [])].reverse().find((m) => m.role === "assistant");
    check(
      "3a. Per-turn counter resets cleanly across turns (revisionCount === 0 after prior 256-revision turn)",
      kvAfterQuick?.lastAcceptedTurn?.turnId === quickTurnId &&
        kvAfterQuick?.lastAcceptedTurn?.revisionCount === 0 &&
        messageText(lastAssistantQuick).includes("Clean turn LOOP-PASS"),
      `kvTurn=${JSON.stringify(kvAfterQuick?.lastAcceptedTurn)}`,
    );

    const reqStart3 = stub.requests.length;
    const promptRes3 = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: primarySessionId,
      content: "SCENARIO:LOOP_256_STOP reach 256 loop guard then stop cleanly",
    });
    if (!promptRes3?.ok) {
      throw new Error(`SCENARIO:LOOP_256_STOP prompt failed: ${JSON.stringify(promptRes3)}`);
    }

    await waitForConfirmationCard(app.renderer, {
      kind: "revision_loop_guard",
      status: "pending",
      textIncludes: "256",
      timeoutMs: 90_000,
    });
    const reqCountAtGuard3 = stub.requests.length;

    await clickConfirmationAction(app.renderer, { kind: "revision_loop_guard", actionId: "stop" });
    await waitForTurnIdle(app.renderer, primarySessionId, 45_000);
    await app.renderer.until(
      () => !document.querySelector('[data-testid="expert-confirmation-card"][data-kind="revision_loop_guard"][data-status="pending"]'),
      null,
      "256 stop loop-guard card cleared from DOM",
      15_000,
    );
    await sleep(300);

    const reqCountAfterStop3 = stub.requests.length;
    const confirmations3 = await listSessionConfirmations(app.renderer, primarySessionId);
    const stopConfirmation3 = confirmations3.find(
      (c) => c.kind === "revision_loop_guard" && c.status === "resolved" && c.selectedActionId === "stop",
    );
    const sessionAfterStop3 = await waitForSessionSnapshot(
      app.renderer,
      primarySessionId,
      (s) => {
        const last = [...(s?.messages ?? [])].reverse().find((m) => m.role === "assistant");
        return (last?.error?.code ?? last?.meta?.error?.code) === "EXPERT_CHECK_BLOCKED";
      },
    );
    const lastAssistantStop3 = [...(sessionAfterStop3?.messages ?? [])].reverse().find((m) => m.role === "assistant");
    const stopBlockedCode = lastAssistantStop3?.error?.code ?? lastAssistantStop3?.meta?.error?.code ?? null;
    check(
      "3b. Clicking stop at 256 sends ZERO 257th model request, resolves stop confirmation, and halts cleanly with EXPERT_CHECK_BLOCKED",
      reqCountAfterStop3 === reqCountAtGuard3 &&
        reqCountAtGuard3 - reqStart3 === 256 &&
        Boolean(stopConfirmation3) &&
        stopBlockedCode === "EXPERT_CHECK_BLOCKED",
      `reqsAtGuard=${reqCountAtGuard3 - reqStart3}, reqsAfterStop=${reqCountAfterStop3 - reqStart3}, blockedCode=${stopBlockedCode}`,
    );

    const afterStopRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: primarySessionId,
      content: "SCENARIO:AFTER_STOP verify clean follow-up after loop-guard stop",
    });
    if (!afterStopRes?.ok) {
      throw new Error(`SCENARIO:AFTER_STOP prompt failed: ${JSON.stringify(afterStopRes)}`);
    }
    await waitForTurnIdle(app.renderer, primarySessionId, 45_000);
    const sessionAfterStopFollowUp = await waitForSessionSnapshot(
      app.renderer,
      primarySessionId,
      (s) => {
        const last = [...(s?.messages ?? [])].reverse().find((m) => m.role === "assistant");
        return messageText(last).includes("Recovered cleanly after stop LOOP-PASS");
      },
    );
    const lastAssistantAfterStop = [...(sessionAfterStopFollowUp?.messages ?? [])]
      .reverse()
      .find((m) => m.role === "assistant");
    const kvAfterStopFollowUp = readJsonIfExists(primaryKvPath);
    check(
      "3c. Follow-up SCENARIO:AFTER_STOP completes cleanly with LOOP-PASS and reset counter",
      messageText(lastAssistantAfterStop).includes("LOOP-PASS") &&
        kvAfterStopFollowUp?.lastAcceptedTurn?.revisionCount === 0,
      `reply=${JSON.stringify(messageText(lastAssistantAfterStop).slice(0, 80))}, rev=${kvAfterStopFollowUp?.lastAcceptedTurn?.revisionCount}`,
    );

    // =========================================================================
    // Scenario 4: Double-Threshold 512-Round Guard (`2 x 256`: continue at 256 -> stop at 512)
    // =========================================================================
    // Use a dedicated loop-auditor session so 512 rounds stay well below the 128k context
    // window and confirmation history belongs strictly to this double-threshold run.
    const doubleSessionId = await createLoopAuditorSession(
      app.renderer,
      alpha,
      "Loop Defense 512 Double-Threshold Session",
    );
    const doubleKvPath = kvPathForSession(harness.dataDir, doubleSessionId);
    const reqStart4 = stub.requests.length;

    const promptRes4 = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: doubleSessionId,
      content: "SCENARIO:LOOP_512_STOP continue at 256 then trigger guard again at 512",
    });
    if (!promptRes4?.ok) {
      throw new Error(`SCENARIO:LOOP_512_STOP prompt failed: ${JSON.stringify(promptRes4)}`);
    }

    const firstGuard4 = await waitForConfirmationCard(app.renderer, {
      kind: "revision_loop_guard",
      status: "pending",
      textIncludes: "256",
      timeoutMs: 90_000,
    });
    const reqCountAt256 = stub.requests.length;
    check(
      "4a. Double-threshold loop pauses at 1st guard (256 revisions) with continue action",
      firstGuard4?.text?.includes("256") &&
        firstGuard4?.actionIds?.includes("continue") &&
        reqCountAt256 - reqStart4 === 256,
      `reqsAt256=${reqCountAt256 - reqStart4}, actions=${JSON.stringify(firstGuard4?.actionIds)}`,
    );

    await clickConfirmationAction(app.renderer, { kind: "revision_loop_guard", actionId: "continue" });

    const secondGuard4 = await waitForConfirmationCard(app.renderer, {
      kind: "revision_loop_guard",
      status: "pending",
      textIncludes: "512",
      timeoutMs: 90_000,
    });
    const reqCountAt512 = stub.requests.length;
    await clickConfirmationAction(app.renderer, { kind: "revision_loop_guard", actionId: "stop" });
    await waitForTurnIdle(app.renderer, doubleSessionId, 45_000);
    await app.renderer.until(
      () => !document.querySelector('[data-testid="expert-confirmation-card"][data-kind="revision_loop_guard"][data-status="pending"]'),
      null,
      "512 stop loop-guard card cleared from DOM",
      15_000,
    );
    await sleep(300);

    const reqCountAfter512Stop = stub.requests.length;
    const confirmations4 = await listSessionConfirmations(app.renderer, doubleSessionId);
    const resolved256 = confirmations4.find(
      (c) =>
        c.kind === "revision_loop_guard" &&
        c.status === "resolved" &&
        c.selectedActionId === "continue" &&
        `${c.title} ${c.summary}`.includes("256"),
    );
    const resolved512 = confirmations4.find(
      (c) =>
        c.kind === "revision_loop_guard" &&
        c.status === "resolved" &&
        c.selectedActionId === "stop" &&
        `${c.title} ${c.summary}`.includes("512"),
    );
    check(
      "4b. Double-threshold loop fires 2nd guard at 512, stops with zero 513th request, and persists both 256 & 512 as resolved",
      secondGuard4?.text?.includes("512") &&
        reqCountAt512 - reqStart4 === 512 &&
        reqCountAfter512Stop === reqCountAt512 &&
        Boolean(resolved256) &&
        Boolean(resolved512),
      `reqsAt512=${reqCountAt512 - reqStart4}, reqsAfterStop=${reqCountAfter512Stop - reqStart4}, resolved256=${Boolean(resolved256)}, resolved512=${Boolean(resolved512)}`,
    );

    const after512Res = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: doubleSessionId,
      content: "SCENARIO:AFTER_512_STOP verify recovery after 512 stop",
    });
    if (!after512Res?.ok) {
      throw new Error(`SCENARIO:AFTER_512_STOP prompt failed: ${JSON.stringify(after512Res)}`);
    }
    await waitForTurnIdle(app.renderer, doubleSessionId, 45_000);
    const sessionAfter512 = await waitForSessionSnapshot(
      app.renderer,
      doubleSessionId,
      (s) => {
        const last = [...(s?.messages ?? [])].reverse().find((m) => m.role === "assistant");
        return messageText(last).includes("LOOP-PASS");
      },
    );
    const lastAssistant512 = [...(sessionAfter512?.messages ?? [])].reverse().find((m) => m.role === "assistant");
    const kvAfter512 = readJsonIfExists(doubleKvPath);
    check(
      "4c. Follow-up prompt after 512-round stop succeeds cleanly with LOOP-PASS",
      messageText(lastAssistant512).includes("LOOP-PASS") &&
        kvAfter512?.lastAcceptedTurn?.revisionCount === 0,
      `reply=${JSON.stringify(messageText(lastAssistant512).slice(0, 80))}, rev=${kvAfter512?.lastAcceptedTurn?.revisionCount}`,
    );

    // =========================================================================
    // Scenario 5: Mid-Loop Abort & Steer Interruption
    // =========================================================================
    const interactiveSessionId = await createLoopAuditorSession(
      app.renderer,
      alpha,
      "Loop Defense Interactive Interrupt & Plan Session",
    );
    const interactiveKvPath = kvPathForSession(harness.dataDir, interactiveSessionId);

    // 5a: Abort mid-loop.
    const abortPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: interactiveSessionId,
      content: "SCENARIO:LOOP_ABORT run delayed revision loop for mid-loop abort",
    });
    if (!abortPromptRes?.ok) {
      throw new Error(`SCENARIO:LOOP_ABORT prompt failed: ${JSON.stringify(abortPromptRes)}`);
    }

    const delayedRevBeforeAbort = await waitUntil(
      () => {
        const kv = readJsonIfExists(interactiveKvPath);
        return typeof kv?.lastDelayedRevision === "number" && kv.lastDelayedRevision >= 2
          ? kv.lastDelayedRevision
          : null;
      },
      "kv.lastDelayedRevision >= 2 for SCENARIO:LOOP_ABORT",
      25_000,
      50,
    );

    const t0Abort = Date.now();
    const abortRes = await ipcInvoke(app.renderer, "pi-desktop/agent/abort", {
      sessionId: interactiveSessionId,
    });
    await waitForTurnIdle(app.renderer, interactiveSessionId, 10_000);
    const abortElapsedMs = Date.now() - t0Abort;
    const kvAfterAbort = readJsonIfExists(interactiveKvPath);

    const postAbortPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: interactiveSessionId,
      content: "SCENARIO:AFTER_MIDLOOP_ABORT verify clean post-abort turn",
    });
    if (!postAbortPromptRes?.ok) {
      throw new Error(`SCENARIO:AFTER_MIDLOOP_ABORT prompt failed: ${JSON.stringify(postAbortPromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, interactiveSessionId, 30_000);
    const sessionAfterAbort = await waitForSessionSnapshot(
      app.renderer,
      interactiveSessionId,
      (s) => {
        const last = [...(s?.messages ?? [])].reverse().find((m) => m.role === "assistant");
        return messageText(last).includes("LOOP-PASS");
      },
    );
    const lastAssistantAbort = [...(sessionAfterAbort?.messages ?? [])].reverse().find((m) => m.role === "assistant");
    check(
      "5a. Mid-loop Abort halts rapidly (<4s), stops far before 256 (lastDelayedRevision < 20), and follow-up passes",
      abortRes?.ok === true &&
        abortElapsedMs < 4_000 &&
        delayedRevBeforeAbort >= 2 &&
        typeof kvAfterAbort?.lastDelayedRevision === "number" &&
        kvAfterAbort.lastDelayedRevision < 20 &&
        messageText(lastAssistantAbort).includes("LOOP-PASS"),
      `abortMs=${abortElapsedMs}, revBefore=${delayedRevBeforeAbort}, revAfter=${kvAfterAbort?.lastDelayedRevision}, followUpOk=${messageText(lastAssistantAbort).includes("LOOP-PASS")}`,
    );

    // 5b: Steer mid-loop.
    const reqStart5b = stub.requests.length;
    const steerPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: interactiveSessionId,
      content: "SCENARIO:LOOP_STEER run delayed revision loop for mid-loop steer",
    });
    const steerTurnId = steerPromptRes?.data?.turnId;
    if (!steerPromptRes?.ok || !steerTurnId) {
      throw new Error(`SCENARIO:LOOP_STEER prompt failed: ${JSON.stringify(steerPromptRes)}`);
    }

    // Wait until request #2 of SCENARIO:LOOP_STEER is dispatched AND check-primary records revision >= 1.
    // Request #1 already overwrote kv.lastDelayedRevision with 0, so >= 1 here cannot be stale from 5a.
    const delayedRevBeforeSteer = await waitUntil(
      () => {
        if (stub.requests.slice(reqStart5b).length < 2) return null;
        const kv = readJsonIfExists(interactiveKvPath);
        return typeof kv?.lastDelayedRevision === "number" && kv.lastDelayedRevision >= 1
          ? kv.lastDelayedRevision
          : null;
      },
      "kv.lastDelayedRevision >= 1 inside SCENARIO:LOOP_STEER",
      25_000,
      40,
    );

    const t0Steer = Date.now();
    const steerRes = await ipcInvoke(app.renderer, "pi-desktop/agent/steer", {
      sessionId: interactiveSessionId,
      expectedTurnId: steerTurnId,
      content: "STEER-FIX-NOW",
    });
    await waitForTurnIdle(app.renderer, interactiveSessionId, 15_000);
    const steerElapsedMs = Date.now() - t0Steer;

    const reqs5b = stub.requests.slice(reqStart5b);
    const sessionAfterSteer = await waitForSessionSnapshot(
      app.renderer,
      interactiveSessionId,
      (s) => {
        const last = [...(s?.messages ?? [])].reverse().find((m) => m.role === "assistant");
        return messageText(last).includes("Steered out of loop STEER-FIX-NOW");
      },
    );
    const lastAssistantSteer = [...(sessionAfterSteer?.messages ?? [])].reverse().find((m) => m.role === "assistant");
    check(
      "5b. Mid-loop Steer is accepted, exits revision loop rapidly, and finishes cleanly with STEER-FIX-NOW",
      delayedRevBeforeSteer >= 1 &&
        steerRes?.ok === true &&
        steerRes?.data?.accepted === true &&
        steerElapsedMs < 10_000 &&
        reqs5b.length < 20 &&
        messageText(lastAssistantSteer).includes("Steered out of loop STEER-FIX-NOW"),
      `accepted=${steerRes?.data?.accepted}, steerMs=${steerElapsedMs}, reqs=${reqs5b.length}, reply=${JSON.stringify(messageText(lastAssistantSteer).slice(0, 80))}`,
    );

    // =========================================================================
    // Scenario 6: Same-Digest Dedup Across Sequential Checks (`check-primary` -> `check-secondary`)
    // =========================================================================
    const reqStart6 = stub.requests.length;
    const dedupPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: interactiveSessionId,
      content: "SCENARIO:DEDUP_CONFIRM verify same-digest deduplication across sequential checks",
    });
    if (!dedupPromptRes?.ok) {
      throw new Error(`SCENARIO:DEDUP_CONFIRM prompt failed: ${JSON.stringify(dedupPromptRes)}`);
    }

    const dedupCard = await waitForConfirmationCard(app.renderer, {
      kind: "expert_confirmation",
      status: "pending",
      textIncludes: "Secondary Dedup Check",
      timeoutMs: 25_000,
    });
    check(
      "6a. Sequential check-secondary renders pending expert_confirmation card (Secondary Dedup Check)",
      dedupCard?.kind === "expert_confirmation" &&
        dedupCard?.status === "pending" &&
        dedupCard?.text?.includes("Secondary Dedup Check") &&
        dedupCard?.actionIds?.includes("approve_secondary"),
      `title=${dedupCard?.ariaLabel}, actions=${JSON.stringify(dedupCard?.actionIds)}`,
    );

    await clickConfirmationAction(app.renderer, {
      kind: "expert_confirmation",
      actionId: "approve_secondary",
    });
    await waitForTurnIdle(app.renderer, interactiveSessionId, 30_000);
    await app.renderer.until(
      () => !document.querySelector('[data-testid="expert-confirmation-card"][data-kind="expert_confirmation"][data-status="pending"]'),
      null,
      "Secondary Dedup Check card cleared from DOM",
      15_000,
    );

    const reqs6 = stub.requests.slice(reqStart6);
    const kv6 = readJsonIfExists(interactiveKvPath);
    const sessionAfter6 = await waitForSessionSnapshot(
      app.renderer,
      interactiveSessionId,
      (s) => {
        const last = [...(s?.messages ?? [])].reverse().find((m) => m.role === "assistant");
        return messageText(last).includes("Identical candidate DEDUP-CONFIRM");
      },
    );
    const lastAssistant6 = [...(sessionAfter6?.messages ?? [])].reverse().find((m) => m.role === "assistant");
    check(
      "6b. Same candidateDigest deduplicates check-primary (primaryDedupRuns=1, secondaryDedupRuns=2)",
      kv6?.primaryDedupRuns === 1 &&
        kv6?.secondaryDedupRuns === 2 &&
        reqs6.length === 1 &&
        messageText(lastAssistant6).includes("Identical candidate DEDUP-CONFIRM"),
      `primaryDedupRuns=${kv6?.primaryDedupRuns}, secondaryDedupRuns=${kv6?.secondaryDedupRuns}, reqs=${reqs6.length}`,
    );

    // =========================================================================
    // Scenario 7: planDraft Multi-Round Revision Defense (3 revisions -> accept on 4th) & blocked Verdict
    // =========================================================================
    const enterPlan7a = await ipcInvoke(app.renderer, "pi-desktop/task/enterPlan", {
      sessionId: interactiveSessionId,
    });
    if (!enterPlan7a?.ok || enterPlan7a?.data?.task?.kind !== "plan") {
      throw new Error(`task/enterPlan failed for Scenario 7a: ${JSON.stringify(enterPlan7a)}`);
    }

    const reqStart7a = stub.requests.length;
    const planLoopPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: interactiveSessionId,
      content: "SCENARIO:PLAN_LOOP_4 advance plan draft through 4 stages via SubmitPlan",
    });
    if (!planLoopPromptRes?.ok) {
      throw new Error(`SCENARIO:PLAN_LOOP_4 prompt failed: ${JSON.stringify(planLoopPromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, interactiveSessionId, 45_000);

    const planBar7a = await app.renderer.until(
      () => {
        const el = document.querySelector('[data-testid="plan-approval-bar"][data-kind="plan"][data-status="pending"]');
        if (!el) return null;
        return {
          kind: el.getAttribute("data-kind"),
          status: el.getAttribute("data-status"),
          title: el.querySelector(".plan-approval-title")?.textContent?.trim() ?? "",
          text: (el.textContent ?? "").trim(),
        };
      },
      null,
      "pending PlanApprovalBar after SCENARIO:PLAN_LOOP_4",
      20_000,
    );
    const pendingPlans7aRes = await ipcInvoke(app.renderer, "pi-desktop/plans/pending", {
      sessionId: interactiveSessionId,
    });
    const pendingPlans7a = pendingPlans7aRes?.data?.plans ?? [];
    const planFiles7a = listPlanMarkdownFiles(alpha);
    const planFileContent7a =
      planFiles7a.length === 1 ? readFileSync(join(alpha, ".pi", "plan", planFiles7a[0]), "utf8") : "";
    const reqs7a = stub.requests.slice(reqStart7a);
    const hadDeliveryRev7a = reqs7a.some((r) => r.revisionCount > 0);
    const kv7a = readJsonIfExists(interactiveKvPath);

    check(
      "7a. planDraft revises 3 times then accepts draft #4 (PLAN-STAGE:4) with 1 .pi/plan/*.md file and zero delivery revisions",
      kv7a?.lastPlanRevisionCount === 3 &&
        kv7a?.lastPlanDecision === "accept" &&
        planBar7a?.status === "pending" &&
        planBar7a?.title?.includes("PLAN-STAGE:4") &&
        !planBar7a?.title?.includes("PLAN-STAGE:1") &&
        pendingPlans7a.length === 1 &&
        String(pendingPlans7a[0]?.markdown ?? "").includes("PLAN-STAGE:4") &&
        planFiles7a.length === 1 &&
        planFileContent7a.includes("PLAN-STAGE:4") &&
        !planFileContent7a.includes("PLAN-STAGE:1") &&
        !hadDeliveryRev7a,
      `revCount=${kv7a?.lastPlanRevisionCount}, decision=${kv7a?.lastPlanDecision}, barTitle=${JSON.stringify(planBar7a?.title)}, files=${JSON.stringify(planFiles7a)}, pending=${pendingPlans7a.length}, deliveryRev=${hadDeliveryRev7a}`,
    );

    // Exit Plan, re-enter Plan, and verify `planDraft` `blocked` verdict.
    const exitPlan7a = await ipcInvoke(app.renderer, "pi-desktop/task/exitPlan", {
      sessionId: interactiveSessionId,
    });
    if (!exitPlan7a?.ok) {
      throw new Error(`task/exitPlan failed after Scenario 7a: ${JSON.stringify(exitPlan7a)}`);
    }
    await app.renderer.until(
      () => !document.querySelector('[data-testid="plan-approval-bar"][data-status="pending"]'),
      null,
      "PlanApprovalBar cleared after exitPlan",
      15_000,
    );
    const reenterPlan7b = await ipcInvoke(app.renderer, "pi-desktop/task/enterPlan", {
      sessionId: interactiveSessionId,
    });
    if (!reenterPlan7b?.ok || reenterPlan7b?.data?.task?.kind !== "plan") {
      throw new Error(`task/enterPlan failed for Scenario 7b: ${JSON.stringify(reenterPlan7b)}`);
    }

    const reqStart7b = stub.requests.length;
    const planBlockPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: interactiveSessionId,
      content: "SCENARIO:PLAN_BLOCK submit plan violating planDraft policy",
    });
    if (!planBlockPromptRes?.ok) {
      throw new Error(`SCENARIO:PLAN_BLOCK prompt failed: ${JSON.stringify(planBlockPromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, interactiveSessionId, 45_000);

    const pendingPlans7bRes = await ipcInvoke(app.renderer, "pi-desktop/plans/pending", {
      sessionId: interactiveSessionId,
    });
    const pendingPlans7b = pendingPlans7bRes?.data?.plans ?? [];
    const domPendingPlanBar7b = await app.renderer.run(
      () => Boolean(document.querySelector('[data-testid="plan-approval-bar"][data-status="pending"]')),
    );
    const reqs7b = stub.requests.slice(reqStart7b);
    const hadDeliveryRev7b = reqs7b.some((r) => r.revisionCount > 0);
    const kv7b = readJsonIfExists(interactiveKvPath);
    const blockedTextLeakedToPlanDir = listPlanMarkdownFiles(alpha).some((name) =>
      readFileSync(join(alpha, ".pi", "plan", name), "utf8").includes("PLAN-BLOCK-NOW"),
    );

    const exitPlan7b = await ipcInvoke(app.renderer, "pi-desktop/task/exitPlan", {
      sessionId: interactiveSessionId,
    });
    check(
      "7b. planDraft blocked verdict sets lastPlanDecision=blocked, creates zero pending approval, runs zero spurious delivery loop, and exits Plan cleanly",
      kv7b?.lastPlanDecision === "blocked" &&
        pendingPlans7b.length === 0 &&
        !domPendingPlanBar7b &&
        !hadDeliveryRev7b &&
        !blockedTextLeakedToPlanDir &&
        exitPlan7b?.ok === true &&
        exitPlan7b?.data?.task?.kind === "none",
      `decision=${kv7b?.lastPlanDecision}, pending=${pendingPlans7b.length}, domBar=${domPendingPlanBar7b}, deliveryRev=${hadDeliveryRev7b}, leaked=${blockedTextLeakedToPlanDir}, exitTask=${exitPlan7b?.data?.task?.kind}`,
    );

    // =========================================================================
    // Scenario 8: Real Electron Restart While `revision_loop_guard` Is Pending
    // =========================================================================
    const restartSessionId = await createLoopAuditorSession(
      app.renderer,
      alpha,
      "Loop Defense Restart Recovery Session",
    );
    const restartKvPath = kvPathForSession(harness.dataDir, restartSessionId);

    const restartLoopPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: restartSessionId,
      content: "SCENARIO:LOOP_256_RESTART hold pending 256 guard across real Electron restart",
    });
    if (!restartLoopPromptRes?.ok) {
      throw new Error(`SCENARIO:LOOP_256_RESTART prompt failed: ${JSON.stringify(restartLoopPromptRes)}`);
    }

    const guardBeforeRestart = await waitForConfirmationCard(app.renderer, {
      kind: "revision_loop_guard",
      status: "pending",
      textIncludes: "256",
      timeoutMs: 90_000,
    });
    const pendingBeforeRestart = await listSessionConfirmations(app.renderer, restartSessionId);
    check(
      "8a. Pending revision_loop_guard card at 256 is persisted before Electron restart",
      guardBeforeRestart?.status === "pending" &&
        pendingBeforeRestart.some((c) => c.kind === "revision_loop_guard" && c.status === "pending"),
      `dbPending=${pendingBeforeRestart.filter((c) => c.status === "pending").length}`,
    );

    // Shut down Electron WITHOUT clicking any button and reboot against the SAME dataDir.
    await app.shutdown();
    app = null;
    app = await harness.bootDesktop();
    await waitForExpertsReady(app.renderer, expectedExperts, 30_000);
    await selectSessionInUI(app.renderer, restartSessionId, { waitSidebarMs: 15_000 });

    const confirmationsPostRestart = await listSessionConfirmations(app.renderer, restartSessionId);
    const interruptedGuardRow = confirmationsPostRestart.find(
      (c) => c.kind === "revision_loop_guard" && c.status === "interrupted",
    );
    const stillPendingAfterRestart = confirmationsPostRestart.some((c) => c.status === "pending");
    const interruptedGuardDom = await waitForConfirmationCard(app.renderer, {
      kind: "revision_loop_guard",
      status: "interrupted",
      textIncludes: "256",
      timeoutMs: 20_000,
    });
    check(
      "8b. Post-restart revision_loop_guard is marked interrupted in DB & DOM with 0 clickable action buttons",
      Boolean(interruptedGuardRow) &&
        !stillPendingAfterRestart &&
        interruptedGuardDom?.kind === "revision_loop_guard" &&
        interruptedGuardDom?.status === "interrupted" &&
        interruptedGuardDom?.actionIds?.length === 0,
      `interruptedRow=${Boolean(interruptedGuardRow)}, stillPending=${stillPendingAfterRestart}, domActionButtons=${interruptedGuardDom?.actionIds?.length}`,
    );

    const postRestartPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: restartSessionId,
      content: "SCENARIO:POST_RESTART_OK verify session recovers cleanly after interrupted loop guard",
    });
    if (!postRestartPromptRes?.ok) {
      throw new Error(`SCENARIO:POST_RESTART_OK prompt failed: ${JSON.stringify(postRestartPromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, restartSessionId, 45_000);
    const sessionPostRestart = await waitForSessionSnapshot(
      app.renderer,
      restartSessionId,
      (s) => {
        const last = [...(s?.messages ?? [])].reverse().find((m) => m.role === "assistant");
        return messageText(last).includes("LOOP-PASS");
      },
    );
    const lastAssistantPostRestart = [...(sessionPostRestart?.messages ?? [])]
      .reverse()
      .find((m) => m.role === "assistant");
    const kvPostRestart = readJsonIfExists(restartKvPath);
    check(
      "8c. Subsequent SCENARIO:POST_RESTART_OK finishes cleanly with LOOP-PASS and revisionCount=0",
      messageText(lastAssistantPostRestart).includes("LOOP-PASS") &&
        kvPostRestart?.lastAcceptedTurn?.revisionCount === 0,
      `reply=${JSON.stringify(messageText(lastAssistantPostRestart).slice(0, 80))}, rev=${kvPostRestart?.lastAcceptedTurn?.revisionCount}`,
    );
  } finally {
    try {
      await app?.shutdown?.();
    } catch {}
    await stub.close().catch(() => {});
    harness.cleanup();
  }

  const report = summary("e2e-session-experts-loop-defense");
  if (report.failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("FATAL E2E error:", err);
  process.exit(1);
});
