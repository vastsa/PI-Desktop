#!/usr/bin/env node
/**
 * Real-Machine Electron E2E: Session Experts Orthogonal Tasks, Mutable Plan Files,
 * Goal Lifecycle, Confirmation Reject+Note, Abort/Steer Guards, and State Quota.
 *
 * Launches the real built Electron Desktop app, real Rust `pi-desktop-host-core`,
 * real Plugin Host Utility Processes (`example.rust-auditor` + `example.sec-ops`),
 * real Node Agent Runtime Sidecar, and drives real Renderer DOM over CDP.
 *
 * Scenarios covered:
 *  1. Orthogonal Plan task (`task/enterPlan` preserves `session.mode === "agent"`),
 *     `planDraft` revise -> accept without spurious `delivery` revision, and
 *     mutable `.pi/plan/*.md` reuse in place across reject -> resubmit.
 *  2. External disk edit -> `PLAN_FILE_MODIFIED` banner -> Branch A
 *     (`plan-exit-keep-file`) & Branch B (`plan-confirm-latest-file` executes
 *     with latest disk content and clears task slot).
 *  3. Goal 256-round fixed default budget, paused Goal holding Task Slot
 *     (`TASK_SLOT_OCCUPIED`), real Electron restart auto-pausing running Goal
 *     while keeping slot occupied, and abandon releasing the slot.
 *  4. `ExpertConfirmationCard` reject + user note (`reject_revise`) same-turn
 *     revision loop with zero fake user messages and persisted `kv.json` state.
 *  5. Slow `beforeTurnFinish` Abort & Steer guards (`example.sec-ops@3.0.0`).
 *  6. `ctx.state` multi-file persistence (`report.md`, `findings.json`,
 *     `kv.json.audit_meta`) & 10 MiB quota enforcement (`LIMIT_EXCEEDED`).
 */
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
  readJsonIfExistsOrSessionKv,
  readMessagesWithReply,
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

