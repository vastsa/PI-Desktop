#!/usr/bin/env node
/**
 * Real-Machine Electron E2E: Host Task Slot Exhaustive State Verification —
 * "Plan" (计划) & "Goal" (持续工作).
 *
 * Launches the real built Electron Desktop app, real Rust `pi-desktop-host-core`,
 * real Plugin Host Utility Processes (`example.rust-auditor` + `example.sec-ops`),
 * real Node Agent Runtime Sidecar, and drives real Renderer DOM over CDP.
 *
 * Part 1 — Plan ("计划") state content & full lifecycle:
 *  - P1: Orthogonal Plan under PTC + Expert (`rust-reviewer@2.0.0`, `mode: "ptc"`),
 *        `planDraft` revise -> accept, `session.task` fields (`kind`, `phase`,
 *        `file_path`, `plan_id`), `PlanApprovalBar`, and `PlanHistoryCard`.
 *  - P2: 3-round mutable `.pi/plan/<slug>.md` iterations (Reject #1 -> Submit #2
 *        `ITERATION-2` -> Reject #2 -> Submit #3 `ITERATION-3`), `PlanHistoryCard`
 *        rejected/superseded badges, external disk edit (`DISK-EDIT-ACCEPT-EDITS`),
 *        non-default approval mode (`accept-edits`) triggering `PLAN_FILE_MODIFIED`,
 *        confirm-latest execution, post-execution slot release & PTC preservation.
 *  - P3: Model-initiated `EnterPlanMode` -> `SubmitPlan` on plain Agent session,
 *        pending Plan Fork slot reset (inheriting Expert + immediate Goal start),
 *        real Electron restart pending Plan survival, and `plan-exit-keep-file`.
 *
 * Part 2 — Goal ("持续工作") state content & full lifecycle:
 *  - G1: Goal creation state content (default 256 budget vs custom 40 budget,
 *        acceptance criteria, orthogonal `agent` & `ptc` base modes, `GoalBar` UI,
 *        and clean rejection of invalid Goal inputs).
 *  - G2: Live `GoalEditForm` DOM edit, optimistic concurrency (`GOAL_REVISION_CONFLICT`),
 *        real `GoalBar` Pause/Resume, bidirectional Plan rejection while paused
 *        (direct `task/enterPlan` AND model `EnterPlanMode` tool), and real Expert
 *        turn (`sec-ops@3.0.0`, `main_triage` + `beforeTurnFinish`) inside active Goal.
 *  - G3: Fork active Goal (slot reset, `goals/get -> null`, Expert + `ctx.state`
 *        inheritance), real Electron restart auto-pausing running Goal while keeping
 *        paused Goal paused, terminal `achieved` & real DOM `GoalBar` Clear releasing
 *        Task Slot, and bidirectional `task/startGoal` + `goals/start` mutual exclusion.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  copyCompanionExamplePlugins,
  createChecker,
  createE2EHarness,
  createSecOpsPluginFixture,
  getSession,
  ipcInvoke,
  SEC_OPS_TOOLS,
  sqliteJson,
  readJsonIfExistsOrSessionKv,
  seedRichWorkspaces,
  sleep,
  startConfigurableStub,
} from "./e2e/session-experts-fixtures.mjs";

function readJsonIfExists(filePath) {
  return readJsonIfExistsOrSessionKv(filePath);
}

function listPlanMarkdownFiles(workspaceDir) {
  const dir = join(workspaceDir, ".pi", "plan");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort();
}

function taskFilePath(task) {
  return task?.file_path ?? task?.filePath ?? null;
}

function taskPlanId(task) {
  return task?.plan_id ?? task?.planId ?? null;
}

function taskGoalId(task) {
  return task?.goal_id ?? task?.goalId ?? null;
}

async function waitForTurnIdle(renderer, sessionId, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await ipcInvoke(renderer, "pi-desktop/agent/getStatus", sessionId);
    const status = res?.data?.status ?? res?.data;
    if (res?.ok && status?.isRunning === false) return status;
    await sleep(150);
  }
  throw new Error(`Session ${sessionId} did not become idle within ${timeoutMs}ms`);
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

async function suppressStartupOverlays(renderer) {
  await renderer.run(() => {
    window.__PI_DESKTOP__?.skipStartupOverlays?.();
  });
}

async function selectSessionInUI(renderer, sessionId, { waitSidebarMs = 3_000 } = {}) {
  let clickedSidebar = false;
  const deadline = Date.now() + waitSidebarMs;
  while (Date.now() < deadline) {
    const found = await renderer.run(({ id }) => {
      const row = document.querySelector(`[data-sidebar-session-row="${CSS.escape(id)}"]`);
      if (!row) return false;
      const target = row.querySelector("button.thread-item-main") ?? row.querySelector("button") ?? row;
      target.scrollIntoView({ block: "center" });
      target.click();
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
  return clickedSidebar;
}

/**
 * Poll plan history cards the way a reader reaches them. A settled turn folds
 * its process and activity groups, and a folded level mounts none of its rows,
 * so each poll opens whatever is folded before it reads the cards.
 */
async function untilPlanCards(renderer, fn, arg, label, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    await renderer.run(() => {
      for (const header of document.querySelectorAll('.tool-activity-header[aria-expanded="false"]')) header.click();
    });
    last = await renderer.run(fn, arg);
    if (last) return last;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label} (last ${JSON.stringify(last)})`);
}

async function clickSelectorCentered(renderer, selector) {
  const clicked = await renderer.run(({ sel }) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.scrollIntoView({ block: "center" });
    el.click();
    return true;
  }, { sel: selector });
  if (!clicked) {
    throw new Error(`Element not found for click: ${selector}`);
  }
}

async function waitUntil(predicate, label, timeoutMs = 20_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(last)})`);
}

function buildStubDecider() {
  return (info) => {
    const p = info.prompt ?? "";

    // Scenario P2: Approved Plan execution prompt carrying externally edited disk content.
    if (p.includes("<approved-plan-markdown>") || p.includes("Execute the approved implementation plan now.")) {
      const hasDiskEdit = p.includes("DISK-EDIT-ACCEPT-EDITS");
      const hasIter3 = p.includes("ITERATION-3");
      return {
        text: `Executed approved PTC plan (diskEdit=${hasDiskEdit}, iter3=${hasIter3}). V2-VERIFIED`,
      };
    }

    // Scenario P1: Orthogonal Plan draft #1 under PTC + rust-reviewer@2.0.0.
    // Attempt #1 intentionally omits Rollback to trigger planDraft revision (missing_rollback);
    // Attempt #2 includes Rollback + ITERATION-1.
    if (p.includes("SCENARIO:P1_PLAN_DRAFT")) {
      const submitCalls = info.calledNames.filter((name) => name === "SubmitPlan").length;
      if (!info.toolSet.has("SubmitPlan") && info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
        return { call: "ToolSearch", args: { query: "SubmitPlan" } };
      }
      if (submitCalls === 0) {
        return {
          call: "SubmitPlan",
          args: {
            title: "PTC Alpha FFI Hardening Plan",
            markdown: [
              "# PTC Alpha FFI Hardening Plan",
              "",
              "## Steps",
              "1. Wrap raw pointer in `NonNull<u8>` inside `src/ffi.rs`.",
              "2. Add FFI bounds unit tests in `src/lib.rs`.",
            ].join("\n"),
            question: "Approve the initial PTC Alpha FFI hardening plan?",
          },
        };
      }
      if (submitCalls === 1) {
        return {
          call: "SubmitPlan",
          args: {
            title: "PTC Alpha FFI Hardening Plan",
            markdown: [
              "# PTC Alpha FFI Hardening Plan",
              "",
              "## Steps",
              "1. ITERATION-1: Wrap raw pointer in `NonNull<u8>` inside `src/ffi.rs`.",
              "2. Add FFI bounds unit tests in `src/lib.rs`.",
              "",
              "## Rollback",
              "Revert `src/ffi.rs` and `src/lib.rs` to the previous commit.",
            ].join("\n"),
            question: "Approve the revised PTC Alpha FFI hardening plan?",
          },
        };
      }
      return { text: "Plan #1 submitted for approval. V2-VERIFIED" };
    }

    // Scenario P2: Iteration 2 after Reject #1 — overwrites same .pi/plan/<slug>.md in place.
    if (p.includes("SCENARIO:P2_PLAN_ITER2")) {
      const submitCalls = info.calledNames.filter((name) => name === "SubmitPlan").length;
      if (!info.toolSet.has("SubmitPlan") && info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
        return { call: "ToolSearch", args: { query: "SubmitPlan" } };
      }
      if (submitCalls === 0) {
        return {
          call: "SubmitPlan",
          args: {
            title: "PTC Alpha FFI Hardening Plan (Iter 2)",
            markdown: [
              "# PTC Alpha FFI Hardening Plan — Iteration 2",
              "",
              "## Steps",
              "1. ITERATION-2: Introduce `NonNull<u8>` guard and zero-length early return.",
              "2. Run `cargo test` and miri validation.",
              "",
              "## Rollback",
              "Revert `src/ffi.rs` and `src/lib.rs` cleanly.",
            ].join("\n"),
            question: "Approve Iteration 2 of the PTC Alpha FFI plan?",
          },
        };
      }
      return { text: "Iteration 2 plan submitted. V2-VERIFIED" };
    }

    // Scenario P2: Iteration 3 after Reject #2 — still reuses the exact same .pi/plan/<slug>.md file.
    if (p.includes("SCENARIO:P2_PLAN_ITER3")) {
      const submitCalls = info.calledNames.filter((name) => name === "SubmitPlan").length;
      if (!info.toolSet.has("SubmitPlan") && info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
        return { call: "ToolSearch", args: { query: "SubmitPlan" } };
      }
      if (submitCalls === 0) {
        return {
          call: "SubmitPlan",
          args: {
            title: "PTC Alpha FFI Hardening Plan (Iter 3)",
            markdown: [
              "# PTC Alpha FFI Hardening Plan — Iteration 3",
              "",
              "## Steps",
              "1. ITERATION-3: Replace raw pointer arithmetic with checked slice iteration.",
              "2. Add regression tests for empty and oversized FFI buffers.",
              "",
              "## Rollback",
              "Revert the FFI commit in `alpha-rust-service`.",
            ].join("\n"),
            question: "Approve final Iteration 3 of the PTC Alpha FFI plan?",
          },
        };
      }
      return { text: "Iteration 3 plan submitted. V2-VERIFIED" };
    }

    // Scenario P3: Model-initiated EnterPlanMode({}) -> SubmitPlan(...) on plain Agent session P1.
    if (p.includes("SCENARIO:P3_MODEL_ENTER_PLAN")) {
      if (!info.calledSet.has("EnterPlanMode")) {
        if (info.toolSet.has("EnterPlanMode")) {
          return { call: "EnterPlanMode", args: {} };
        }
        if (info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
          return { call: "ToolSearch", args: { query: "EnterPlanMode" } };
        }
      }
      if (!info.calledSet.has("SubmitPlan")) {
        if (info.toolSet.has("SubmitPlan")) {
          return {
            call: "SubmitPlan",
            args: {
              title: "Beta Auth Token Plan",
              markdown: [
                "# Beta Auth Token Plan",
                "",
                "## Steps",
                "1. Replace prefix check in `src/auth.ts` with signed HMAC verification.",
                "2. Add unit tests for expired and malformed tokens.",
                "",
                "## Rollback",
                "Restore previous `verifyToken` implementation in `src/auth.ts`.",
              ].join("\n"),
              question: "Approve Beta Auth Token Plan?",
            },
          };
        }
        if (
          info.toolSet.has("ToolSearch") &&
          info.calledNames.filter((name) => name === "ToolSearch").length < 2
        ) {
          return { call: "ToolSearch", args: { query: "SubmitPlan" } };
        }
      }
      return { text: "Beta Auth Token Plan submitted via EnterPlanMode." };
    }

    // Scenario P3: Re-submit pending Plan on Expert session P2 before forking P2.
    if (p.includes("SCENARIO:P3_P2_RESUBMIT")) {
      const submitCalls = info.calledNames.filter((name) => name === "SubmitPlan").length;
      if (!info.toolSet.has("SubmitPlan") && info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
        return { call: "ToolSearch", args: { query: "SubmitPlan" } };
      }
      if (submitCalls === 0) {
        return {
          call: "SubmitPlan",
          args: {
            title: "PTC Follow-Up Plan Before Fork",
            markdown: [
              "# PTC Follow-Up Plan Before Fork",
              "",
              "## Steps",
              "1. Audit `src/config.rs` retry thresholds.",
              "",
              "## Rollback",
              "Revert `src/config.rs`.",
            ].join("\n"),
            question: "Approve PTC follow-up plan?",
          },
        };
      }
      return { text: "Follow-up plan submitted before fork. V2-VERIFIED" };
    }

    // Scenario G2: Model attempts EnterPlanMode({}) inside paused Goal session G1 (bound to sec-ops@3.0.0).
    // Host MUST reject plans.enter with TASK_SLOT_OCCUPIED; reply includes SEC-OK so sec-delivery accepts.
    if (p.includes("SCENARIO:G2_PAUSED_GOAL_TRY_ENTER_PLAN")) {
      if (!info.calledSet.has("EnterPlanMode")) {
        if (info.toolSet.has("EnterPlanMode")) {
          return { call: "EnterPlanMode", args: {} };
        }
        if (info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
          return { call: "ToolSearch", args: { query: "EnterPlanMode" } };
        }
      }
      const lastOut = info.toolOutputs.at(-1)?.content ?? "";
      return {
        text: `Observed EnterPlanMode refusal while Goal occupies task slot (${lastOut.slice(0, 120)}). SEC-OK`,
      };
    }

    // Scenario G2: Real Expert turn on G1 (sec-ops@3.0.0) while Goal is active:
    // calls main_triage, omits SEC-OK on first draft to verify beforeTurnFinish revise,
    // then includes SEC-OK on revision.
    if (p.includes("SCENARIO:G2_EXPERT_TURN_IN_GOAL")) {
      if (!info.calledSet.has(SEC_OPS_TOOLS.mainTriage)) {
        if (info.toolSet.has(SEC_OPS_TOOLS.mainTriage)) {
          return { call: SEC_OPS_TOOLS.mainTriage, args: { target: "src/auth.ts" } };
        }
        if (info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
          return { call: "ToolSearch", args: { query: SEC_OPS_TOOLS.mainTriage } };
        }
      }
      if (info.revisionCount === 0) {
        return { text: "Completed initial sec-ops triage on src/auth.ts inside active Goal." };
      }
      return { text: "Completed verified sec-ops triage on src/auth.ts inside active Goal. SEC-OK" };
    }

    return { text: "Default stub reply. V2-VERIFIED SEC-OK" };
  };
}