async function selectSessionInUI(renderer, sessionId, { waitSidebarMs = 3_000 } = {}) {
  let clickedSidebar = false;
  const deadline = Date.now() + waitSidebarMs;
  while (Date.now() < deadline) {
    const found = await renderer.run(({ id }) => {
      const row = document.querySelector(`[data-sidebar-session-row="${CSS.escape(id)}"]`);
      if (!row) return false;
      const btn = row.querySelector("button.thread-item-main") ?? row.querySelector("button");
      if (btn) btn.click();
      else row.click();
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

    // Scenario 2 Branch B: Approved plan execution prompt.
    if (p.includes("<approved-plan-markdown>") || p.includes("Execute the approved implementation plan now.")) {
      const hasLatestMarker = p.includes("CONFIRM-LATEST-MARKER");
      return {
        text: hasLatestMarker
          ? "Executed approved plan incorporating CONFIRM-LATEST-MARKER. V2-VERIFIED"
          : "Executed approved plan without latest marker. V2-VERIFIED",
      };
    }

    // Scenario 1: Orthogonal Plan draft #1 — first SubmitPlan omits Rollback,
    // triggering planDraft EXPERT_REVISION_REQUIRED (missing_rollback), then retries WITH Rollback.
    if (p.includes("SCENARIO:PLAN_V1")) {
      const submitCalls = info.calledNames.filter((name) => name === "SubmitPlan").length;
      if (!info.toolSet.has("SubmitPlan") && info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
        return { call: "ToolSearch", args: { query: "SubmitPlan" } };
      }
      if (submitCalls === 0) {
        return {
          call: "SubmitPlan",
          args: {
            title: "Alpha FFI Hardening Plan",
            markdown: [
              "# Alpha FFI Hardening Plan",
              "",
              "## Steps",
              "1. Wrap raw pointer in `NonNull<u8>` inside `src/ffi.rs`.",
              "2. Add boundary unit tests in `src/lib.rs`.",
            ].join("\n"),
            question: "Approve the Alpha FFI hardening plan?",
          },
        };
      }
      if (submitCalls === 1) {
        return {
          call: "SubmitPlan",
          args: {
            title: "Alpha FFI Hardening Plan",
            markdown: [
              "# Alpha FFI Hardening Plan",
              "",
              "## Steps",
              "1. Wrap raw pointer in `NonNull<u8>` inside `src/ffi.rs`.",
              "2. Add boundary unit tests in `src/lib.rs`.",
              "",
              "## Rollback",
              "Revert `src/ffi.rs` and `src/lib.rs` to the prior commit.",
            ].join("\n"),
            question: "Approve the revised Alpha FFI hardening plan?",
          },
        };
      }
      return { text: "Plan draft submitted. V2-VERIFIED" };
    }

    // Scenario 1: Resubmit after rejection — must reuse the exact same `.pi/plan/*.md` file in place.
    if (p.includes("SCENARIO:PLAN_V2")) {
      const submitCalls = info.calledNames.filter((name) => name === "SubmitPlan").length;
      if (!info.toolSet.has("SubmitPlan") && info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
        return { call: "ToolSearch", args: { query: "SubmitPlan" } };
      }
      if (submitCalls === 0) {
        return {
          call: "SubmitPlan",
          args: {
            title: "Alpha FFI Hardening Plan v2",
            markdown: [
              "# Alpha FFI Hardening Plan (Revision 2)",
              "",
              "## Steps",
              "1. Wrap raw pointer in `NonNull<u8>`.",
              "2. REVISION-2-MARKER: Run miri check on FFI bounds.",
              "",
              "## Rollback",
              "Revert `src/ffi.rs` and `src/lib.rs`.",
            ].join("\n"),
            question: "Approve Revision 2 of the FFI hardening plan?",
          },
        };
      }
      return { text: "Revision 2 submitted. V2-VERIFIED" };
    }

    // Scenario 2 Branch B: Re-entered Plan submission before disk edit + confirm-latest-file.
    if (p.includes("SCENARIO:PLAN_V3")) {
      const submitCalls = info.calledNames.filter((name) => name === "SubmitPlan").length;
      if (!info.toolSet.has("SubmitPlan") && info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
        return { call: "ToolSearch", args: { query: "SubmitPlan" } };
      }
      if (submitCalls === 0) {
        return {
          call: "SubmitPlan",
          args: {
            title: "Alpha FFI Hardening Plan v3",
            markdown: [
              "# Alpha FFI Hardening Plan (Branch B)",
              "",
              "## Steps",
              "1. Replace raw pointer arithmetic with slice iteration.",
              "",
              "## Rollback",
              "Revert commit on `src/ffi.rs`.",
            ].join("\n"),
            question: "Approve Branch B FFI hardening plan?",
          },
        };
      }
      return { text: "Branch B plan submitted. V2-VERIFIED" };
    }

    // Scenario 4: ExpertConfirmationCard reject + note (`reject_revise`) same-turn loop.
    if (p.includes("SCENARIO:CONFIRM_REJECT_NOTE")) {
      if (info.revisionCount === 0) {
        return { text: "Requesting exemption to retain raw unsafe FFI pointer. NEEDS-CONFIRM" };
      }
      const feedback = info.feedbackMessages.join("\n");
      return {
        text: `Applied user guidance (${feedback.includes("Use NonNull wrapper and add unit test") ? "NonNull + unit test" : "revised"}). V2-VERIFIED`,
      };
    }

    // Scenario 5a: Slow beforeTurnFinish Abort guard.
    if (p.includes("SCENARIO:SLOW_ABORT")) {
      return { text: "Auditing... SLOW-CHECK" };
    }

    // Scenario 5a: Follow-up prompt after abort verifies clean session recovery.
    if (p.includes("SCENARIO:AFTER_ABORT")) {
      return { text: "Post-abort recovery audit complete. SEC-OK" };
    }

    // Scenario 5b: Steer during slow beforeTurnFinish.
    if (p.includes("STEER-OVERRIDE")) {
      return { text: "Pivoted per steer. STEER-FINAL SEC-OK" };
    }
    if (p.includes("SCENARIO:SLOW_STEER")) {
      const slowIdx = info.allUserTexts.findLastIndex((t) => t.includes("SCENARIO:SLOW_STEER"));
      const hasSteerAfter =
        slowIdx >= 0 && info.allUserTexts.slice(slowIdx + 1).some((t) => t.includes("STEER-OVERRIDE"));
      if (hasSteerAfter) {
        return { text: "Pivoted per steer. STEER-FINAL SEC-OK" };
      }
      return { text: "Initial slow draft. SLOW-CHECK" };
    }

    // Scenario 6a: ctx.state multi-file write via SEC_OPS_TOOLS.stateBulkWrite (with ToolSearch fallback).
    if (p.includes("SCENARIO:STATE_MULTI")) {
      if (!info.calledSet.has(SEC_OPS_TOOLS.stateBulkWrite)) {
        if (info.toolSet.has(SEC_OPS_TOOLS.stateBulkWrite)) {
          return { call: SEC_OPS_TOOLS.stateBulkWrite, args: { op: "multi" } };
        }
        if (info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
          return { call: "ToolSearch", args: { query: SEC_OPS_TOOLS.stateBulkWrite } };
        }
      }
      const lastOut = info.toolOutputs.at(-1)?.content ?? "";
      return { text: `Multi-file state written: ${lastOut}. SEC-OK` };
    }

    // Scenario 6b: ctx.state 10 MiB quota enforcement (`LIMIT_EXCEEDED`) via SEC_OPS_TOOLS.stateBulkWrite.
    if (p.includes("SCENARIO:STATE_QUOTA")) {
      if (!info.calledSet.has(SEC_OPS_TOOLS.stateBulkWrite)) {
        if (info.toolSet.has(SEC_OPS_TOOLS.stateBulkWrite)) {
          return { call: SEC_OPS_TOOLS.stateBulkWrite, args: { op: "quota_exceed" } };
        }
        if (info.toolSet.has("ToolSearch") && !info.calledSet.has("ToolSearch")) {
          return { call: "ToolSearch", args: { query: SEC_OPS_TOOLS.stateBulkWrite } };
        }
      }
      const lastOut = info.toolOutputs.at(-1)?.content ?? "";
      return { text: `Quota check result: ${lastOut}. SEC-OK` };
    }

    return { text: `Default stub reply. V2-VERIFIED SEC-OK` };
  };
}

async function main() {
  const { check, summary } = createChecker();
  const harness = createE2EHarness("pi-experts-tasks-guards-");
  const { alpha, beta } = seedRichWorkspaces(harness.runRoot);
  const { rustPluginDir } = copyCompanionExamplePlugins(harness.root, harness.runRoot);
  const secOpsDir = join(harness.runRoot, "plugins", "example-sec-ops");
  createSecOpsPluginFixture(secOpsDir);

  const stub = await startConfigurableStub(buildStubDecider());
  let app = null;

  try {
    await harness.seedHost({
      stubUrl: stub.url,
      workspaces: [alpha, beta],
      pluginDirs: [rustPluginDir, secOpsDir],
      defaultMode: "agent",
    });

    app = await harness.bootDesktop();
    const expectedExperts = [
      "example.rust-auditor/rust-reviewer@2.0.0",
      "example.sec-ops/sec-ops@3.0.0",
    ];
    const catalog = await waitForExpertsReady(app.renderer, expectedExperts, 30_000);
    check(
      "0. Setup loaded example.rust-auditor (rust-reviewer@2.0.0) & example.sec-ops (sec-ops@3.0.0)",
      catalog.length >= 2,
      catalog.map((e) => `${e.pluginId}/${e.expertId}@${e.latestVersion}`).join(", "),
    );

    // =========================================================================
    // Scenario 1: Orthogonal Plan Task + planDraft Revise->Accept + Mutable Plan File Reuse
    // =========================================================================
    const rustCreateRes = await ipcInvoke(app.renderer, "pi-desktop/session/create", {
      title: "Rust Reviewer v2 Plan & Goal Session",
      mode: "agent",
      permissionMode: "auto",
      projectPath: alpha,
      expert: {
        pluginId: "example.rust-auditor",
        expertId: "rust-reviewer",
        boundVersion: "2.0.0",
      },
    });
    const rustSessionId = rustCreateRes?.data?.session?.id;
    if (!rustCreateRes?.ok || !rustSessionId) {
      throw new Error(`Failed creating rust-reviewer@2.0.0 session: ${JSON.stringify(rustCreateRes)}`);
    }
    await selectSessionInUI(app.renderer, rustSessionId);

    const enterPlanRes = await ipcInvoke(app.renderer, "pi-desktop/task/enterPlan", {
      sessionId: rustSessionId,
    });
    const sessionAfterEnterPlan = await getSession(app.renderer, rustSessionId, 20);
    check(
      "1a. task/enterPlan sets task.kind=plan while preserving orthogonal session.mode=agent",
      enterPlanRes?.ok === true &&
        enterPlanRes?.data?.task?.kind === "plan" &&
        sessionAfterEnterPlan?.task?.kind === "plan" &&
        sessionAfterEnterPlan?.mode === "agent",
      `task=${JSON.stringify(sessionAfterEnterPlan?.task)}, mode=${sessionAfterEnterPlan?.mode}`,
    );

    const planV1StartIdx = stub.requests.length;
    const planV1PromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: rustSessionId,
      content: "SCENARIO:PLAN_V1 draft FFI hardening plan for alpha-rust-service",
    });
    if (!planV1PromptRes?.ok) {
      throw new Error(`SCENARIO:PLAN_V1 prompt failed: ${JSON.stringify(planV1PromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, rustSessionId, 45_000);

    const planV1Reqs = stub.requests.slice(planV1StartIdx);
    const planV1ToolOutputs = planV1Reqs.flatMap((r) => r.toolOutputs.map((o) => o.content));
    const sawPlanDraftFeedback = planV1ToolOutputs.some(
      (txt) => txt.includes("<expert-check-feedback") && txt.includes("missing_rollback"),
    );
    const submitAttemptsV1 = Math.max(
      0,
      ...planV1Reqs.map((r) => r.calledNames.filter((n) => n === "SubmitPlan").length),
    );
    const hadSpuriousDeliveryRevision = planV1Reqs.some(
      (r) =>
        r.revisionCount > 0 ||
        r.feedbackMessages.some((msg) => msg.includes("missing_v2_marker")),
    );
    check(
      "1b. planDraft rejects SubmitPlan without Rollback (missing_rollback) and retries with Rollback without spurious delivery revision",
      sawPlanDraftFeedback && submitAttemptsV1 >= 1 && planV1Reqs.length >= 2 && !hadSpuriousDeliveryRevision,
      `reqs=${planV1Reqs.length}, sawPlanDraftFeedback=${sawPlanDraftFeedback}, spuriousDelivery=${hadSpuriousDeliveryRevision}`,
    );

    const pendingBarV1 = await app.renderer.until(
      () => {
        const el = document.querySelector('[data-testid="plan-approval-bar"][data-kind="plan"][data-status="pending"]');
        return el ? { kind: el.getAttribute("data-kind"), status: el.getAttribute("data-status") } : null;
      },
      null,
      "pending PlanApprovalBar after SCENARIO:PLAN_V1",
      20_000,
    );
    const planFilesV1 = listPlanMarkdownFiles(alpha);
    const initialPlanFile = planFilesV1[0] ?? null;
    const initialPlanPath = initialPlanFile ? join(alpha, ".pi", "plan", initialPlanFile) : null;
    const planContentV1 = initialPlanPath && existsSync(initialPlanPath) ? readFileSync(initialPlanPath, "utf8") : "";
    check(
      "1c. PlanApprovalBar renders pending plan in DOM and creates exactly 1 mutable .pi/plan/*.md file with Rollback",
      pendingBarV1?.kind === "plan" &&
        pendingBarV1?.status === "pending" &&
        planFilesV1.length === 1 &&
        Boolean(initialPlanPath) &&
        /rollback/i.test(planContentV1),
      `bar=${JSON.stringify(pendingBarV1)}, files=${JSON.stringify(planFilesV1)}, hasRollback=${/rollback/i.test(planContentV1)}`,
    );

    // Reject plan via real DOM button, wait for rejection, then resubmit and verify in-place file reuse.
    await app.renderer.run(() => {
      const btn = document.querySelector(".plan-approval-reject");
      btn?.scrollIntoView({ block: "center" });
      btn?.click();
    });
    await app.renderer.until(
      () => !document.querySelector('[data-testid="plan-approval-bar"][data-status="pending"]'),
      null,
      "PlanApprovalBar cleared after reject",
      15_000,
    );
    await waitUntil(async () => {
      const pending = await ipcInvoke(app.renderer, "pi-desktop/plans/pending", { sessionId: rustSessionId });
      return pending?.ok && (pending.data?.plans?.length ?? 0) === 0;
    }, "zero pending plans after reject", 10_000);

    const planV2PromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: rustSessionId,
      content: "SCENARIO:PLAN_V2 resubmit revised FFI plan with miri verification",
    });
    if (!planV2PromptRes?.ok) {
      throw new Error(`SCENARIO:PLAN_V2 prompt failed: ${JSON.stringify(planV2PromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, rustSessionId, 45_000);
    await app.renderer.until(
      () => Boolean(document.querySelector('[data-testid="plan-approval-bar"][data-kind="plan"][data-status="pending"]')),
      null,
      "pending PlanApprovalBar after SCENARIO:PLAN_V2",
      20_000,
    );

    const planFilesV2 = listPlanMarkdownFiles(alpha);
    const planContentV2 = initialPlanPath && existsSync(initialPlanPath) ? readFileSync(initialPlanPath, "utf8") : "";
    check(
      "1d. Reject -> resubmit reuses the exact same .pi/plan/*.md file in place with REVISION-2-MARKER",
      planFilesV2.length === 1 &&
        planFilesV2[0] === initialPlanFile &&
        planContentV2.includes("REVISION-2-MARKER"),
      `filesV1=${JSON.stringify(planFilesV1)}, filesV2=${JSON.stringify(planFilesV2)}, hasMarker=${planContentV2.includes("REVISION-2-MARKER")}`,
    );

    // =========================================================================
    // Scenario 2: External Disk Edit -> PLAN_FILE_MODIFIED -> Branch A & Branch B
    // =========================================================================
    writeFileSync(
      initialPlanPath,
      `${planContentV2}\n## External Edit\nUSER-EXTERNAL-EDIT-OK\n`,
      "utf8",
    );
    await app.renderer.run(() => {
      const btn = document.querySelector(".plan-approval-approve-main");
      btn?.scrollIntoView({ block: "center" });
      btn?.click();
    });
    const modifiedBannerState = await app.renderer.until(
      () => {
        const banner = document.querySelector('[data-testid="plan-file-modified-banner"]');
        if (!banner) return null;
        const confirmBtn = document.querySelector('[data-testid="plan-confirm-latest-file"]');
        const exitKeepBtn = document.querySelector('[data-testid="plan-exit-keep-file"]');
        const bar = document.querySelector('[data-testid="plan-approval-bar"]');
        return {
          hasBanner: true,
          hasConfirmLatest: Boolean(confirmBtn),
          hasExitKeepFile: Boolean(exitKeepBtn),
          barStatus: bar?.getAttribute("data-status") ?? null,
        };
      },
      null,
      "plan-file-modified-banner after external disk edit",
      15_000,
    );
    check(
      "2a. External disk edit triggers PLAN_FILE_MODIFIED banner while keeping plan pending",
      modifiedBannerState?.hasBanner === true &&
        modifiedBannerState?.hasConfirmLatest === true &&
        modifiedBannerState?.hasExitKeepFile === true &&
        modifiedBannerState?.barStatus === "pending",
      JSON.stringify(modifiedBannerState),
    );

    // Branch A: Exit Plan & keep edited file on disk.
    await app.renderer.run(() => {
      const btn = document.querySelector('[data-testid="plan-exit-keep-file"]');
      btn?.scrollIntoView({ block: "center" });
      btn?.click();
    });
    const barUnmountedA = await app.renderer.until(
      () => !document.querySelector('[data-testid="plan-approval-bar"]'),
      null,
      "PlanApprovalBar unmounted after plan-exit-keep-file",
      15_000,
    );
    const sessionAfterExitKeep = await waitUntil(async () => {
      const s = await getSession(app.renderer, rustSessionId, 20);
      return s?.task?.kind === "none" ? s : null;
    }, "session.task.kind === none after plan-exit-keep-file", 10_000);
    const fileStillIntactA =
      existsSync(initialPlanPath) && readFileSync(initialPlanPath, "utf8").includes("USER-EXTERNAL-EDIT-OK");
    check(
      "2b. Branch A (plan-exit-keep-file) unmounts bar, releases task slot to none, and keeps edited file on disk",
      barUnmountedA === true && sessionAfterExitKeep?.task?.kind === "none" && fileStillIntactA,
      `unmounted=${barUnmountedA}, task=${JSON.stringify(sessionAfterExitKeep?.task)}, fileIntact=${fileStillIntactA}`,
    );

    // Branch B: Re-enter Plan -> SubmitPlan -> disk edit -> PLAN_FILE_MODIFIED -> confirm-latest-file -> executes latest!
    const reenterPlanRes = await ipcInvoke(app.renderer, "pi-desktop/task/enterPlan", {
      sessionId: rustSessionId,
    });
    if (!reenterPlanRes?.ok) {
      throw new Error(`Failed re-entering Plan for Branch B: ${JSON.stringify(reenterPlanRes)}`);
    }
    const planV3PromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: rustSessionId,
      content: "SCENARIO:PLAN_V3 submit plan for confirm-latest-file test",
    });
    if (!planV3PromptRes?.ok) {
      throw new Error(`SCENARIO:PLAN_V3 prompt failed: ${JSON.stringify(planV3PromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, rustSessionId, 45_000);
    await app.renderer.until(
      () => Boolean(document.querySelector('[data-testid="plan-approval-bar"][data-status="pending"]')),
      null,
      "pending PlanApprovalBar in Branch B",
      20_000,
    );

    const pendingResB = await ipcInvoke(app.renderer, "pi-desktop/plans/pending", {
      sessionId: rustSessionId,
    });
    const relPathB = pendingResB?.data?.plans?.[0]?.artifact?.relativePath;
    const planPathB = relPathB ? join(alpha, relPathB) : initialPlanPath;
    const currentMdB = readFileSync(planPathB, "utf8");
    writeFileSync(planPathB, `${currentMdB}\n## Latest Disk Update\nCONFIRM-LATEST-MARKER\n`, "utf8");

    await app.renderer.run(() => {
      const btn = document.querySelector(".plan-approval-approve-main");
      btn?.scrollIntoView({ block: "center" });
      btn?.click();
    });
    await app.renderer.until(
      () => Boolean(document.querySelector('[data-testid="plan-file-modified-banner"]')),
      null,
      "plan-file-modified-banner in Branch B",
      15_000,
    );

    const reqIdxBeforeConfirmB = stub.requests.length;
    await app.renderer.run(() => {
      const btn = document.querySelector('[data-testid="plan-confirm-latest-file"]');
      btn?.scrollIntoView({ block: "center" });
      btn?.click();
    });

    const execReqB = await waitUntil(
      () =>
        stub.requests
          .slice(reqIdxBeforeConfirmB)
          .find(
            (r) =>
              r.prompt.includes("CONFIRM-LATEST-MARKER") ||
              r.allUserTexts.some((txt) => txt.includes("CONFIRM-LATEST-MARKER")),
          ) ?? null,
      "stub receiving approved plan execution prompt with CONFIRM-LATEST-MARKER",
      30_000,
    );
    await waitForTurnIdle(app.renderer, rustSessionId, 45_000);
    const sessionAfterConfirmB = await waitUntil(async () => {
      const s = await getSession(app.renderer, rustSessionId, 20);
      return s?.task?.kind === "none" ? s : null;
    }, "session.task.kind === none after approved plan execution", 15_000);
    check(
      "2c. Branch B (plan-confirm-latest-file) executes approved plan with CONFIRM-LATEST-MARKER and clears task slot",
      Boolean(execReqB) && sessionAfterConfirmB?.task?.kind === "none",
      `execPromptLen=${execReqB?.prompt?.length ?? 0}, task=${JSON.stringify(sessionAfterConfirmB?.task)}`,
    );

    // =========================================================================
    // Scenario 3: Goal 256 Default Budget + Paused Slot Hold + Restart Auto-Pause + Abandon Release
    // =========================================================================
    const startGoalRes = await ipcInvoke(app.renderer, "pi-desktop/task/startGoal", {
      sessionId: rustSessionId,
      objective: "Harden alpha Rust FFI safety",
    });
    const startedGoal = startGoalRes?.data?.goal;
    const startedTask = startGoalRes?.data?.task;
    check(
      "3a. task/startGoal without maxTurns sets 256 default budget and active/running Goal task slot",
      startGoalRes?.ok === true &&
        startedGoal?.maxTurns === 256 &&
        startedGoal?.status === "active" &&
        startedTask?.kind === "goal" &&
        startedTask?.phase === "running",
      `goal=${JSON.stringify({ maxTurns: startedGoal?.maxTurns, status: startedGoal?.status, rev: startedGoal?.revision })}, task=${JSON.stringify(startedTask)}`,
    );

    const pauseGoalRes = await ipcInvoke(app.renderer, "pi-desktop/goals/setStatus", {
      sessionId: rustSessionId,
      status: "paused",
      expectedRevision: startedGoal.revision,
    });
    const pausedGoal = pauseGoalRes?.data?.goal;
    const enterPlanWhilePaused = await ipcInvoke(app.renderer, "pi-desktop/task/enterPlan", {
      sessionId: rustSessionId,
    });
    check(
      "3b. Paused Goal holds exclusive Task Slot (task/enterPlan rejected with TASK_SLOT_OCCUPIED)",
      pauseGoalRes?.ok === true &&
        pausedGoal?.status === "paused" &&
        enterPlanWhilePaused?.ok === false &&
        enterPlanWhilePaused?.error?.code === "TASK_SLOT_OCCUPIED",
      `pausedStatus=${pausedGoal?.status}, enterPlanErr=${enterPlanWhilePaused?.error?.code}`,
    );

    const resumeGoalRes = await ipcInvoke(app.renderer, "pi-desktop/goals/setStatus", {
      sessionId: rustSessionId,
      status: "active",
      expectedRevision: pausedGoal.revision,
    });
    const resumedGoal = resumeGoalRes?.data?.goal;
    const sessionAfterResume = await getSession(app.renderer, rustSessionId, 20);
    check(
      "3c. Resuming Goal restores status=active and task.phase=running before restart",
      resumeGoalRes?.ok === true &&
        resumedGoal?.status === "active" &&
        sessionAfterResume?.task?.kind === "goal" &&
        sessionAfterResume?.task?.phase === "running",
      `status=${resumedGoal?.status}, rev=${resumedGoal?.revision}, task=${JSON.stringify(sessionAfterResume?.task)}`,
    );

    // Cleanly restart Electron against the same dataDir and verify startup auto-pause.
    await app.shutdown();
    app = null;
    app = await harness.bootDesktop();
    await waitForExpertsReady(app.renderer, expectedExperts, 30_000);

    // IMPORTANT: `pi-desktop/goals/get` takes plain `sessionId` string (NOT an object!).
    const postRestartGoalRes = await ipcInvoke(app.renderer, "pi-desktop/goals/get", rustSessionId);
    const postRestartGoal = postRestartGoalRes?.data?.goal;
    const postRestartSession = await getSession(app.renderer, rustSessionId, 20);
    const enterPlanPostRestart = await ipcInvoke(app.renderer, "pi-desktop/task/enterPlan", {
      sessionId: rustSessionId,
    });
    check(
      "3d. Real Electron restart auto-pauses running Goal and keeps Task Slot occupied (TASK_SLOT_OCCUPIED)",
      postRestartGoalRes?.ok === true &&
        postRestartGoal?.status === "paused" &&
        postRestartSession?.task?.kind === "goal" &&
        postRestartSession?.task?.phase === "paused" &&
        enterPlanPostRestart?.ok === false &&
        enterPlanPostRestart?.error?.code === "TASK_SLOT_OCCUPIED",
      `goalStatus=${postRestartGoal?.status}, task=${JSON.stringify(postRestartSession?.task)}, enterPlanErr=${enterPlanPostRestart?.error?.code}`,
    );

    const abandonRes = await ipcInvoke(app.renderer, "pi-desktop/goals/setStatus", {
      sessionId: rustSessionId,
      status: "abandoned",
      expectedRevision: postRestartGoal.revision,
    });
    const sessionAfterAbandon = await getSession(app.renderer, rustSessionId, 20);
    const enterPlanAfterAbandon = await ipcInvoke(app.renderer, "pi-desktop/task/enterPlan", {
      sessionId: rustSessionId,
    });
    const exitPlanCleanRes = await ipcInvoke(app.renderer, "pi-desktop/task/exitPlan", {
      sessionId: rustSessionId,
    });
    check(
      "3e. Abandoning Goal releases Task Slot (task.kind=none), allowing task/enterPlan + clean exitPlan",
      abandonRes?.ok === true &&
        abandonRes?.data?.goal?.status === "abandoned" &&
        sessionAfterAbandon?.task?.kind === "none" &&
        enterPlanAfterAbandon?.ok === true &&
        enterPlanAfterAbandon?.data?.task?.kind === "plan" &&
        exitPlanCleanRes?.ok === true &&
        exitPlanCleanRes?.data?.task?.kind === "none",
      `abandon=${abandonRes?.data?.goal?.status}, afterAbandonTask=${sessionAfterAbandon?.task?.kind}, enter=${enterPlanAfterAbandon?.ok}, exit=${exitPlanCleanRes?.data?.task?.kind}`,
    );

    // =========================================================================
    // Scenario 4: ExpertConfirmationCard Reject + Note (`reject_revise`) Same-Turn Loop
    // =========================================================================
    await selectSessionInUI(app.renderer, rustSessionId, { waitSidebarMs: 10_000 });
    const sessionBeforeConfirm = await getSession(app.renderer, rustSessionId, 200);
    const userMsgCountBeforeConfirm = (sessionBeforeConfirm?.messages ?? []).filter((m) => m.role === "user").length;
    const reqIdxBeforeConfirmCard = stub.requests.length;

    const confirmPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: rustSessionId,
      content: "SCENARIO:CONFIRM_REJECT_NOTE keep unsafe FFI block as exemption",
    });
    if (!confirmPromptRes?.ok) {
      throw new Error(`SCENARIO:CONFIRM_REJECT_NOTE prompt failed: ${JSON.stringify(confirmPromptRes)}`);
    }

    const confirmCardInfo = await app.renderer.until(
      () => {
        const card = document.querySelector('[data-testid="expert-confirmation-card"][data-status="pending"]');
        if (!card) return null;
        const textarea = card.querySelector("textarea");
        const rejectBtn = card.querySelector('button[data-action-id="reject_revise"]');
        if (!textarea || !rejectBtn) return null;
        return {
          status: card.getAttribute("data-status"),
          title: card.getAttribute("aria-label"),
          hasTextarea: true,
          hasRejectRevise: true,
        };
      },
      null,
      "pending ExpertConfirmationCard with textarea and reject_revise button",
      25_000,
    );
    check(
      "4a. ExpertConfirmationCard renders pending confirmation with note textarea and reject_revise action",
      confirmCardInfo?.status === "pending" &&
        confirmCardInfo?.hasTextarea === true &&
        confirmCardInfo?.hasRejectRevise === true,
      JSON.stringify(confirmCardInfo),
    );

    const userNote = "Use NonNull wrapper and add unit test";
    await app.renderer.run(({ text }) => {
      const el = document.querySelector('[data-testid="expert-confirmation-card"][data-status="pending"] textarea');
      if (!el) throw new Error("ExpertConfirmationCard textarea missing");
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (!setter) throw new Error("HTMLTextAreaElement value setter unavailable");
      setter.call(el, text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }, { text: userNote });
    await sleep(150);
    await app.renderer.run(() => {
      const btn = document.querySelector(
        '[data-testid="expert-confirmation-card"][data-status="pending"] button[data-action-id="reject_revise"]',
      );
      btn?.scrollIntoView({ block: "center" });
      btn?.click();
    });

    await waitForTurnIdle(app.renderer, rustSessionId, 45_000);
    await app.renderer.until(
      () => !document.querySelector('[data-testid="expert-confirmation-card"][data-status="pending"]'),
      null,
      "ExpertConfirmationCard cleared after reject_revise",
      15_000,
    );

    const confirmReqs = stub.requests.slice(reqIdxBeforeConfirmCard);
    const sawFeedbackWithNote = confirmReqs.some((r) =>
      r.feedbackMessages.some((msg) => msg.includes("<expert-check-feedback") && msg.includes(userNote)),
    );
    const msgsAfterConfirm = await readMessagesWithReply(
      async () => (await getSession(app.renderer, rustSessionId, 200))?.messages,
      "V2-VERIFIED",
    );
    const userMsgsAfterConfirm = msgsAfterConfirm.filter((m) => m.role === "user");
    const lastAssistantConfirm = [...msgsAfterConfirm].reverse().find((m) => m.role === "assistant");
    const hasFakeFeedbackUserMsg = userMsgsAfterConfirm.some(
      (m) =>
        String(m.content ?? "").includes("<expert-check-feedback") ||
        String(m.content ?? "").includes(userNote),
    );
    const rustKvPath = join(harness.dataDir, "session-experts", rustSessionId, "state", "kv.json");
    const rustKv = readJsonIfExists(rustKvPath);
    check(
      "4b. reject_revise injects <expert-check-feedback> with user note, completes V2-VERIFIED with zero fake user messages, and persists kv.lastConfirmationAction",
      sawFeedbackWithNote &&
        Boolean(lastAssistantConfirm?.content?.includes("V2-VERIFIED")) &&
        userMsgsAfterConfirm.length === userMsgCountBeforeConfirm + 1 &&
        !hasFakeFeedbackUserMsg &&
        rustKv?.lastConfirmationAction === "reject_revise",
      `sawFeedback=${sawFeedbackWithNote}, userMsgs=${userMsgCountBeforeConfirm}->${userMsgsAfterConfirm.length}, fakeUser=${hasFakeFeedbackUserMsg}, kvAction=${rustKv?.lastConfirmationAction}`,
    );

    // =========================================================================
    // Scenario 5: Slow beforeTurnFinish Abort & Steer Guards (example.sec-ops@3.0.0)
    // =========================================================================
    const secCreateRes = await ipcInvoke(app.renderer, "pi-desktop/session/create", {
      title: "SecOps v3 Slow Guard & State Session",
      mode: "agent",
      permissionMode: "auto",
      projectPath: beta,
      expert: {
        pluginId: "example.sec-ops",
        expertId: "sec-ops",
        boundVersion: "3.0.0",
      },
    });
    const secSessionId = secCreateRes?.data?.session?.id;
    if (!secCreateRes?.ok || !secSessionId) {
      throw new Error(`Failed creating sec-ops@3.0.0 session: ${JSON.stringify(secCreateRes)}`);
    }
    const secStateDir = join(harness.dataDir, "session-experts", secSessionId, "state");
    const secKvPath = join(secStateDir, "kv.json");
    const secFilesDir = join(secStateDir, "files");

    // 5a: Abort during slow beforeTurnFinish check.
    const slowAbortPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: secSessionId,
      content: "SCENARIO:SLOW_ABORT inspect beta auth token checks",
    });
    if (!slowAbortPromptRes?.ok) {
      throw new Error(`SCENARIO:SLOW_ABORT prompt failed: ${JSON.stringify(slowAbortPromptRes)}`);
    }

    const firstSlowStarted = await waitUntil(
      () => {
        const kv = readJsonIfExists(secKvPath);
        return typeof kv?.slowCheckStarted === "number" ? kv.slowCheckStarted : null;
      },
      "kv.slowCheckStarted for SCENARIO:SLOW_ABORT",
      25_000,
      50,
    );

    const t0Abort = Date.now();
    const abortRes = await ipcInvoke(app.renderer, "pi-desktop/agent/abort", {
      sessionId: secSessionId,
    });
    await waitForTurnIdle(app.renderer, secSessionId, 10_000);
    const abortElapsedMs = Date.now() - t0Abort;

    const kvAfterAbort = await waitUntil(
      () => {
        const kv = readJsonIfExists(secKvPath);
        return kv?.slowCheckAborted === true ? kv : null;
      },
      "kv.slowCheckAborted === true after abort",
      5_000,
      50,
    ).catch(() => readJsonIfExists(secKvPath));

    const followUpPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: secSessionId,
      content: "SCENARIO:AFTER_ABORT verify clean follow-up completion",
    });
    if (!followUpPromptRes?.ok) {
      throw new Error(`SCENARIO:AFTER_ABORT prompt failed: ${JSON.stringify(followUpPromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, secSessionId, 30_000);
    const msgsAfterAbortFollowUp = await readMessagesWithReply(
      async () => (await getSession(app.renderer, secSessionId, 50))?.messages,
      "Post-abort recovery",
    );
    const lastAssistantAfterAbort = [...msgsAfterAbortFollowUp]
      .reverse()
      .find((m) => m.role === "assistant");
    check(
      "5a. Abort cancels slow beforeTurnFinish rapidly (<5s), sets slowCheckAborted=true, and follow-up succeeds with SEC-OK",
      abortRes?.ok === true &&
        abortElapsedMs < 5_000 &&
        kvAfterAbort?.slowCheckAborted === true &&
        Boolean(lastAssistantAfterAbort?.content?.includes("SEC-OK")),
      `abortMs=${abortElapsedMs}, slowCheckAborted=${kvAfterAbort?.slowCheckAborted}, followUpOk=${Boolean(lastAssistantAfterAbort?.content?.includes("SEC-OK"))}`,
    );

    // 5b: Steer during slow beforeTurnFinish check.
    const slowSteerPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: secSessionId,
      content: "SCENARIO:SLOW_STEER draft slow security audit",
    });
    const slowSteerTurnId = slowSteerPromptRes?.data?.turnId;
    if (!slowSteerPromptRes?.ok || !slowSteerTurnId) {
      throw new Error(`SCENARIO:SLOW_STEER prompt failed: ${JSON.stringify(slowSteerPromptRes)}`);
    }

    const secondSlowStarted = await waitUntil(
      () => {
        const kv = readJsonIfExists(secKvPath);
        return typeof kv?.slowCheckStarted === "number" && kv.slowCheckStarted > firstSlowStarted
          ? kv.slowCheckStarted
          : null;
      },
      "newer kv.slowCheckStarted for SCENARIO:SLOW_STEER",
      25_000,
      50,
    );

    const t0Steer = Date.now();
    const steerRes = await ipcInvoke(app.renderer, "pi-desktop/agent/steer", {
      sessionId: secSessionId,
      expectedTurnId: slowSteerTurnId,
      content: "STEER-OVERRIDE: pivot to final report",
    });
    await waitForTurnIdle(app.renderer, secSessionId, 10_000);
    const steerElapsedMs = Date.now() - t0Steer;

    const msgsAfterSteer = await readMessagesWithReply(
      async () => (await getSession(app.renderer, secSessionId, 100))?.messages,
      "STEER-FINAL",
    );
    const lastAssistantSteer = [...msgsAfterSteer]
      .reverse()
      .find((m) => m.role === "assistant");
    check(
      "5b. Steer during slow beforeTurnFinish is accepted, invalidates slow check (<10s), and finishes with STEER-FINAL & SEC-OK",
      secondSlowStarted > firstSlowStarted &&
        steerRes?.ok === true &&
        steerRes?.data?.accepted === true &&
        steerElapsedMs < 10_000 &&
        Boolean(lastAssistantSteer?.content?.includes("STEER-FINAL")) &&
        Boolean(lastAssistantSteer?.content?.includes("SEC-OK")),
      `accepted=${steerRes?.data?.accepted}, steerMs=${steerElapsedMs}, reply=${JSON.stringify(lastAssistantSteer?.content?.slice(0, 80))}`,
    );

    // =========================================================================
    // Scenario 6: ctx.state Multi-File Persistence & 10 MiB Quota Enforcement
    // =========================================================================
    const multiPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: secSessionId,
      content: "SCENARIO:STATE_MULTI persist multi-file audit artifacts",
    });
    if (!multiPromptRes?.ok) {
      throw new Error(`SCENARIO:STATE_MULTI prompt failed: ${JSON.stringify(multiPromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, secSessionId, 45_000);

    const reportPath = join(secFilesDir, "report.md");
    const findingsPath = join(secFilesDir, "findings.json");
    const reportTextBeforeQuota = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : "";
    const findingsJson = readJsonIfExists(findingsPath);
    const kvAfterMulti = readJsonIfExists(secKvPath);
    check(
      "6a. ctx.state multi-file write persists state/files/report.md, state/files/findings.json, and kv.json.audit_meta",
      reportTextBeforeQuota.includes("SecOps Audit") &&
        findingsJson?.count === 2 &&
        findingsJson?.status === "reviewed" &&
        kvAfterMulti?.audit_meta?.suite === "tasks-guards" &&
        kvAfterMulti?.audit_meta?.version === "3.0.0",
      `reportBytes=${reportTextBeforeQuota.length}, findings=${JSON.stringify(findingsJson)}, audit_meta=${JSON.stringify(kvAfterMulti?.audit_meta)}`,
    );

    const reqIdxBeforeQuota = stub.requests.length;
    const quotaPromptRes = await ipcInvoke(app.renderer, "pi-desktop/agent/prompt", {
      sessionId: secSessionId,
      content: "SCENARIO:STATE_QUOTA verify 10 MiB state quota rejection",
    });
    if (!quotaPromptRes?.ok) {
      throw new Error(`SCENARIO:STATE_QUOTA prompt failed: ${JSON.stringify(quotaPromptRes)}`);
    }
    await waitForTurnIdle(app.renderer, secSessionId, 45_000);

    const quotaReqs = stub.requests.slice(reqIdxBeforeQuota);
    const quotaOutputs = quotaReqs.flatMap((r) => r.toolOutputs.map((o) => o.content));
    let parsedQuotaResult = null;
    for (const raw of quotaOutputs) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && "quotaRejected" in parsed) {
          parsedQuotaResult = parsed;
        }
      } catch {}
    }
    const quotaMessage = String(parsedQuotaResult?.message ?? quotaOutputs.join("\n"));
    const quotaMentionsLimit = /LIMIT_EXCEEDED|quota/i.test(quotaMessage);
    const reportIntactAfterQuota =
      existsSync(reportPath) && readFileSync(reportPath, "utf8") === reportTextBeforeQuota;
    const blob2Absent = !existsSync(join(secFilesDir, "blob-2.bin"));
    check(
      "6b. ctx.state 10 MiB quota rejects oversized write (quotaRejected=true, LIMIT_EXCEEDED/quota) while keeping report.md intact",
      parsedQuotaResult?.quotaRejected === true &&
        quotaMentionsLimit &&
        reportIntactAfterQuota &&
        blob2Absent,
      `parsed=${JSON.stringify(parsedQuotaResult)}, reportIntact=${reportIntactAfterQuota}, blob2Absent=${blob2Absent}`,
    );
  } finally {
    try {
      await app?.shutdown?.();
    } catch {}
    await stub.close().catch(() => {});
    harness.cleanup();
  }

  const report = summary("e2e-session-experts-tasks-guards");
  if (report.failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("FATAL E2E error:", err);
  process.exit(1);
});