async function main() {
  const { check, summary } = createChecker();
  const harness = createE2EHarness("pi-experts-plan-goal-");
  const { alpha, beta } = seedRichWorkspaces(harness.runRoot);
  const { rustPluginDir } = copyCompanionExamplePlugins(harness.root, harness.runRoot);
  const secOpsDir = join(harness.runRoot, "plugins", "example-sec-ops");
  createSecOpsPluginFixture(secOpsDir);

  const stub = await startConfigurableStub(buildStubDecider());
  let app = null;

  const expectedExperts = [
    "example.rust-auditor/rust-reviewer@2.0.0",
    "example.sec-ops/sec-ops@3.0.0",
  ];

  try {
    await harness.seedHost({
      stubUrl: stub.url,
      workspaces: [alpha, beta],
      pluginDirs: [rustPluginDir, secOpsDir],
      defaultMode: "agent",
    });

    app = await harness.bootDesktop();
    await suppressStartupOverlays(app.renderer);

    const catalog = await waitForExpertsReady(app.renderer, expectedExperts, 30_000);
    check(
      "0. Setup booted real Electron with rust-reviewer@2.0.0 & sec-ops@3.0.0 across alpha + beta",
      catalog.length >= 2,
      catalog.map((e) => `${e.pluginId}/${e.expertId}@${e.latestVersion}`).join(", "),
    );

    // =========================================================================
    // PART 1 — "计划 (Plan)" 状态内容与全生命周期
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario P1 — Orthogonal Plan under PTC + Expert (rust-reviewer@2.0.0)
    // -------------------------------------------------------------------------
    const p2CreateRes = await ipcInvoke(app.renderer, "pi-desktop/session/create", {
      title: "PTC Rust Expert Plan Session",
      mode: "ptc",
      permissionMode: "auto",
      projectPath: alpha,
      expert: {
        pluginId: "example.rust-auditor",
        expertId: "rust-reviewer",
        boundVersion: "2.0.0",
      },
    });
    const sessionP2Id = p2CreateRes?.data?.session?.id;
    if (!p2CreateRes?.ok || !sessionP2Id) {
      throw new Error(`Failed creating P2 PTC Expert session: ${JSON.stringify(p2CreateRes)}`);
    }
    await selectSessionInUI(app.renderer, sessionP2Id);

    const enterPlanP2Res = await ipcInvoke(app.renderer, "pi-desktop/task/enterPlan", {
      sessionId: sessionP2Id,
    });
    const p2AfterEnter = await getSession(app.renderer, sessionP2Id, 50);
    check(
      "P1a. task/enterPlan on PTC Expert session enters task={kind:plan, phase:writing} while preserving mode=ptc & baseMode=ptc",
      enterPlanP2Res?.ok === true &&
        enterPlanP2Res?.data?.task?.kind === "plan" &&
        enterPlanP2Res?.data?.task?.phase === "writing" &&
        p2AfterEnter?.mode === "ptc" &&
        p2AfterEnter?.baseMode === "ptc" &&
        p2AfterEnter?.task?.kind === "plan" &&
        p2AfterEnter?.task?.phase === "writing" &&
        p2AfterEnter?.expert?.expertId === "rust-reviewer" &&
        p2AfterEnter?.expert?.boundVersion === "2.0.0",
      `mode=${p2AfterEnter?.mode}, baseMode=${p2AfterEnter?.baseMode}, task=${JSON.stringify(p2AfterEnter?.task)}`,
    );

    const p1ReqStart = stub.requests.length;
    const p1PromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: sessionP2Id,
      content: "SCENARIO:P1_PLAN_DRAFT draft PTC FFI hardening plan for alpha-rust-service",
    });
    if (!p1PromptRes?.ok) {
      throw new Error(`SCENARIO:P1_PLAN_DRAFT prompt failed: ${JSON.stringify(p1PromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, sessionP2Id, 45_000);

    const p1Reqs = stub.requests.slice(p1ReqStart);
    const p1ToolOutputs = p1Reqs.flatMap((r) => r.toolOutputs.map((o) => o.content));
    const sawMissingRollbackFeedback = p1ToolOutputs.some(
      (txt) => txt.includes("<expert-check-feedback") && txt.includes("missing_rollback"),
    );
    const p1SubmitCalls = Math.max(0, ...p1Reqs.map((r) => r.calledNames.filter((n) => n === "SubmitPlan").length));
    const hadSpuriousDelivery = p1Reqs.some(
      (r) => r.revisionCount > 0 || r.feedbackMessages.some((m) => m.includes("missing_v2_marker")),
    );
    check(
      "P1b. planDraft check rejects SubmitPlan without Rollback (missing_rollback) and accepts retry with Rollback without spurious delivery revision",
      sawMissingRollbackFeedback && p1SubmitCalls >= 1 && p1Reqs.length >= 2 && !hadSpuriousDelivery,
      `reqs=${p1Reqs.length}, sawFeedback=${sawMissingRollbackFeedback}, submitCalls=${p1SubmitCalls}, spuriousDelivery=${hadSpuriousDelivery}`,
    );

    const p2PendingSession1 = await getSession(app.renderer, sessionP2Id, 50);
    const pendingRes1 = await ipcInvoke(app.renderer, "pi-desktop/plans/pending", { sessionId: sessionP2Id });
    const proposal1 = pendingRes1?.data?.plans?.[0] ?? null;
    const filePath1 = taskFilePath(p2PendingSession1?.task);
    const planId1 = taskPlanId(p2PendingSession1?.task);
    const absPlanPath1 = filePath1 ? join(alpha, filePath1) : null;
    const planFilesAfterP1 = listPlanMarkdownFiles(alpha);
    const sha256V1 = proposal1?.artifact?.sha256 ?? null;
    check(
      "P1c. Pending Plan state records task={kind:plan, phase:awaiting_approval, file_path:.pi/plan/*, plan_id}, preserves PTC mode, and writes plan file on disk",
      p2PendingSession1?.task?.kind === "plan" &&
        p2PendingSession1?.task?.phase === "awaiting_approval" &&
        typeof filePath1 === "string" &&
        filePath1.startsWith(".pi/plan/") &&
        Boolean(absPlanPath1 && existsSync(absPlanPath1)) &&
        typeof planId1 === "string" &&
        planId1.length > 0 &&
        planId1 === proposal1?.id &&
        proposal1?.title === "PTC Alpha FFI Hardening Plan" &&
        proposal1?.question === "Approve the revised PTC Alpha FFI hardening plan?" &&
        proposal1?.status === "pending" &&
        p2PendingSession1?.mode === "ptc" &&
        p2PendingSession1?.baseMode === "ptc" &&
        planFilesAfterP1.length === 1,
      `task=${JSON.stringify(p2PendingSession1?.task)}, proposalTitle=${proposal1?.title}, question=${proposal1?.question}, files=${JSON.stringify(planFilesAfterP1)}`,
    );

    const p1UiState = await untilPlanCards(
      app.renderer,
      ({ expectedPath }) => {
        const bar = document.querySelector('[data-testid="plan-approval-bar"][data-kind="plan"][data-status="pending"]');
        const card = document.querySelector(".plan-history-card");
        if (!bar || !card) return null;
        const barTitle = bar.querySelector(".plan-approval-title")?.textContent?.trim() ?? "";
        const barArtifact = bar.querySelector('[data-testid="plan-open-artifact"]')?.textContent?.trim() ?? "";
        const cardTitle = card.querySelector(".plan-history-title")?.textContent?.trim() ?? "";
        const cardArtifact = card.querySelector(".plan-history-artifact")?.textContent?.trim() ?? "";
        const cardText = card.textContent ?? "";
        if (!cardArtifact.includes(expectedPath)) return null;
        return {
          barStatus: bar.getAttribute("data-status"),
          barKind: bar.getAttribute("data-kind"),
          barTitle,
          barArtifact,
          cardTitle,
          cardArtifact,
          cardText,
        };
      },
      { expectedPath: filePath1 },
      "PlanApprovalBar and PlanHistoryCard in DOM after P1 SubmitPlan",
      20_000,
    );
    check(
      "P1d. PlanApprovalBar renders pending title/artifact and PlanHistoryCard (.plan-history-card) renders in transcript with artifact path button",
      p1UiState?.barStatus === "pending" &&
        p1UiState?.barKind === "plan" &&
        p1UiState?.barTitle.includes("PTC Alpha FFI Hardening Plan") &&
        p1UiState?.barArtifact.includes(filePath1) &&
        p1UiState?.cardTitle.includes("PTC Alpha FFI Hardening Plan") &&
        p1UiState?.cardArtifact.includes(filePath1) &&
        /Awaiting approval/i.test(p1UiState?.cardText ?? ""),
      JSON.stringify(p1UiState),
    );

    // -------------------------------------------------------------------------
    // Scenario P2 — 3-Round Mutable Plan Iterations + External Disk Edit
    // PLAN_FILE_MODIFIED + Non-Default Approval Mode (accept-edits) + Execution
    // -------------------------------------------------------------------------
    await clickSelectorCentered(app.renderer, ".plan-approval-reject");
    await app.renderer.until(
      () => !document.querySelector('[data-testid="plan-approval-bar"][data-status="pending"]'),
      null,
      "PlanApprovalBar cleared after Reject #1",
      15_000,
    );
    await waitUntil(async () => {
      const pending = await ipcInvoke(app.renderer, "pi-desktop/plans/pending", { sessionId: sessionP2Id });
      return pending?.ok && (pending.data?.plans?.length ?? 0) === 0;
    }, "zero pending plans after Reject #1", 10_000);

    const p2AfterReject1 = await getSession(app.renderer, sessionP2Id, 100);
    await app.renderer.until(() => Boolean(document.querySelector('[data-testid="plan-exit-writing"]')),
      null, "exit available after returning to Plan writing", 10_000);
    const rejectedCard1Text = await untilPlanCards(
      app.renderer,
      () => {
        const card = document.querySelector(".plan-history-card");
        const txt = card?.textContent ?? "";
        return /Rejected/i.test(txt) ? txt : null;
      },
      null,
      "PlanHistoryCard #1 reflects Rejected badge",
      15_000,
    );
    const rejectedEntry1 = (p2AfterReject1?.planHistory ?? []).find((e) => e.proposal?.id === planId1);
    check(
      "P2a. Reject #1 keeps session.task={kind:plan, phase:writing} (PTC preserved) and updates PlanHistoryCard #1 to Rejected (version=2)",
      p2AfterReject1?.task?.kind === "plan" &&
        p2AfterReject1?.task?.phase === "writing" &&
        p2AfterReject1?.mode === "ptc" &&
        p2AfterReject1?.baseMode === "ptc" &&
        rejectedEntry1?.proposal?.status === "rejected" &&
        rejectedEntry1?.proposal?.version === 2 &&
        /Rejected/i.test(rejectedCard1Text ?? ""),
      `task=${JSON.stringify(p2AfterReject1?.task)}, entry1Status=${rejectedEntry1?.proposal?.status}, entry1Version=${rejectedEntry1?.proposal?.version}`,
    );

    // Round 2: Submit #2 (ITERATION-2) -> overwrites same .pi/plan/<slug>.md in place.
    const iter2PromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: sessionP2Id,
      content: "SCENARIO:P2_PLAN_ITER2 revise PTC FFI plan with ITERATION-2",
    });
    if (!iter2PromptRes?.ok) {
      throw new Error(`SCENARIO:P2_PLAN_ITER2 prompt failed: ${JSON.stringify(iter2PromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, sessionP2Id, 45_000);
    await app.renderer.until(
      () => Boolean(document.querySelector('[data-testid="plan-approval-bar"][data-kind="plan"][data-status="pending"]')),
      null,
      "pending PlanApprovalBar after Submit #2",
      20_000,
    );

    const planFilesAfterIter2 = listPlanMarkdownFiles(alpha);
    const diskContentIter2 = absPlanPath1 && existsSync(absPlanPath1) ? readFileSync(absPlanPath1, "utf8") : "";
    const pendingRes2 = await ipcInvoke(app.renderer, "pi-desktop/plans/pending", { sessionId: sessionP2Id });
    const proposal2 = pendingRes2?.data?.plans?.[0] ?? null;
    const sha256V2 = proposal2?.artifact?.sha256 ?? null;
    const p2AfterIter2 = await getSession(app.renderer, sessionP2Id, 100);
    const iter2Cards = await untilPlanCards(
      app.renderer,
      () => {
        const cards = [...document.querySelectorAll(".plan-history-card")].map((el) => el.textContent ?? "");
        return cards.length >= 2 && /Rejected/i.test(cards[0]) && /Superseded/i.test(cards[0]) ? cards : null;
      },
      null,
      "two PlanHistoryCards with #1 Rejected+Superseded after Submit #2",
      15_000,
    );
    check(
      "P2b. Submit #2 (ITERATION-2) overwrites exact same .pi/plan/*.md in place (1 file, updated sha256) and marks #1 Rejected + Superseded",
      planFilesAfterIter2.length === 1 &&
        planFilesAfterIter2[0] === planFilesAfterP1[0] &&
        diskContentIter2.includes("ITERATION-2") &&
        proposal2?.artifact?.relativePath === filePath1 &&
        Boolean(sha256V2) &&
        sha256V2 !== sha256V1 &&
        (p2AfterIter2?.planHistory ?? []).length === 2 &&
        p2AfterIter2?.planHistory?.[0]?.superseded === true &&
        p2AfterIter2?.planHistory?.[0]?.proposal?.version === 2 &&
        iter2Cards.length === 2 &&
        /Awaiting approval/i.test(iter2Cards[1]),
      `files=${JSON.stringify(planFilesAfterIter2)}, shaChanged=${sha256V2 !== sha256V1}, historyCount=${p2AfterIter2?.planHistory?.length}`,
    );

    // Round 3: Reject #2 -> Submit #3 (ITERATION-3) -> still reuses exact same .pi/plan/<slug>.md file!
    await clickSelectorCentered(app.renderer, ".plan-approval-reject");
    await app.renderer.until(
      () => !document.querySelector('[data-testid="plan-approval-bar"][data-status="pending"]'),
      null,
      "PlanApprovalBar cleared after Reject #2",
      15_000,
    );
    await waitUntil(async () => {
      const pending = await ipcInvoke(app.renderer, "pi-desktop/plans/pending", { sessionId: sessionP2Id });
      return pending?.ok && (pending.data?.plans?.length ?? 0) === 0;
    }, "zero pending plans after Reject #2", 10_000);

    const iter3PromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: sessionP2Id,
      content: "SCENARIO:P2_PLAN_ITER3 finalize PTC FFI plan with ITERATION-3",
    });
    if (!iter3PromptRes?.ok) {
      throw new Error(`SCENARIO:P2_PLAN_ITER3 prompt failed: ${JSON.stringify(iter3PromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, sessionP2Id, 45_000);
    await app.renderer.until(
      () => Boolean(document.querySelector('[data-testid="plan-approval-bar"][data-kind="plan"][data-status="pending"]')),
      null,
      "pending PlanApprovalBar after Submit #3",
      20_000,
    );

    const planFilesAfterIter3 = listPlanMarkdownFiles(alpha);
    const diskContentIter3 = absPlanPath1 && existsSync(absPlanPath1) ? readFileSync(absPlanPath1, "utf8") : "";
    const pendingRes3 = await ipcInvoke(app.renderer, "pi-desktop/plans/pending", { sessionId: sessionP2Id });
    const proposal3 = pendingRes3?.data?.plans?.[0] ?? null;
    const sha256V3 = proposal3?.artifact?.sha256 ?? null;
    const p2AfterIter3 = await getSession(app.renderer, sessionP2Id, 100);
    const iter3CardsCount = await untilPlanCards(
      app.renderer,
      () => {
        const count = document.querySelectorAll(".plan-history-card").length;
        return count >= 3 ? count : null;
      },
      null,
      "three PlanHistoryCards after Submit #3",
      15_000,
    );
    check(
      "P2c. 3rd iteration (ITERATION-3) still reuses the single mutable .pi/plan/*.md file with fresh sha256 and 3 transcript history cards",
      planFilesAfterIter3.length === 1 &&
        planFilesAfterIter3[0] === planFilesAfterP1[0] &&
        diskContentIter3.includes("ITERATION-3") &&
        proposal3?.artifact?.relativePath === filePath1 &&
        Boolean(sha256V3) &&
        sha256V3 !== sha256V2 &&
        sha256V3 !== sha256V1 &&
        (p2AfterIter3?.planHistory ?? []).length === 3 &&
        p2AfterIter3?.planHistory?.[1]?.superseded === true &&
        iter3CardsCount >= 3,
      `files=${JSON.stringify(planFilesAfterIter3)}, sha3Distinct=${sha256V3 !== sha256V2}, cards=${iter3CardsCount}`,
    );

    // External disk edit -> non-default approval mode `accept-edits` -> PLAN_FILE_MODIFIED banner -> confirm latest file -> execution.
    const editedPlan = `${diskContentIter3}\n## External Operator Amendment\nDISK-EDIT-ACCEPT-EDITS\n`;
    writeFileSync(absPlanPath1, editedPlan, "utf8");

    const hasApprovalMenuBtn = await app.renderer.run(() =>
      Boolean(document.querySelector(".plan-approval-approve-menu")),
    );
    if (hasApprovalMenuBtn) {
      await clickSelectorCentered(app.renderer, ".plan-approval-approve-menu");
      await app.renderer.until(
        () => {
          const item = document.querySelector(
            '.plan-approval-menu.is-open button[data-approval-mode="accept-edits"], .plan-approval-menu button[data-approval-mode="accept-edits"]',
          );
          return Boolean(item && !item.disabled);
        },
        null,
        "accept-edits option in approval mode menu",
        10_000,
      );
      await clickSelectorCentered(
        app.renderer,
        '.plan-approval-menu.is-open button[data-approval-mode="accept-edits"], .plan-approval-menu button[data-approval-mode="accept-edits"]',
      );
    } else {
      await clickSelectorCentered(app.renderer, ".plan-approval-approve-main");
    }

    const modifiedBanner = await app.renderer.until(
      () => {
        const banner = document.querySelector('[data-testid="plan-file-modified-banner"]');
        const confirmBtn = document.querySelector('[data-testid="plan-confirm-latest-file"]');
        const bar = document.querySelector('[data-testid="plan-approval-bar"]');
        const approveMain = document.querySelector(".plan-approval-approve-main");
        if (!banner || !confirmBtn) return null;
        return {
          bannerText: banner.textContent?.trim() ?? "",
          barStatus: bar?.getAttribute("data-status") ?? null,
          approveMainLabel: approveMain?.getAttribute("aria-label") ?? approveMain?.textContent?.trim() ?? "",
        };
      },
      null,
      "PLAN_FILE_MODIFIED banner after external disk edit",
      15_000,
    );
    check(
      "P2d. External disk edit under accept-edits triggers PLAN_FILE_MODIFIED banner before execution while keeping plan pending",
      modifiedBanner?.barStatus === "pending" &&
        modifiedBanner?.bannerText.includes(filePath1) &&
        (!hasApprovalMenuBtn || /Accept edits/i.test(modifiedBanner?.approveMainLabel ?? "")),
      JSON.stringify(modifiedBanner),
    );

    writeFileSync(absPlanPath1, diskContentIter3, "utf8");
    const staleApproval = await ipcInvoke(app.renderer, "pi-desktop/plans/resolve", {
      proposalId: proposal3.id,
      sessionId: sessionP2Id,
      turnId: proposal3.turnId,
      toolCallId: proposal3.toolCallId,
      version: proposal3.version,
      action: "approve",
      targetPermissionMode: "accept-edits",
      acknowledgeModifiedSha256: createHash("sha256").update(editedPlan).digest("hex"),
    });
    check(
      "P2d-revert. Restoring the submitted file invalidates confirmation of the external edit",
      staleApproval?.ok &&
        staleApproval.data?.ok === false &&
        staleApproval.data.errorCode === "PLAN_FILE_MODIFIED" &&
        staleApproval.data.fileModified?.currentSha256 === sha256V3 &&
        staleApproval.data.proposal?.status === "pending" &&
        !staleApproval.data.execution,
      `status=${staleApproval?.data?.proposal?.status}, code=${staleApproval?.data?.errorCode}`,
    );
    writeFileSync(absPlanPath1, editedPlan, "utf8");
    const reqIdxBeforeExec = stub.requests.length;
    await clickSelectorCentered(app.renderer, '[data-testid="plan-confirm-latest-file"]');

    const execReq = await waitUntil(
      () =>
        stub.requests
          .slice(reqIdxBeforeExec)
          .find(
            (r) =>
              r.prompt.includes("DISK-EDIT-ACCEPT-EDITS") ||
              r.allUserTexts.some((txt) => txt.includes("DISK-EDIT-ACCEPT-EDITS")),
          ) ?? null,
      "stub receiving approved plan execution prompt with DISK-EDIT-ACCEPT-EDITS",
      30_000,
    );
    await waitForTurnIdle(app.renderer, sessionP2Id, 45_000);
    const p2AfterExec = await waitUntil(async () => {
      const s = await getSession(app.renderer, sessionP2Id, 100);
      return s?.task?.kind === "none" ? s : null;
    }, "P2 session.task.kind === none after execution", 15_000);
    const diskStillPreserved =
      Boolean(absPlanPath1 && existsSync(absPlanPath1)) &&
      readFileSync(absPlanPath1, "utf8").includes("DISK-EDIT-ACCEPT-EDITS");
    check(
      "P2e. Confirm latest executes with DISK-EDIT-ACCEPT-EDITS, releases task slot to none, preserves baseMode=ptc, applies accept-edits, and keeps .pi/plan/*.md on disk",
      Boolean(execReq) &&
        execReq.directTools.includes("codemode") &&
        !execReq.directTools.some(name => name.startsWith("expert_") || name === "Write") &&
        (execReq.prompt.includes("ITERATION-3") ||
          execReq.allUserTexts.some((txt) => txt.includes("ITERATION-3"))) &&
        p2AfterExec?.task?.kind === "none" &&
        p2AfterExec?.baseMode === "ptc" &&
        p2AfterExec?.mode === "ptc" &&
        (!hasApprovalMenuBtn || p2AfterExec?.permissionMode === "accept-edits") &&
        p2AfterExec?.expert?.expertId === "rust-reviewer" &&
        diskStillPreserved,
      `task=${JSON.stringify(p2AfterExec?.task)}, mode=${p2AfterExec?.mode}, baseMode=${p2AfterExec?.baseMode}, permissionMode=${p2AfterExec?.permissionMode}, diskPreserved=${diskStillPreserved}`,
    );

    // -------------------------------------------------------------------------
    // Scenario P3 — Model-Initiated EnterPlanMode + Fork Resets Plan Slot +
    // Real Electron Restart Pending Plan Survival + Exit Keep File
    // -------------------------------------------------------------------------
    const p1CreateRes = await ipcInvoke(app.renderer, "pi-desktop/session/create", {
      title: "Plain Agent Model-Initiated Plan",
      mode: "agent",
      permissionMode: "auto",
      projectPath: beta,
    });
    const sessionP1Id = p1CreateRes?.data?.session?.id;
    if (!p1CreateRes?.ok || !sessionP1Id) {
      throw new Error(`Failed creating P1 plain Agent session: ${JSON.stringify(p1CreateRes)}`);
    }
    await selectSessionInUI(app.renderer, sessionP1Id);

    const p3ModelStartIdx = stub.requests.length;
    const p3ModelPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: sessionP1Id,
      content: "SCENARIO:P3_MODEL_ENTER_PLAN enter plan mode and draft beta auth migration plan",
    });
    if (!p3ModelPromptRes?.ok) {
      throw new Error(`SCENARIO:P3_MODEL_ENTER_PLAN prompt failed: ${JSON.stringify(p3ModelPromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, sessionP1Id, 45_000);

    const p3ModelReqs = stub.requests.slice(p3ModelStartIdx);
    const p3CalledEnterPlan = p3ModelReqs.some((r) => r.calledNames.includes("EnterPlanMode"));
    const p1Pending = await getSession(app.renderer, sessionP1Id, 50);
    const p3CalledSubmitPlan =
      p3ModelReqs.some((r) => r.calledNames.includes("SubmitPlan")) ||
      (p1Pending?.messages ?? []).some((m) => m.role === "tool" && m.toolName === "SubmitPlan");
    const filePathP1 = taskFilePath(p1Pending?.task);
    const absPlanPathP1 = filePathP1 ? join(beta, filePathP1) : null;
    const p1BarBeforeRestart = await app.renderer.until(
      () => {
        const bar = document.querySelector('[data-testid="plan-approval-bar"][data-kind="plan"][data-status="pending"]');
        if (!bar) return null;
        return {
          title: bar.querySelector(".plan-approval-title")?.textContent?.trim() ?? "",
          status: bar.getAttribute("data-status"),
        };
      },
      null,
      "pending PlanApprovalBar on P1 after EnterPlanMode + SubmitPlan",
      20_000,
    );
    check(
      "P3a. Model-initiated EnterPlanMode -> SubmitPlan on plain Agent session P1 enters task={kind:plan, phase:awaiting_approval} and renders pending PlanApprovalBar",
      p3CalledEnterPlan &&
        p3CalledSubmitPlan &&
        p1Pending?.task?.kind === "plan" &&
        p1Pending?.task?.phase === "awaiting_approval" &&
        p1Pending?.baseMode === "agent" &&
        typeof filePathP1 === "string" &&
        filePathP1.startsWith(".pi/plan/") &&
        Boolean(absPlanPathP1 && existsSync(absPlanPathP1)) &&
        p1BarBeforeRestart?.status === "pending" &&
        p1BarBeforeRestart?.title.includes("Beta Auth Token Plan"),
      `enterCalled=${p3CalledEnterPlan}, submitCalled=${p3CalledSubmitPlan}, task=${JSON.stringify(p1Pending?.task)}, bar=${JSON.stringify(p1BarBeforeRestart)}`,
    );

    // Put Expert session P2 back into pending Plan, then Fork P2 -> fork resets Plan slot & inherits Expert.
    const reenterP2Res = await ipcInvoke(app.renderer, "pi-desktop/task/enterPlan", {
      sessionId: sessionP2Id,
    });
    if (!reenterP2Res?.ok) {
      throw new Error(`Failed re-entering Plan on P2 before fork: ${JSON.stringify(reenterP2Res)}`);
    }
    const p2ResubmitRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: sessionP2Id,
      content: "SCENARIO:P3_P2_RESUBMIT draft follow-up PTC plan before fork",
    });
    if (!p2ResubmitRes?.ok) {
      throw new Error(`SCENARIO:P3_P2_RESUBMIT prompt failed: ${JSON.stringify(p2ResubmitRes)}`);
    }
    await waitForTurnIdle(app.renderer, sessionP2Id, 45_000);

    const p2BeforeFork = await getSession(app.renderer, sessionP2Id, 50);
    const forkP2Res = await ipcInvoke(app.renderer, "pi-desktop/session/fork", {
      sessionId: sessionP2Id,
      title: "Forked PTC Rust Expert Session",
    });
    const forkP2Id = forkP2Res?.data?.session?.id;
    if (!forkP2Res?.ok || !forkP2Id) {
      throw new Error(`Failed forking P2 while Plan pending: ${JSON.stringify(forkP2Res)}`);
    }
    const p2OrigAfterFork = await getSession(app.renderer, sessionP2Id, 50);
    const forkP2Session = await getSession(app.renderer, forkP2Id, 50);
    const forkP2StartGoalRes = await ipcInvoke(app.renderer, "pi-desktop/task/startGoal", {
      sessionId: forkP2Id,
      objective: "Verify forked session can immediately start Goal after Plan slot reset",
    });
    check(
      "P3b. Forking pending-Plan Expert session P2 preserves P2 task=plan, resets fork task=none, inherits rust-reviewer@2.0.0 & baseMode=ptc, and allows immediate Goal start",
      p2BeforeFork?.task?.kind === "plan" &&
        p2BeforeFork?.task?.phase === "awaiting_approval" &&
        p2OrigAfterFork?.task?.kind === "plan" &&
        p2OrigAfterFork?.task?.phase === "awaiting_approval" &&
        forkP2Session?.task?.kind === "none" &&
        forkP2Session?.baseMode === "ptc" &&
        forkP2Session?.mode === "ptc" &&
        forkP2Session?.expert?.pluginId === "example.rust-auditor" &&
        forkP2Session?.expert?.expertId === "rust-reviewer" &&
        forkP2Session?.expert?.boundVersion === "2.0.0" &&
        forkP2StartGoalRes?.ok === true &&
        forkP2StartGoalRes?.data?.task?.kind === "goal" &&
        forkP2StartGoalRes?.data?.goal?.status === "active",
      `origTask=${JSON.stringify(p2OrigAfterFork?.task)}, forkTask=${JSON.stringify(forkP2Session?.task)}, forkExpert=${JSON.stringify(forkP2Session?.expert)}, forkGoalOk=${forkP2StartGoalRes?.ok}`,
    );

    // Test clicking [data-testid='plan-exit-keep-file'] in live DOM on P2 (pending Plan) before restart.
    await selectSessionInUI(app.renderer, sessionP2Id);
    const p2ExitBtnReady = await app.renderer.until(
      () => Boolean(document.querySelector('[data-testid="plan-approval-bar"][data-status="pending"] [data-testid="plan-exit-keep-file"]')),
      null,
      "plan-exit-keep-file button on P2 before restart",
      15_000,
    );
    await clickSelectorCentered(app.renderer, '[data-testid="plan-exit-keep-file"]');
    const p2BarUnmounted = await app.renderer.until(
      () => !document.querySelector('[data-testid="plan-approval-bar"]'),
      null,
      "PlanApprovalBar unmounted after plan-exit-keep-file on P2",
      15_000,
    );
    const p2AfterExit = await waitUntil(async () => {
      const s = await getSession(app.renderer, sessionP2Id, 50);
      return s?.task?.kind === "none" ? s : null;
    }, "P2 session.task.kind === none after plan-exit-keep-file", 15_000);
    const p2FileKeptOnDisk = Boolean(absPlanPath1 && existsSync(absPlanPath1));
    check(
      "P3c. Clicking [data-testid='plan-exit-keep-file'] unmounts PlanApprovalBar, releases P2 task=none (mode=ptc), and keeps .pi/plan/*.md on disk",
      p2ExitBtnReady &&
        p2BarUnmounted === true &&
        p2AfterExit?.task?.kind === "none" &&
        p2AfterExit?.mode === "ptc" &&
        p2AfterExit?.baseMode === "ptc" &&
        p2FileKeptOnDisk,
      `unmounted=${p2BarUnmounted}, task=${JSON.stringify(p2AfterExit?.task)}, mode=${p2AfterExit?.mode}, fileKept=${p2FileKeptOnDisk}`,
    );

    // Real Electron Restart while P1 has pending Plan -> host safely interrupts pending approval
    // (`PLAN_APPROVAL_INTERRUPTED`, never replays unsafely), preserves .pi/plan/*.md on disk,
    // and allows clean `task/exitPlan` back to task=none.
    await app.shutdown();
    app = null;
    app = await harness.bootDesktop();
    await suppressStartupOverlays(app.renderer);
    await waitForExpertsReady(app.renderer, expectedExperts, 30_000);

    await selectSessionInUI(app.renderer, sessionP1Id, { waitSidebarMs: 12_000 });
    const p1ApprovalPostRestart = sqliteJson(
      join(harness.dataDir, "pi.sqlite"),
      `SELECT status, error_code FROM plan_approvals WHERE session_id = '${sessionP1Id}' ORDER BY created_at DESC LIMIT 1;`,
    )[0];
    await app.renderer.until(() => Boolean(document.querySelector('[data-testid="plan-exit-writing"]')),
      null, "exit Plan without a pending approval", 15_000);
    await clickSelectorCentered(app.renderer, '[data-testid="plan-exit-writing"]');
    const p1AfterExit = await waitUntil(async () => {
      const session = await getSession(app.renderer, sessionP1Id, 50);
      return session?.task?.kind === "none" ? session : null;
    }, "writing Plan released after restart", 15_000);
    const p1FileKeptOnDisk =
      Boolean(absPlanPathP1 && existsSync(absPlanPathP1)) &&
      readFileSync(absPlanPathP1, "utf8").includes("Beta Auth Token Plan");
    check(
      "P3d. Real Electron restart safely interrupts P1 pending approval (PLAN_APPROVAL_INTERRUPTED), keeps .pi/plan/*.md on disk, and task/exitPlan releases P1 slot to none",
      p1ApprovalPostRestart?.status === "interrupted" &&
        p1ApprovalPostRestart?.error_code === "PLAN_APPROVAL_INTERRUPTED" &&
        p1AfterExit?.task?.kind === "none" &&
        p1AfterExit?.mode === "agent" &&
        p1AfterExit?.baseMode === "agent" &&
        p1FileKeptOnDisk,
      `approval=${JSON.stringify(p1ApprovalPostRestart)}, task=${JSON.stringify(p1AfterExit?.task)}, fileKept=${p1FileKeptOnDisk}`,
    );

    // =========================================================================
    // PART 2 — "持续工作 (Goal)" 状态内容与全生命周期
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario G1 — Goal Creation State Content (Default 256 vs Custom 40 +
    // Acceptance + Orthogonal agent/ptc Base Modes + GoalBar UI + Validation)
    // -------------------------------------------------------------------------
    const g1CreateRes = await ipcInvoke(app.renderer, "pi-desktop/session/create", {
      title: "SecOps Agent Goal Session",
      mode: "agent",
      permissionMode: "auto",
      projectPath: beta,
      expert: {
        pluginId: "example.sec-ops",
        expertId: "sec-ops",
        boundVersion: "3.0.0",
      },
    });
    const sessionG1Id = g1CreateRes?.data?.session?.id;
    if (!g1CreateRes?.ok || !sessionG1Id) {
      throw new Error(`Failed creating G1 SecOps session: ${JSON.stringify(g1CreateRes)}`);
    }

    const g2CreateRes = await ipcInvoke(app.renderer, "pi-desktop/session/create", {
      title: "Plain PTC Goal Session",
      mode: "ptc",
      permissionMode: "auto",
      projectPath: alpha,
    });
    const sessionG2Id = g2CreateRes?.data?.session?.id;
    if (!g2CreateRes?.ok || !sessionG2Id) {
      throw new Error(`Failed creating G2 PTC session: ${JSON.stringify(g2CreateRes)}`);
    }

    const g1ObjectiveInit = "Audit all auth tokens in beta-web-console";
    const g1AcceptanceInit = "All verifyToken calls checked and unit tests pass";
    const startG1Res = await ipcInvoke(app.renderer, "pi-desktop/task/startGoal", {
      sessionId: sessionG1Id,
      objective: g1ObjectiveInit,
      acceptance: g1AcceptanceInit,
    });
    const g1GoalInit = startG1Res?.data?.goal;
    const g1SessionInit = await getSession(app.renderer, sessionG1Id, 20);
    await selectSessionInUI(app.renderer, sessionG1Id);
    const g1BarInit = await app.renderer.until(
      ({ expectedObj }) => {
        const bar = document.querySelector('[data-testid="goal-bar"][data-status="active"]');
        if (!bar) return null;
        const text = bar.textContent ?? "";
        if (!text.includes(expectedObj)) return null;
        return {
          status: bar.getAttribute("data-status"),
          objective: bar.querySelector(".goal-bar-objective")?.textContent?.trim() ?? "",
          turns: bar.querySelector(".goal-bar-turns")?.textContent?.trim() ?? "",
        };
      },
      { expectedObj: g1ObjectiveInit },
      "GoalBar active on G1 with 256 default budget",
      15_000,
    );
    check(
      "G1a. task/startGoal without maxTurns on Agent+SecOps G1 sets default 256 budget, status=active, revision=1, turnsUsed=0, exact objective/acceptance, task={kind:goal, goal_id:G1, phase:running}, baseMode=agent, and renders GoalBar",
      startG1Res?.ok === true &&
        g1GoalInit?.maxTurns === 256 &&
        g1GoalInit?.status === "active" &&
        g1GoalInit?.revision === 1 &&
        g1GoalInit?.turnsUsed === 0 &&
        g1GoalInit?.objective === g1ObjectiveInit &&
        g1GoalInit?.acceptance === g1AcceptanceInit &&
        g1SessionInit?.task?.kind === "goal" &&
        taskGoalId(g1SessionInit?.task) === sessionG1Id &&
        g1SessionInit?.task?.phase === "running" &&
        g1SessionInit?.baseMode === "agent" &&
        g1SessionInit?.mode === "agent" &&
        g1BarInit?.status === "active" &&
        g1BarInit?.objective.includes(g1ObjectiveInit) &&
        g1BarInit?.turns.includes("256"),
      `goal=${JSON.stringify({ maxTurns: g1GoalInit?.maxTurns, status: g1GoalInit?.status, rev: g1GoalInit?.revision, turnsUsed: g1GoalInit?.turnsUsed })}, task=${JSON.stringify(g1SessionInit?.task)}, bar=${JSON.stringify(g1BarInit)}`,
    );

    const g2ObjectiveInit = "Refactor alpha FFI checksum worker in PTC mode";
    const startG2Res = await ipcInvoke(app.renderer, "pi-desktop/task/startGoal", {
      sessionId: sessionG2Id,
      objective: g2ObjectiveInit,
      acceptance: "All Rust unit tests pass cleanly",
      maxTurns: 40,
    });
    const g2GoalInit = startG2Res?.data?.goal;
    const g2SessionInit = await getSession(app.renderer, sessionG2Id, 20);
    await selectSessionInUI(app.renderer, sessionG2Id);
    const g2BarInit = await app.renderer.until(
      ({ expectedObj }) => {
        const bar = document.querySelector('[data-testid="goal-bar"][data-status="active"]');
        if (!bar) return null;
        const text = bar.textContent ?? "";
        if (!text.includes(expectedObj)) return null;
        return {
          status: bar.getAttribute("data-status"),
          objective: bar.querySelector(".goal-bar-objective")?.textContent?.trim() ?? "",
          turns: bar.querySelector(".goal-bar-turns")?.textContent?.trim() ?? "",
        };
      },
      { expectedObj: g2ObjectiveInit },
      "GoalBar active on G2 with custom 40 budget",
      15_000,
    );
    check(
      "G1b. task/startGoal with custom maxTurns=40 on PTC session G2 sets maxTurns=40, preserves baseMode=ptc, and renders 40 in GoalBar",
      startG2Res?.ok === true &&
        g2GoalInit?.maxTurns === 40 &&
        g2GoalInit?.status === "active" &&
        g2SessionInit?.baseMode === "ptc" &&
        g2SessionInit?.mode === "ptc" &&
        g2SessionInit?.task?.kind === "goal" &&
        taskGoalId(g2SessionInit?.task) === sessionG2Id &&
        g2SessionInit?.task?.phase === "running" &&
        g2BarInit?.status === "active" &&
        g2BarInit?.turns.includes("40"),
      `maxTurns=${g2GoalInit?.maxTurns}, baseMode=${g2SessionInit?.baseMode}, task=${JSON.stringify(g2SessionInit?.task)}, bar=${JSON.stringify(g2BarInit)}`,
    );

    // Invalid Goal input validation: blank objective & maxTurns=0.
    const blankObjectiveRes = await ipcInvoke(app.renderer, "pi-desktop/task/startGoal", {
      sessionId: sessionP1Id,
      objective: "   ",
    });
    const zeroTurnsUpdateRes = await ipcInvoke(app.renderer, "pi-desktop/goals/update", {
      sessionId: sessionG1Id,
      expectedRevision: 1,
      maxTurns: 0,
    });
    check(
      "G1c. Invalid Goal inputs rejected cleanly: blank objective -> INVALID_ARGUMENT, goals/update maxTurns=0 -> INVALID_ARGUMENT / GOAL_INVALID_ARGUMENT",
      blankObjectiveRes?.ok === false &&
        blankObjectiveRes?.error?.code === "INVALID_ARGUMENT" &&
        zeroTurnsUpdateRes?.ok === false &&
        ["INVALID_ARGUMENT", "GOAL_INVALID_ARGUMENT"].includes(zeroTurnsUpdateRes?.error?.code),
      `blankErr=${blankObjectiveRes?.error?.code}, zeroTurnsErr=${zeroTurnsUpdateRes?.error?.code}`,
    );

    // -------------------------------------------------------------------------
    // Scenario G2 — Live GoalEditForm DOM Edit + GOAL_REVISION_CONFLICT +
    // Real GoalBar Pause/Resume + Bidirectional Plan Rejection + Expert Turn
    // -------------------------------------------------------------------------
    await selectSessionInUI(app.renderer, sessionG1Id);
    await app.renderer.until(
      () => Boolean(document.querySelector('[data-testid="goal-bar"][data-status="active"] button[aria-label="Edit goal"]')),
      null,
      "Edit goal button inside GoalBar on G1",
      15_000,
    );
    await clickSelectorCentered(app.renderer, '[data-testid="goal-bar"] button[aria-label="Edit goal"]');
    await app.renderer.until(
      () => Boolean(document.querySelector('[data-testid="goal-edit"]')),
      null,
      "GoalEditForm [data-testid='goal-edit'] mounted",
      10_000,
    );

    const g1ObjectiveV2 = "Audit & harden auth tokens v2";
    const g1AcceptanceV2 = "Zero weak token checks remain";
    await app.renderer.run(
      ({ objective, acceptance, maxTurns }) => {
        const form = document.querySelector('[data-testid="goal-edit"]');
        if (!form) throw new Error("GoalEditForm missing");
        const setControlled = (el, val) => {
          const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (!setter) throw new Error(`Value setter missing for ${el.tagName}`);
          el.focus();
          setter.call(el, val);
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const textareas = form.querySelectorAll("textarea");
        const inputs = form.querySelectorAll("input");
        const objEl = form.querySelector('textarea[id$="-objective"]') ?? textareas[0];
        const accEl = form.querySelector('textarea[id$="-acceptance"]') ?? textareas[1];
        const turnsEl = form.querySelector('input[id$="-maxTurns"]') ?? inputs[0];
        if (!objEl || !accEl || !turnsEl) {
          throw new Error("GoalEditForm fields missing");
        }
        setControlled(objEl, objective);
        setControlled(accEl, acceptance);
        setControlled(turnsEl, maxTurns);
      },
      { objective: g1ObjectiveV2, acceptance: g1AcceptanceV2, maxTurns: "128" },
    );
    await app.renderer.until(
      () => {
        const btn = document.querySelector('[data-testid="goal-edit"] button[type="submit"]');
        return Boolean(btn && !btn.disabled);
      },
      null,
      "GoalEditForm Save submit button enabled",
      5_000,
    );
    await clickSelectorCentered(app.renderer, '[data-testid="goal-edit"] button[type="submit"]');

    await app.renderer.until(
      () => !document.querySelector('[data-testid="goal-edit"]'),
      null,
      "GoalEditForm closed after save",
      10_000,
    );
    const g1BarAfterEdit = await app.renderer.until(
      ({ expectedObj, expectedAcc }) => {
        const bar = document.querySelector('[data-testid="goal-bar"]');
        if (!bar) return null;
        const obj = bar.querySelector(".goal-bar-objective")?.textContent?.trim() ?? "";
        const turns = bar.querySelector(".goal-bar-turns")?.textContent?.trim() ?? "";
        const acc = bar.querySelector(".goal-bar-acceptance")?.textContent?.trim() ?? "";
        if (!obj.includes(expectedObj) || !turns.includes("128")) return null;
        return { obj, turns, acc, hasExpectedAcc: acc.includes(expectedAcc) };
      },
      { expectedObj: g1ObjectiveV2, expectedAcc: g1AcceptanceV2 },
      "GoalBar reflecting edited objective, acceptance, and 128 budget",
      15_000,
    );
    const g1GetAfterEdit = await ipcInvoke(app.renderer, "pi-desktop/goals/get", sessionG1Id);
    const g1GoalAfterEdit = g1GetAfterEdit?.data?.goal;
    check(
      "G2a. Live GoalEditForm DOM edit persists revision=2, updated objective/acceptance/maxTurns=128 in goals/get and updates GoalBar live",
      g1GetAfterEdit?.ok === true &&
        g1GoalAfterEdit?.revision === 2 &&
        g1GoalAfterEdit?.objective === g1ObjectiveV2 &&
        g1GoalAfterEdit?.acceptance === g1AcceptanceV2 &&
        g1GoalAfterEdit?.maxTurns === 128 &&
        g1BarAfterEdit?.obj.includes(g1ObjectiveV2) &&
        g1BarAfterEdit?.turns.includes("128") &&
        g1BarAfterEdit?.hasExpectedAcc === true,
      `goal=${JSON.stringify({ rev: g1GoalAfterEdit?.revision, obj: g1GoalAfterEdit?.objective, acc: g1GoalAfterEdit?.acceptance, maxTurns: g1GoalAfterEdit?.maxTurns })}, bar=${JSON.stringify(g1BarAfterEdit)}`,
    );

    // Optimistic concurrency: stale expectedRevision=1 rejected with GOAL_REVISION_CONFLICT.
    const staleUpdateRes = await ipcInvoke(app.renderer, "pi-desktop/goals/update", {
      sessionId: sessionG1Id,
      expectedRevision: 1,
      objective: "Stale revision overwrite should fail",
    });
    const g1AfterStale = (await ipcInvoke(app.renderer, "pi-desktop/goals/get", sessionG1Id))?.data?.goal;
    check(
      "G2b. Stale expectedRevision=1 in goals/update is rejected with GOAL_REVISION_CONFLICT without mutating revision=2",
      staleUpdateRes?.ok === false &&
        staleUpdateRes?.error?.code === "GOAL_REVISION_CONFLICT" &&
        g1AfterStale?.revision === 2 &&
        g1AfterStale?.objective === g1ObjectiveV2,
      `errCode=${staleUpdateRes?.error?.code}, currentRev=${g1AfterStale?.revision}`,
    );

    // Real GoalBar Pause button click.
    await clickSelectorCentered(app.renderer, '[data-testid="goal-bar"] button[aria-label="Pause goal"]');
    await app.renderer.until(
      () => Boolean(document.querySelector('[data-testid="goal-bar"][data-status="paused"] button[aria-label="Resume goal"]')),
      null,
      "GoalBar transitioned to data-status=paused with Resume button",
      15_000,
    );
    const g1PausedGoal = (await ipcInvoke(app.renderer, "pi-desktop/goals/get", sessionG1Id))?.data?.goal;
    const g1PausedSession = await getSession(app.renderer, sessionG1Id, 20);
    check(
      "G2c. Real GoalBar Pause click transitions GoalBar to data-status=paused, goal.status=paused, and session.task.phase=paused",
      g1PausedGoal?.status === "paused" &&
        g1PausedSession?.task?.kind === "goal" &&
        g1PausedSession?.task?.phase === "paused",
      `goalStatus=${g1PausedGoal?.status}, rev=${g1PausedGoal?.revision}, task=${JSON.stringify(g1PausedSession?.task)}`,
    );

    // While G1 is paused, BOTH Plan entry paths MUST fail with TASK_SLOT_OCCUPIED.
    const directEnterPlanWhilePaused = await ipcInvoke(app.renderer, "pi-desktop/task/enterPlan", {
      sessionId: sessionG1Id,
    });
    const reqIdxBeforeModelEnterPlan = stub.requests.length;
    const modelEnterPlanPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: sessionG1Id,
      content: "SCENARIO:G2_PAUSED_GOAL_TRY_ENTER_PLAN attempt EnterPlanMode while Goal is paused",
    });
    if (!modelEnterPlanPromptRes?.ok) {
      throw new Error(`SCENARIO:G2_PAUSED_GOAL_TRY_ENTER_PLAN prompt failed: ${JSON.stringify(modelEnterPlanPromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, sessionG1Id, 45_000);

    const modelEnterPlanReqs = stub.requests.slice(reqIdxBeforeModelEnterPlan);
    const modelCalledEnterPlan = modelEnterPlanReqs.some((r) => r.calledNames.includes("EnterPlanMode"));
    const modelEnterPlanOutputs = modelEnterPlanReqs.flatMap((r) => r.toolOutputs.map((o) => o.content));
    const modelEnterPlanRejected = modelEnterPlanOutputs.some((txt) =>
      /TASK_SLOT_OCCUPIED|occupied|reject|error|failed/i.test(txt),
    );
    const g1AfterBlockedEnter = await getSession(app.renderer, sessionG1Id, 50);
    check(
      "G2d. While Goal is paused, BOTH direct task/enterPlan (TASK_SLOT_OCCUPIED) and model EnterPlanMode tool are rejected and session.task.kind stays goal",
      directEnterPlanWhilePaused?.ok === false &&
        directEnterPlanWhilePaused?.error?.code === "TASK_SLOT_OCCUPIED" &&
        modelCalledEnterPlan &&
        modelEnterPlanRejected &&
        g1AfterBlockedEnter?.task?.kind === "goal" &&
        g1AfterBlockedEnter?.task?.phase === "paused",
      `directErr=${directEnterPlanWhilePaused?.error?.code}, modelCalled=${modelCalledEnterPlan}, toolOutputs=${JSON.stringify(modelEnterPlanOutputs)}, task=${JSON.stringify(g1AfterBlockedEnter?.task)}`,
    );

    // Real GoalBar Resume button click.
    await clickSelectorCentered(app.renderer, '[data-testid="goal-bar"] button[aria-label="Resume goal"]');
    await app.renderer.until(
      () => Boolean(document.querySelector('[data-testid="goal-bar"][data-status="active"] button[aria-label="Pause goal"]')),
      null,
      "GoalBar transitioned back to data-status=active with Pause button",
      15_000,
    );
    const g1ResumedGoal = (await ipcInvoke(app.renderer, "pi-desktop/goals/get", sessionG1Id))?.data?.goal;
    const g1ResumedSession = await getSession(app.renderer, sessionG1Id, 20);
    check(
      "G2e. Real GoalBar Resume click restores data-status=active, goal.status=active, and session.task.phase=running",
      g1ResumedGoal?.status === "active" &&
        g1ResumedSession?.task?.kind === "goal" &&
        g1ResumedSession?.task?.phase === "running",
      `goalStatus=${g1ResumedGoal?.status}, rev=${g1ResumedGoal?.revision}, task=${JSON.stringify(g1ResumedSession?.task)}`,
    );

    // Real Expert turn on G1 (sec-ops@3.0.0 calling main_triage + beforeTurnFinish -> SEC-OK) inside active Goal.
    const reqIdxBeforeSecTurn = stub.requests.length;
    const secTurnPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: sessionG1Id,
      content: "SCENARIO:G2_EXPERT_TURN_IN_GOAL run sec-ops main_triage on src/auth.ts",
    });
    if (!secTurnPromptRes?.ok) {
      throw new Error(`SCENARIO:G2_EXPERT_TURN_IN_GOAL prompt failed: ${JSON.stringify(secTurnPromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, sessionG1Id, 45_000);

    const secTurnReqs = stub.requests.slice(reqIdxBeforeSecTurn);
    const calledMainTriage = secTurnReqs.some((r) => r.calledNames.includes(SEC_OPS_TOOLS.mainTriage));
    const sawSecRevision = secTurnReqs.some((r) => r.revisionCount >= 1);
    const g1AfterSecTurn = await getSession(app.renderer, sessionG1Id, 100);
    const lastG1Assistant = [...(g1AfterSecTurn?.messages ?? [])].reverse().find((m) => m.role === "assistant");
    const g1KvPath = join(harness.dataDir, "session-experts", sessionG1Id, "state", "kv.json");
    const g1Kv = readJsonIfExists(g1KvPath);
    check(
      "G2f. Real Expert turn on G1 (sec-ops@3.0.0 main_triage + beforeTurnFinish -> SEC-OK) succeeds inside active Goal and keeps task={kind:goal, phase:running}",
      calledMainTriage &&
        sawSecRevision &&
        Boolean(lastG1Assistant?.content?.includes("SEC-OK")) &&
        g1Kv?.lastMainTriage?.target === "src/auth.ts" &&
        g1Kv?.activeVersion === "3.0.0" &&
        g1AfterSecTurn?.task?.kind === "goal" &&
        g1AfterSecTurn?.task?.phase === "running",
      `mainTriage=${calledMainTriage}, sawRevision=${sawSecRevision}, kv=${JSON.stringify(g1Kv)}, task=${JSON.stringify(g1AfterSecTurn?.task)}`,
    );

    // -------------------------------------------------------------------------
    // Scenario G3 — Fork Active Goal + Real Restart Auto-Pause + Terminal
    // achieved / Clear Slot Release + Bidirectional goals/start Mutual Exclusion
    // -------------------------------------------------------------------------
    // An active Goal auto-continues turns, so fork requires an idle window:
    // pause the Goal, wait for the turn to settle, fork, then resume the
    // original Goal before the restart exercises the running auto-pause path.
    const g1PreForkGoal = (await ipcInvoke(app.renderer, "pi-desktop/goals/get", sessionG1Id))?.data?.goal;
    const pauseG1ForFork = await ipcInvoke(app.renderer, "pi-desktop/goals/setStatus", {
      sessionId: sessionG1Id,
      status: "paused",
      expectedRevision: g1PreForkGoal.revision,
    });
    if (!pauseG1ForFork?.ok || pauseG1ForFork?.data?.goal?.status !== "paused") {
      throw new Error(`Failed pausing G1 before fork: ${JSON.stringify(pauseG1ForFork)}`);
    }
    await waitForTurnIdle(app.renderer, sessionG1Id, 30_000);
    const forkG1Res = await ipcInvoke(app.renderer, "pi-desktop/session/fork", {
      sessionId: sessionG1Id,
      title: "Forked SecOps Goal Session",
    });
    const forkG1Id = forkG1Res?.data?.session?.id;
    if (!forkG1Res?.ok || !forkG1Id) {
      throw new Error(`Failed forking active Goal session G1: ${JSON.stringify(forkG1Res)}`);
    }
    const forkG1Session = await getSession(app.renderer, forkG1Id, 20);
    const forkG1GoalRes = await ipcInvoke(app.renderer, "pi-desktop/goals/get", forkG1Id);
    const forkG1Kv = readJsonIfExists(join(harness.dataDir, "session-experts", forkG1Id, "state", "kv.json"));
    const resumeG1AfterFork = await ipcInvoke(app.renderer, "pi-desktop/goals/setStatus", {
      sessionId: sessionG1Id,
      status: "active",
      expectedRevision: pauseG1ForFork.data.goal.revision,
    });
    if (!resumeG1AfterFork?.ok || resumeG1AfterFork?.data?.goal?.status !== "active") {
      throw new Error(`Failed resuming G1 after fork: ${JSON.stringify(resumeG1AfterFork)}`);
    }
    const origG1AfterFork = await getSession(app.renderer, sessionG1Id, 20);
    const origG1GoalAfterFork = (await ipcInvoke(app.renderer, "pi-desktop/goals/get", sessionG1Id))?.data?.goal;
    check(
      "G3a. Forking a Goal session preserves the original Goal+task=goal (resumed active/running), resets fork task=none & goals/get=null, and inherits sec-ops@3.0.0 + ctx.state",
      origG1AfterFork?.task?.kind === "goal" &&
        origG1AfterFork?.task?.phase === "running" &&
        origG1GoalAfterFork?.status === "active" &&
        origG1GoalAfterFork?.objective === g1ObjectiveV2 &&
        forkG1Session?.task?.kind === "none" &&
        forkG1GoalRes?.ok === true &&
        forkG1GoalRes?.data?.goal === null &&
        forkG1Session?.expert?.pluginId === "example.sec-ops" &&
        forkG1Session?.expert?.expertId === "sec-ops" &&
        forkG1Session?.expert?.boundVersion === "3.0.0" &&
        forkG1Kv?.lastMainTriage?.target === "src/auth.ts" &&
        forkG1Kv?.activeVersion === "3.0.0",
      `origTask=${JSON.stringify(origG1AfterFork?.task)}, origGoal=${JSON.stringify(origG1GoalAfterFork)}, forkTask=${JSON.stringify(forkG1Session?.task)}, forkGoal=${JSON.stringify(forkG1GoalRes?.data?.goal)}, forkExpert=${JSON.stringify(forkG1Session?.expert)}, forkKv=${JSON.stringify(forkG1Kv)}`,
    );

    // Pause G2 via IPC, keep G1 active (running), then perform Real Electron Restart.
    const g2PreRestartGoal = (await ipcInvoke(app.renderer, "pi-desktop/goals/get", sessionG2Id))?.data?.goal;
    const pauseG2Res = await ipcInvoke(app.renderer, "pi-desktop/goals/setStatus", {
      sessionId: sessionG2Id,
      status: "paused",
      expectedRevision: g2PreRestartGoal.revision,
    });
    if (!pauseG2Res?.ok || pauseG2Res?.data?.goal?.status !== "paused") {
      throw new Error(`Failed pausing G2 before restart: ${JSON.stringify(pauseG2Res)}`);
    }

    await app.shutdown();
    app = null;
    app = await harness.bootDesktop();
    await suppressStartupOverlays(app.renderer);
    await waitForExpertsReady(app.renderer, expectedExperts, 30_000);

    const g1PostRestartGoal = (await ipcInvoke(app.renderer, "pi-desktop/goals/get", sessionG1Id))?.data?.goal;
    const g1PostRestartSession = await getSession(app.renderer, sessionG1Id, 20);
    const g2PostRestartGoal = (await ipcInvoke(app.renderer, "pi-desktop/goals/get", sessionG2Id))?.data?.goal;
    const g2PostRestartSession = await getSession(app.renderer, sessionG2Id, 20);
    await selectSessionInUI(app.renderer, sessionG1Id, { waitSidebarMs: 12_000 });
    const g1BarPostRestart = await app.renderer.until(
      ({ expectedObj }) => {
        const bar = document.querySelector('[data-testid="goal-bar"][data-status="paused"]');
        if (!bar) return null;
        const text = bar.textContent ?? "";
        if (!text.includes(expectedObj)) return null;
        return {
          status: bar.getAttribute("data-status"),
          objective: bar.querySelector(".goal-bar-objective")?.textContent?.trim() ?? "",
          turns: bar.querySelector(".goal-bar-turns")?.textContent?.trim() ?? "",
        };
      },
      { expectedObj: g1ObjectiveV2 },
      "GoalBar auto-paused on G1 after real Electron restart",
      15_000,
    );
    check(
      "G3b. Real Electron restart auto-pauses running Goal G1 (status=paused, task.phase=paused, GoalBar data-status=paused) and preserves paused Goal G2",
      g1PostRestartGoal?.status === "paused" &&
        g1PostRestartGoal?.objective === g1ObjectiveV2 &&
        g1PostRestartGoal?.maxTurns === 128 &&
        g1PostRestartSession?.task?.kind === "goal" &&
        g1PostRestartSession?.task?.phase === "paused" &&
        g1BarPostRestart?.status === "paused" &&
        g1BarPostRestart?.turns.includes("128") &&
        g2PostRestartGoal?.status === "paused" &&
        g2PostRestartSession?.task?.kind === "goal" &&
        g2PostRestartSession?.task?.phase === "paused" &&
        g2PostRestartSession?.baseMode === "ptc",
      `g1Status=${g1PostRestartGoal?.status}, g1Task=${JSON.stringify(g1PostRestartSession?.task)}, g2Status=${g2PostRestartGoal?.status}, g2Task=${JSON.stringify(g2PostRestartSession?.task)}`,
    );

    // Mark G1 achieved -> slot released -> task/enterPlan SUCCEEDS.
    const achieveG1Res = await ipcInvoke(app.renderer, "pi-desktop/goals/setStatus", {
      sessionId: sessionG1Id,
      status: "achieved",
      expectedRevision: g1PostRestartGoal.revision,
    });
    const g1AchievedSession = await getSession(app.renderer, sessionG1Id, 20);
    const g1BarAchieved = await app.renderer.until(
      () => {
        const bar = document.querySelector('[data-testid="goal-bar"][data-status="achieved"]');
        if (!bar) return null;
        return {
          status: bar.getAttribute("data-status"),
          hasPause: Boolean(bar.querySelector('button[aria-label="Pause goal"]')),
          hasResume: Boolean(bar.querySelector('button[aria-label="Resume goal"]')),
          hasEdit: Boolean(bar.querySelector('button[aria-label="Edit goal"]')),
          hasClear: Boolean(bar.querySelector('button[aria-label="Clear goal"]')),
        };
      },
      null,
      "GoalBar data-status=achieved on G1",
      10_000,
    );
    const enterPlanG1AfterAchieved = await ipcInvoke(app.renderer, "pi-desktop/task/enterPlan", {
      sessionId: sessionG1Id,
    });
    check(
      "G3c. Marking G1 achieved releases Task Slot (task.kind=none), renders closed GoalBar, and allows task/enterPlan to succeed",
      achieveG1Res?.ok === true &&
        achieveG1Res?.data?.goal?.status === "achieved" &&
        g1AchievedSession?.task?.kind === "none" &&
        g1BarAchieved?.status === "achieved" &&
        g1BarAchieved?.hasPause === false &&
        g1BarAchieved?.hasResume === false &&
        g1BarAchieved?.hasEdit === false &&
        g1BarAchieved?.hasClear === true &&
        enterPlanG1AfterAchieved?.ok === true &&
        enterPlanG1AfterAchieved?.data?.task?.kind === "plan",
      `achieved=${achieveG1Res?.data?.goal?.status}, postAchievedTask=${g1AchievedSession?.task?.kind}, enterPlan=${JSON.stringify(enterPlanG1AfterAchieved?.data?.task)}`,
    );

    // With G1 now occupying Plan, BOTH task/startGoal AND goals/start MUST fail with TASK_SLOT_OCCUPIED.
    const taskStartGoalBlocked = await ipcInvoke(app.renderer, "pi-desktop/task/startGoal", {
      sessionId: sessionG1Id,
      objective: "Must fail via task/startGoal while Plan occupies slot",
    });
    const goalsStartBlocked = await ipcInvoke(app.renderer, "pi-desktop/goals/start", {
      sessionId: sessionG1Id,
      objective: "Must fail via goals/start while Plan occupies slot",
      acceptance: "Blocked by active Plan",
      budget: { maxTurns: 12, maxTokens: null },
    });
    const g1StillInPlan = await getSession(app.renderer, sessionG1Id, 20);
    check(
      "G3d. While G1 occupies Plan, BOTH task/startGoal and goals/start are rejected with TASK_SLOT_OCCUPIED",
      taskStartGoalBlocked?.ok === false &&
        taskStartGoalBlocked?.error?.code === "TASK_SLOT_OCCUPIED" &&
        goalsStartBlocked?.ok === false &&
        goalsStartBlocked?.error?.code === "TASK_SLOT_OCCUPIED" &&
        g1StillInPlan?.task?.kind === "plan",
      `taskStartGoalErr=${taskStartGoalBlocked?.error?.code}, goalsStartErr=${goalsStartBlocked?.error?.code}, task=${JSON.stringify(g1StillInPlan?.task)}`,
    );

    // Select G2 in UI -> click Clear + Confirm Clear in real GoalBar -> unmounts GoalBar,
    // goals/get -> null, task.kind === none, and task/enterPlan on G2 SUCCEEDS.
    await selectSessionInUI(app.renderer, sessionG2Id, { waitSidebarMs: 12_000 });
    await app.renderer.until(
      ({ expectedObj }) => {
        const bar = document.querySelector('[data-testid="goal-bar"][data-status="paused"]');
        return Boolean(bar && (bar.textContent ?? "").includes(expectedObj));
      },
      { expectedObj: g2ObjectiveInit },
      "paused GoalBar on G2 before Clear",
      15_000,
    );
    await clickSelectorCentered(app.renderer, '[data-testid="goal-bar"] button[aria-label="Clear goal"]');
    await app.renderer.until(
      () =>
        Boolean(document.querySelector('[data-testid="goal-bar"] .goal-bar-confirm')) &&
        Boolean(document.querySelector('[data-testid="goal-bar"] .goal-bar-actions button.btn-primary')),
      null,
      "GoalBar Clear confirmation prompt and primary confirm button",
      10_000,
    );
    await clickSelectorCentered(app.renderer, '[data-testid="goal-bar"] .goal-bar-actions button.btn-primary');
    const g2BarUnmounted = await app.renderer.until(
      () => !document.querySelector('[data-testid="goal-bar"]'),
      null,
      "GoalBar unmounted on G2 after Clear confirm",
      15_000,
    );
    const g2GoalAfterClear = await ipcInvoke(app.renderer, "pi-desktop/goals/get", sessionG2Id);
    const g2SessionAfterClear = await waitUntil(async () => {
      const s = await getSession(app.renderer, sessionG2Id, 20);
      return s?.task?.kind === "none" ? s : null;
    }, "G2 session.task.kind === none after Clear", 10_000);
    const enterPlanG2AfterClear = await ipcInvoke(app.renderer, "pi-desktop/task/enterPlan", {
      sessionId: sessionG2Id,
    });
    check(
      "G3e. Real GoalBar Clear + Confirm on G2 unmounts GoalBar, clears goals/get -> null, releases task=none (PTC preserved), and allows task/enterPlan",
      g2BarUnmounted === true &&
        g2GoalAfterClear?.ok === true &&
        g2GoalAfterClear?.data?.goal === null &&
        g2SessionAfterClear?.task?.kind === "none" &&
        g2SessionAfterClear?.baseMode === "ptc" &&
        enterPlanG2AfterClear?.ok === true &&
        enterPlanG2AfterClear?.data?.task?.kind === "plan",
      `unmounted=${g2BarUnmounted}, goal=${JSON.stringify(g2GoalAfterClear?.data?.goal)}, afterClearTask=${g2SessionAfterClear?.task?.kind}, enterPlan=${JSON.stringify(enterPlanG2AfterClear?.data?.task)}`,
    );
  } finally {
    try {
      await app?.shutdown?.();
    } catch {}
    await stub.close().catch(() => {});
    harness.cleanup();
  }

  const report = summary("e2e-session-experts-plan-goal-states");
  if (report.failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("FATAL E2E error:", err);
  process.exit(1);
});
