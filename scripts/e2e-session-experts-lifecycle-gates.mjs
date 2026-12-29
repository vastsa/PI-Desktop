#!/usr/bin/env node
/**
 * Real-Machine Electron E2E: Session Experts Lifecycle & Surface Gates.
 *
 * Covers end-to-end against real Electron + real Rust `pi-desktop-host-core` +
 * real Node Agent Runtime Sidecar + real SQLite + real LAN WebUI HTTP server:
 *
 * 1. Genuine Schema v40 -> v41 Epoch 2 DB migration on real Electron boot:
 *    - Pre-migration backup (`pi.sqlite.v40.bak` at `user_version=40`)
 *    - Live `pi.sqlite` at the current schema version (v41 plus later steps) + `expert_confirmations` table
 *    - 6 legacy sessions normalized (`ptc` pure preserved, others -> `agent`, `epoch=2`, `task_kind='none'`)
 *    - `plan_approvals`, `mode_runs`, `session_goal_state`, `turn_queue`, `kv.app.defaultMode`
 *    - Historical transcript preservation (`session/get` + Sidebar DOM click)
 * 2. Complete `~/.pi/modes/` retirement & Settings UI:
 *    - `modes/catalog` builtin-only, `modes/read` ignores retired overrides & custom modes
 *    - All 7 retired mutation/bundle/skills-open channels return `MODES_RETIRED`
 *    - Settings dialog omits "Modes" nav item; Behavior default mode offers ONLY Agent & PTC
 * 3. Pure in-memory New Task Draft multi-entry switching across 2 projects + Temporary:
 *    - 0 premature DB rows across Project Alpha `+` -> Beta `+` -> Temporary -> Alpha header -> New Task -> `legacy-plan-1` -> Beta `+`
 *    - Composer draft `"SHARED-DRAFT-TEXT-99"` preserved across every switch & session visit
 *    - Atomic submission creates exactly 1 session scoped to `workspaceBeta`
 * 4. Idle `Agent <-> PTC` switching + tool surface rebuild + running-turn `AGENT_BUSY` + Expert `baseModes` rejection
 * 5. Scheduled `reusable_session` skips Expert sessions (and reuses non-Expert sessions)
 * 6. Remote workspace `EXPERT_UNSUPPORTED_SURFACE` on both `session/create` and `session/moveProject`
 * 7. LAN WebUI real HTTP server `readOnly: true, readOnlyReason: "expert"` + HTTP `409 READ_ONLY`
 * 8. Migration idempotency across real Electron restart (Epoch 2 Goal on `legacy-ptc-pure-1` retained as `paused`)
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  copyCompanionExamplePlugins,
  createChecker,
  createE2EHarness,
  createSecOpsPluginFixture,
  freePort,
  getSession,
  ipcInvoke,
  seedRichWorkspaces,
  seedSchemaV40Fixture,
  sleep,
  sqliteExec,
  sqliteJson,
  startConfigurableStub,
} from "./e2e/session-experts-fixtures.mjs";

// A seeded v40 database runs the v40 -> v41 Epoch 2 step and then every later
// migration, so assert the current Rust schema version instead of v41.
const SCHEMA_VERSION = readFileSync(new URL("../crates/host-core/src/db.rs", import.meta.url), "utf8")
  .match(/pub const SCHEMA_VERSION: i64 = (\d+);/)?.[1];

function normalizePath(value) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/\\/g, "/").replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
}

function messageText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
  }
  return JSON.stringify(msg.content ?? "");
}

function sqlEscape(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function waitForDom(renderer, fn, arg, label, timeoutMs = 20_000) {
  if (typeof renderer.until === "function") {
    return renderer.until(fn, arg, label, timeoutMs);
  }
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await renderer.run(fn, arg);
    if (last) return last;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(last)})`);
}

async function waitForAgentRunning(renderer, sessionId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await ipcInvoke(renderer, "pi-desktop/agent/getStatus", sessionId);
    const running = res?.data?.status?.isRunning ?? res?.data?.running;
    if (res?.ok && running === true) return res.data;
    await sleep(80);
  }
  throw new Error(`Session ${sessionId} did not enter running state within ${timeoutMs}ms`);
}

async function waitForAgentIdle(renderer, sessionId, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await ipcInvoke(renderer, "pi-desktop/agent/getStatus", sessionId);
    const running = res?.data?.status?.isRunning ?? res?.data?.running;
    if (res?.ok && running === false) return res.data;
    await sleep(150);
  }
  throw new Error(`Session ${sessionId} did not become idle within ${timeoutMs}ms`);
}

async function waitForSessionRow(renderer, sessionId, projectPathToExpand = null, timeoutMs = 20_000) {
  const hasRow = await renderer.run(
    (id) => Boolean(document.querySelector(`[data-sidebar-session-row="${CSS.escape(id)}"]`)),
    sessionId,
  );
  if (!hasRow && projectPathToExpand) {
    // Expand the owning project group if it was collapsed by an earlier header click.
    await renderer.run((targetKey) => {
      const norm = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
      const section = [...document.querySelectorAll("section[data-sidebar-project-group]")].find(
        (el) => norm(el.getAttribute("data-sidebar-project-group")) === targetKey,
      );
      if (section?.classList.contains("is-collapsed")) {
        section.querySelector('button[data-action="toggle-project-collapse"]')?.click();
      }
    }, normalizePath(projectPathToExpand));
  }
  await waitForDom(
    renderer,
    (id) => Boolean(document.querySelector(`[data-sidebar-session-row="${CSS.escape(id)}"]`)),
    sessionId,
    `sidebar session row ${sessionId}`,
    timeoutMs,
  );
}

async function clickSidebarSessionRow(renderer, sessionId, projectPathToExpand = null) {
  await waitForSessionRow(renderer, sessionId, projectPathToExpand);
  const clicked = await renderer.run((id) => {
    const row = document.querySelector(`[data-sidebar-session-row="${CSS.escape(id)}"]`);
    if (!row) return false;
    const btn = row.querySelector("button.thread-item-main") ?? row.querySelector("button");
    if (btn) btn.click();
    else row.click();
    return true;
  }, sessionId);
  if (!clicked) throw new Error(`Failed to click sidebar session row ${sessionId}`);
  await waitForDom(
    renderer,
    (id) => {
      const row = document.querySelector(`[data-sidebar-session-row="${CSS.escape(id)}"]`);
      return Boolean(row && (row.classList.contains("active") || row.querySelector('button[aria-current="page"]')));
    },
    sessionId,
    `sidebar session row ${sessionId} active`,
    10_000,
  ).catch(() => {});
  await sleep(200);
}

async function clickProjectAddButton(renderer, projectPath) {
  const targetKey = normalizePath(projectPath);
  const ok = await renderer.run((key) => {
    const norm = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
    const section = [...document.querySelectorAll("section[data-sidebar-project-group]")].find(
      (el) => norm(el.getAttribute("data-sidebar-project-group")) === key,
    );
    const btn = section?.querySelector("button.sidebar-session-group-add");
    if (!btn) return false;
    btn.click();
    return true;
  }, targetKey);
  if (!ok) throw new Error(`Could not find sidebar + button for project ${projectPath}`);
  await waitForDom(
    renderer,
    (key) => {
      const norm = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
      const active = document.querySelector('section[data-sidebar-project-group][data-current-workspace="true"]');
      const hasDraftComposer = Boolean(
        document.querySelector('[data-testid="composer-plus-trigger"]') &&
          document.querySelector('[data-composer-dock="home"]'),
      );
      return Boolean(active && norm(active.getAttribute("data-sidebar-project-group")) === key && hasDraftComposer);
    },
    targetKey,
    `active workspace ${targetKey} with draft picker ready`,
    10_000,
  );
  await sleep(250);
}

async function clickProjectHeader(renderer, projectPath) {
  const targetKey = normalizePath(projectPath);
  const ok = await renderer.run((key) => {
    const norm = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
    const section = [...document.querySelectorAll("section[data-sidebar-project-group]")].find(
      (el) => norm(el.getAttribute("data-sidebar-project-group")) === key,
    );
    const btn = section?.querySelector('button[data-action="toggle-project-collapse"]');
    if (!btn) return false;
    btn.click();
    return true;
  }, targetKey);
  if (!ok) throw new Error(`Could not find sidebar header button for project ${projectPath}`);
  await waitForDom(
    renderer,
    (key) => {
      const norm = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
      const active = document.querySelector('section[data-sidebar-project-group][data-current-workspace="true"]');
      return Boolean(active && norm(active.getAttribute("data-sidebar-project-group")) === key);
    },
    targetKey,
    `active workspace after header click ${targetKey}`,
    10_000,
  );
  await sleep(250);
}

async function readComposerText(renderer) {
  return renderer.run(() => {
    const el = document.querySelector('div.composer-input[contenteditable="true"]');
    return el ? (el.textContent ?? "") : null;
  });
}

async function insertDraftComposerText(renderer, text) {
  await waitForDom(
    renderer,
    () => Boolean(document.querySelector('div.composer-input[contenteditable="true"]')),
    null,
    "editable composer input",
    15_000,
  );
  // Use CDP focus + trusted typing first, falling back to execCommand + InputEvent if needed.
  await renderer.click('div.composer-input[contenteditable="true"]');
  await renderer.type(text);
  const synced = await waitForDom(
    renderer,
    (expected) => {
      const el = document.querySelector('div.composer-input[contenteditable="true"]');
      const sendBtn = document.querySelector(".send-btn");
      return Boolean(el && (el.textContent ?? "").includes(expected) && sendBtn && !sendBtn.disabled);
    },
    text,
    "composer text synced with React state",
    5_000,
  ).catch(() => false);
  if (!synced) {
    await renderer.run((expected) => {
      const el = document.querySelector('div.composer-input[contenteditable="true"]');
      if (!el) return;
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand("insertText", false, expected);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: expected }));
    }, text);
    await waitForDom(
      renderer,
      (expected) => {
        const el = document.querySelector('div.composer-input[contenteditable="true"]');
        const sendBtn = document.querySelector(".send-btn");
        return Boolean(el && (el.textContent ?? "").includes(expected) && sendBtn && !sendBtn.disabled);
      },
      text,
      "composer text synced after execCommand fallback",
      5_000,
    );
  }
}

async function safeShutdownDesktop(desktop) {
  if (!desktop) return;
  try {
    await desktop.shutdown();
  } catch {
    // Best-effort fallback in case shutdown encounters already-closed handles.
    try { desktop.renderer?.close?.(); } catch {}
    try { desktop.electron?.child?.kill?.("SIGTERM"); } catch {}
  }
}

async function main() {
  const { check, summary } = createChecker();
  const harness = createE2EHarness("pi-experts-lifecycle-gates-");
  let stub = null;
  let desktop = null;
  let lanStarted = false;

  try {
    // -------------------------------------------------------------------------
    // Setup: rich workspaces, plugins, configurable LLM stub, Schema v40 DB
    // -------------------------------------------------------------------------
    const { alpha, beta } = seedRichWorkspaces(harness.runRoot);
    const { rustPluginDir, guardPluginDir } = copyCompanionExamplePlugins(harness.root, harness.runRoot);
    const secOpsDir = join(harness.runRoot, "plugins", "example-sec-ops");
    createSecOpsPluginFixture(secOpsDir);

    stub = await startConfigurableStub(async (info) => {
      const prompt = info.prompt ?? "";
      if (prompt.includes("SCENARIO:SLOW_TURN")) {
        return { text: "SLOW_TURN_COMPLETED", delayMs: 3500 };
      }
      if (prompt.includes("SCENARIO:MODE_CHECK_1")) {
        return { text: "MODE_CHECK_1_OK" };
      }
      if (prompt.includes("SCENARIO:MODE_CHECK_2")) {
        return { text: "MODE_CHECK_2_OK" };
      }
      if (prompt.includes("SCENARIO:MODE_CHECK_3")) {
        return { text: "MODE_CHECK_3_OK" };
      }
      if (prompt.includes("SHARED-DRAFT-TEXT-99")) {
        return { text: "DRAFT_SUBMIT_ACK" };
      }
      return { text: "LIFECYCLE_GATES_OK" };
    });

    const { dbPath } = await seedSchemaV40Fixture({
      hostBin: harness.hostBin,
      dataDir: harness.dataDir,
      homeDir: harness.homeDir,
      isolatedEnv: harness.isolatedEnv,
      stubUrl: stub.url,
      workspaceAlpha: alpha,
      workspaceBeta: beta,
      pluginDirs: [rustPluginDir, guardPluginDir, secOpsDir],
    });

    // Boot real Electron against the seeded Schema v40 DB (triggers real v40 -> v41 Epoch 2 migration).
    desktop = await harness.bootDesktop();
    let { renderer } = desktop;

    // Wait for Expert registry (at least example.rust-auditor) and both project groups to hydrate.
    await waitForDom(
      renderer,
      async () => {
        const res = await window.piDesktop.invoke("pi-desktop/experts/list", { projectPath: null });
        const experts = res?.data?.experts ?? [];
        return experts.some((e) => e.pluginId === "example.rust-auditor" && e.expertId === "rust-reviewer");
      },
      null,
      "rust-reviewer expert loaded",
      25_000,
    );

    const settingsRes = await ipcInvoke(renderer, "pi-desktop/settings/get");
    const defaultProviderId = settingsRes?.data?.defaultProviderId ?? undefined;
    const defaultModelId = settingsRes?.data?.defaultModelId ?? undefined;

    // =========================================================================
    // Scenario 1 — Genuine Schema v40 -> v41 Real Electron Boot Migration,
    //              Backup, & History Preservation
    // =========================================================================
    const bakPath = join(harness.dataDir, "pi.sqlite.v40.bak");
    const bakExists = existsSync(bakPath);
    const bakVersion = bakExists ? sqliteExec(bakPath, "PRAGMA user_version;") : null;
    check(
      "1a. Pre-migration backup pi.sqlite.v40.bak exists with PRAGMA user_version=40",
      bakExists && bakVersion === "40",
      `exists=${bakExists}, user_version=${bakVersion}`,
    );

    const liveVersion = sqliteExec(dbPath, "PRAGMA user_version;");
    const confirmationsTable = sqliteJson(
      dbPath,
      "SELECT name FROM sqlite_master WHERE type='table' AND name='expert_confirmations';",
    );
    check(
      `1b. Live pi.sqlite reached user_version=${SCHEMA_VERSION} (v40 -> v41 Epoch 2 plus later steps) and created expert_confirmations table`,
      liveVersion === SCHEMA_VERSION && confirmationsTable.length === 1,
      `user_version=${liveVersion}, tableCount=${confirmationsTable.length}`,
    );

    const legacyIds = [
      "legacy-ptc-pure-1",
      "legacy-plan-1",
      "legacy-goal-1",
      "legacy-custom-1",
      "legacy-ptc-custom-1",
      "legacy-agent-goal-1",
    ];
    const migratedSessions = sqliteJson(
      dbPath,
      `SELECT id, mode, base_mode, epoch, task_kind, task_phase, mode_snapshot_hash,
              expert_plugin_id, expert_id, expert_bound_version
       FROM sessions
       WHERE id IN (${legacyIds.map(sqlEscape).join(",")});`,
    );
    const byId = new Map(migratedSessions.map((row) => [row.id, row]));

    const ptcPure = byId.get("legacy-ptc-pure-1");
    check(
      "1c. Builtin pure PTC session (legacy-ptc-pure-1) preserved as mode=ptc, base_mode=ptc, epoch=2, task_kind=none",
      Boolean(
        ptcPure &&
          ptcPure.mode === "ptc" &&
          ptcPure.base_mode === "ptc" &&
          Number(ptcPure.epoch) === 2 &&
          ptcPure.task_kind === "none" &&
          ptcPure.task_phase === null &&
          ptcPure.mode_snapshot_hash === null,
      ),
      JSON.stringify(ptcPure),
    );

    const normalizedToAgentIds = [
      "legacy-plan-1",
      "legacy-goal-1",
      "legacy-custom-1",
      "legacy-ptc-custom-1",
      "legacy-agent-goal-1",
    ];
    const normalizedBad = normalizedToAgentIds.filter((id) => {
      const row = byId.get(id);
      return !(
        row &&
        row.mode === "agent" &&
        row.base_mode === "agent" &&
        Number(row.epoch) === 2 &&
        row.task_kind === "none" &&
        row.task_phase === null &&
        row.mode_snapshot_hash === null &&
        row.expert_plugin_id === null
      );
    });
    check(
      "1d. All other 5 legacy sessions normalized to mode=agent, base_mode=agent, epoch=2, task_kind=none, task_phase=NULL, mode_snapshot_hash=NULL",
      normalizedBad.length === 0,
      normalizedBad.length === 0
        ? "all 5 rows normalized cleanly"
        : `mismatched=${normalizedBad.map((id) => JSON.stringify(byId.get(id))).join("; ")}`,
    );

    const planApproval = sqliteJson(
      dbPath,
      "SELECT request_id, status, error_code FROM plan_approvals WHERE request_id = 'legacy-plan-req-1';",
    )[0];
    check(
      "1e. Legacy pending plan_approvals row archived as status=interrupted, error_code=EPOCH_MIGRATED",
      planApproval?.status === "interrupted" && planApproval?.error_code === "EPOCH_MIGRATED",
      JSON.stringify(planApproval),
    );

    const modeRun = sqliteJson(
      dbPath,
      "SELECT id, state, wait_reason FROM mode_runs WHERE id = 'mr-custom-1';",
    )[0];
    check(
      "1f. Legacy waiting mode_runs row archived as state=stopped, wait_reason=NULL",
      modeRun?.state === "stopped" && modeRun?.wait_reason === null,
      JSON.stringify(modeRun),
    );

    const activeGoalRows = sqliteJson(
      dbPath,
      "SELECT COUNT(*) AS c FROM session_goal_state WHERE status IN ('active','paused') OR next_due_at IS NOT NULL;",
    )[0];
    const archivedGoalRows = sqliteJson(
      dbPath,
      "SELECT session_id, status, next_due_at FROM session_goal_state ORDER BY session_id;",
    );
    check(
      "1g. Legacy session_goal_state has zero active/paused rows or non-NULL next_due_at timers",
      Number(activeGoalRows?.c) === 0 && archivedGoalRows.length >= 2,
      `activeOrTimed=${activeGoalRows?.c}, rows=${JSON.stringify(archivedGoalRows)}`,
    );

    const queueRows = sqliteJson(dbPath, "SELECT id, start_goal FROM turn_queue ORDER BY id;");
    const hasLegacyGoalQueue = queueRows.some((r) => r.id === "tq-legacy-goal" || Number(r.start_goal) === 1);
    const hasNormalQueue = queueRows.some((r) => r.id === "tq-legacy-normal" && Number(r.start_goal) === 0);
    check(
      "1h. turn_queue purged tq-legacy-goal (start_goal=1) while preserving tq-legacy-normal (start_goal=0)",
      !hasLegacyGoalQueue && hasNormalQueue,
      JSON.stringify(queueRows),
    );

    const appKvRow = sqliteJson(dbPath, "SELECT value_json FROM kv WHERE ns='app' AND key='app';")[0];
    const appKvParsed = appKvRow?.value_json ? JSON.parse(appKvRow.value_json) : null;
    check(
      "1i. kv(ns='app', key='app') normalized defaultMode from 'plan' to 'agent'",
      appKvParsed?.defaultMode === "agent",
      `defaultMode=${appKvParsed?.defaultMode}`,
    );

    const legacyPlanSession = await getSession(renderer, "legacy-plan-1", 50);
    const legacyCustomSession = await getSession(renderer, "legacy-custom-1", 50);
    const legacyPlanTexts = (legacyPlanSession?.messages ?? []).map(messageText).join("\n");
    const legacyCustomTexts = (legacyCustomSession?.messages ?? []).map(messageText).join("\n");

    await clickSidebarSessionRow(renderer, "legacy-plan-1", alpha);
    const legacyPlanVisibleInDom = await waitForDom(
      renderer,
      () => document.body.innerText.includes("Historical plan reply preserved across v40->v41."),
      null,
      "legacy-plan-1 transcript rendered in DOM",
      15_000,
    ).catch(() => false);

    check(
      "1j. Historical transcripts preserved via session/get (legacy-plan-1 & legacy-custom-1) and rendered on sidebar click",
      legacyPlanTexts.includes("Draft migration plan for alpha service") &&
        legacyPlanTexts.includes("Historical plan reply preserved across v40->v41.") &&
        legacyCustomTexts.includes("Run custom-review checklist") &&
        legacyCustomTexts.includes("Custom review history preserved.") &&
        Boolean(legacyPlanVisibleInDom),
      `planMsgs=${legacyPlanSession?.messages?.length ?? 0}, customMsgs=${legacyCustomSession?.messages?.length ?? 0}, domRendered=${legacyPlanVisibleInDom}`,
    );

    // =========================================================================
    // Scenario 2 — Complete `~/.pi/modes/` Retirement & Settings UI
    // =========================================================================
    const modesCatalogRes = await ipcInvoke(renderer, "pi-desktop/modes/catalog");
    const catalogModes = modesCatalogRes?.data?.modes ?? [];
    const catalogIds = catalogModes.map((m) => m.id).sort();
    const allBuiltinUncustomized =
      catalogModes.length === 4 &&
      catalogModes.every((m) => m.source === "builtin" && m.customized !== true);
    check(
      "2a. modes/catalog exposes ONLY builtin agent/ptc/plan/goal (customized=false, custom-review absent)",
      modesCatalogRes?.ok === true &&
        JSON.stringify(catalogIds) === JSON.stringify(["agent", "goal", "plan", "ptc"]) &&
        allBuiltinUncustomized &&
        !catalogIds.includes("custom-review"),
      JSON.stringify(catalogModes.map((m) => ({ id: m.id, source: m.source, customized: m.customized }))),
    );

    const readCustomRes = await ipcInvoke(renderer, "pi-desktop/modes/read", "custom-review");
    const readAgentRes = await ipcInvoke(renderer, "pi-desktop/modes/read", "agent");
    check(
      "2b. modes/read fails for custom-review (MODE_NOT_FOUND) and returns builtin source for agent without retired override",
      readCustomRes?.ok === false &&
        readCustomRes?.error?.code === "MODE_NOT_FOUND" &&
        readAgentRes?.ok === true &&
        readAgentRes?.data?.builtin === true &&
        typeof readAgentRes?.data?.source === "string" &&
        readAgentRes.data.source.length > 0 &&
        !readAgentRes.data.source.includes("RETIRED-AGENT-OVERRIDE-PROMPT"),
      `custom=${readCustomRes?.error?.code}, agentBuiltin=${readAgentRes?.data?.builtin}, hasRetiredOverride=${Boolean(readAgentRes?.data?.source?.includes("RETIRED-AGENT-OVERRIDE-PROMPT"))}`,
    );

    const retiredCalls = [
      [
        "pi-desktop/modes/write",
        [{ id: "custom-new", source: "---\nname: custom-new\ndescription: retired\n---\nhello\n" }],
      ],
      ["pi-desktop/modes/bundle/read", ["agent"]],
      [
        "pi-desktop/modes/bundle/write",
        [{ id: "custom-bundle", source: "name: custom-bundle\nprompt: prompt.md\n", prompt: "hello", agents: {} }],
      ],
      ["pi-desktop/modes/copy", [{ fromId: "agent", toId: "custom-copy" }]],
      ["pi-desktop/modes/delete", ["custom-review"]],
      ["pi-desktop/modes/bundle/settings", [{ id: "agent", includeGlobalSubagents: false }]],
      ["pi-desktop/modes/skills/open", ["agent"]],
    ];
    const retiredResults = [];
    for (const [channel, args] of retiredCalls) {
      const res = await ipcInvoke(renderer, channel, ...args);
      retiredResults.push({
        channel,
        ok: res?.ok === false && res?.error?.code === "MODES_RETIRED",
        code: res?.error?.code ?? (res?.ok ? "OK" : "UNKNOWN"),
      });
    }
    check(
      "2c. All 7 retired modes write/bundle/copy/delete/settings/skills-open channels return MODES_RETIRED",
      retiredResults.every((r) => r.ok),
      retiredResults.map((r) => `${r.channel.replace("pi-desktop/", "")}=${r.code}`).join(", "),
    );

    // Open Settings dialog via sidebar button[data-nav="settings"]
    await waitForDom(renderer, () => Boolean(document.querySelector('button[data-nav="settings"]')), null, "settings nav button");
    await renderer.click('button[data-nav="settings"]');
    await waitForDom(
      renderer,
      () => Boolean(document.querySelector('[data-surface="settings-dialog"] .settings-nav-item')),
      null,
      "settings dialog nav items",
    );

    const navLabels = await renderer.run(() =>
      [...document.querySelectorAll('[data-surface="settings-dialog"] .settings-nav-item .settings-nav-label')].map(
        (el) => (el.textContent ?? "").trim(),
      ),
    );
    const hasModesNav = navLabels.some((label) => /^modes$/i.test(label) || label === "模式");

    // Navigate to Behavior destination and inspect Default Mode segmented control options.
    const clickedBehavior = await renderer.run(() => {
      const items = [...document.querySelectorAll('[data-surface="settings-dialog"] .settings-nav-item')];
      const match = items.find((btn) =>
        /behavior/i.test(btn.querySelector(".settings-nav-label")?.textContent?.trim() ?? ""),
      );
      if (!match) return false;
      match.click();
      return true;
    });
    if (!clickedBehavior) throw new Error(`Could not locate Behavior tab in Settings nav: ${navLabels.join(", ")}`);

    const defaultModeControl = await waitForDom(
      renderer,
      () => {
        const groups = [...document.querySelectorAll('[data-surface="settings-dialog"] .settings-segment[role="group"]')];
        for (const group of groups) {
          const buttons = [...group.querySelectorAll("button.settings-segment-item")];
          const labels = buttons.map((b) => (b.textContent ?? "").trim());
          if (labels.some((l) => /agent/i.test(l)) || labels.some((l) => /ptc/i.test(l))) {
            const activeLabels = buttons
              .filter((b) => b.classList.contains("active") || b.getAttribute("aria-pressed") === "true")
              .map((b) => (b.textContent ?? "").trim());
            return { labels, activeLabels };
          }
        }
        return null;
      },
      null,
      "Behavior default mode segmented control",
      10_000,
    );

    // Close settings back to chat via button[data-nav="close-settings"].
    await renderer.click('button[data-nav="close-settings"]');
    await waitForDom(
      renderer,
      () => !document.querySelector('[data-surface="settings-dialog"]'),
      null,
      "settings dialog closed",
      10_000,
    );

    const modeLabelsLower = defaultModeControl.labels.map((l) => l.toLowerCase());
    check(
      "2d. Settings dialog omits Modes navigation item and Behavior default mode offers ONLY Agent & PTC",
      !hasModesNav &&
        defaultModeControl.labels.length === 2 &&
        modeLabelsLower.includes("agent") &&
        modeLabelsLower.includes("ptc") &&
        !modeLabelsLower.some((l) => l.includes("plan") || l.includes("goal")) &&
        defaultModeControl.activeLabels.some((l) => /agent/i.test(l)),
      `navCount=${navLabels.length}, hasModesNav=${hasModesNav}, modeOptions=${JSON.stringify(defaultModeControl)}`,
    );

    // =========================================================================
    // Scenario 3 — Pure In-Memory New Task Draft Multi-Entry Switching
    //              (2 Projects + Temporary + 0 DB Rows)
    // =========================================================================
    const countLiveSessions = () =>
      Number(sqliteJson(dbPath, "SELECT COUNT(*) AS c FROM sessions WHERE deleted_at IS NULL;")[0]?.c ?? 0);
    const listLiveSessionIds = () =>
      new Set(sqliteJson(dbPath, "SELECT id FROM sessions WHERE deleted_at IS NULL;").map((r) => r.id));

    // Ensure both Alpha and Beta project groups are visible in Sidebar DOM.
    await waitForDom(
      renderer,
      ({ a, b }) => {
        const norm = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
        const keys = [...document.querySelectorAll("section[data-sidebar-project-group]")].map((el) =>
          norm(el.getAttribute("data-sidebar-project-group")),
        );
        return keys.includes(a) && keys.includes(b);
      },
      { a: normalizePath(alpha), b: normalizePath(beta) },
      "both Alpha and Beta project groups in sidebar",
      15_000,
    );

    const sessionCountBefore = countLiveSessions();
    const sessionIdsBefore = listLiveSessionIds();
    const draftMarker = "SHARED-DRAFT-TEXT-99";

    // Entry 1: Click Project Alpha `+`, enter SHARED-DRAFT-TEXT-99
    await clickProjectAddButton(renderer, alpha);
    await insertDraftComposerText(renderer, draftMarker);
    const stepTrace = [];
    const recordStep = async (label) => {
      const txt = await readComposerText(renderer);
      const count = countLiveSessions();
      const ok = Boolean(txt && txt.includes(draftMarker) && count === sessionCountBefore);
      stepTrace.push({ label, ok, count, hasText: Boolean(txt?.includes(draftMarker)) });
      return ok;
    };
    const s3AlphaAdd = await recordStep("alpha-plus");

    // Entry 2: Click Project Beta `+`
    await clickProjectAddButton(renderer, beta);
    const s3BetaAdd = await recordStep("beta-plus");

    // Entry 3: Click Temporary (`button[data-action="new-standalone-session"]`)
    await renderer.run(() => {
      const btn = document.querySelector('button[data-action="new-standalone-session"]');
      if (!btn) throw new Error("Missing new-standalone-session button");
      btn.click();
    });
    await waitForDom(
      renderer,
      () => !document.querySelector('section[data-sidebar-project-group][data-current-workspace="true"]'),
      null,
      "temporary workspace active (no project highlighted)",
      10_000,
    );
    await sleep(250);
    const s3Temp = await recordStep("temporary");

    // Entry 4: Click Project Alpha project group header (Draft scope sync!)
    await clickProjectHeader(renderer, alpha);
    const s3AlphaHeader = await recordStep("alpha-header");

    // Entry 5: Click top unified New Task (`button[data-nav="new-task"]`)
    await renderer.click('button[data-nav="new-task"]');
    await sleep(300);
    const s3TopNewTask = await recordStep("top-new-task");

    check(
      "3a. Draft text SHARED-DRAFT-TEXT-99 survives all multi-entry switches (Alpha +, Beta +, Temporary, Alpha header, New Task) with 0 DB rows",
      s3AlphaAdd && s3BetaAdd && s3Temp && s3AlphaHeader && s3TopNewTask,
      stepTrace.map((s) => `${s.label}(text=${s.hasText},rows=${s.count})`).join(" -> "),
    );

    // Visit existing `legacy-plan-1` in sidebar (assert no ghost empty row created), then return to Project Beta `+`.
    await clickSidebarSessionRow(renderer, "legacy-plan-1", alpha);
    const countOnLegacyVisit = countLiveSessions();
    await clickProjectAddButton(renderer, beta);
    const textAfterReturn = await readComposerText(renderer);
    const countAfterReturn = countLiveSessions();
    check(
      "3b. Visiting legacy-plan-1 created 0 ghost rows and returning to Project Beta + restored SHARED-DRAFT-TEXT-99",
      countOnLegacyVisit === sessionCountBefore &&
        countAfterReturn === sessionCountBefore &&
        Boolean(textAfterReturn?.includes(draftMarker)),
      `before=${sessionCountBefore}, onLegacy=${countOnLegacyVisit}, afterReturn=${countAfterReturn}, restoredText=${JSON.stringify(textAfterReturn?.trim())}`,
    );

    // Submit the composer draft and verify atomic creation of exactly 1 session scoped to workspaceBeta.
    await waitForDom(
      renderer,
      () => {
        const btn = document.querySelector(".send-btn");
        return Boolean(btn && !btn.disabled);
      },
      null,
      "composer send button enabled",
      10_000,
    );
    await renderer.click(".send-btn");

    const deadlineDraftSubmit = Date.now() + 20_000;
    let draftCreatedSessionId = null;
    while (Date.now() < deadlineDraftSubmit) {
      const currentIds = listLiveSessionIds();
      for (const id of currentIds) {
        if (!sessionIdsBefore.has(id)) {
          draftCreatedSessionId = id;
          break;
        }
      }
      if (draftCreatedSessionId) break;
      await sleep(150);
    }
    if (draftCreatedSessionId) {
      await waitForAgentIdle(renderer, draftCreatedSessionId, 45_000);
    }
    const countAfterSubmit = countLiveSessions();
    const draftCreatedSession = draftCreatedSessionId
      ? await getSession(renderer, draftCreatedSessionId, 10)
      : null;
    const submitDiag = draftCreatedSessionId
      ? ""
      : `, ipcSessions=${(await ipcInvoke(renderer, "pi-desktop/session/list", { limit: 20 }))?.data?.sessions?.length ?? "?"}, composerText=${JSON.stringify((await readComposerText(renderer))?.trim())}`;

    check(
      "3c. Submitting Draft atomically created exactly 1 session scoped to workspaceBeta",
      countAfterSubmit === sessionCountBefore + 1 &&
        Boolean(draftCreatedSessionId) &&
        normalizePath(draftCreatedSession?.projectPath) === normalizePath(beta),
      `countBefore=${sessionCountBefore}, countAfter=${countAfterSubmit}, id=${draftCreatedSessionId}, projectPath=${draftCreatedSession?.projectPath}${submitDiag}`,
    );

    // =========================================================================
    // Scenario 4 — Idle Agent <-> PTC Switching + Tool Surface Rebuild +
    //              Running-Turn AGENT_BUSY + Expert baseModes Rejection
    // =========================================================================
    const plainCreateRes = await ipcInvoke(renderer, "pi-desktop/session/create", {
      title: "Lifecycle Mode Switch Plain Session",
      mode: "agent",
      projectPath: alpha,
      ...(defaultProviderId ? { providerId: defaultProviderId } : {}),
      ...(defaultModelId ? { modelId: defaultModelId } : {}),
    });
    const plainSessionId = plainCreateRes?.data?.session?.id;
    if (!plainCreateRes?.ok || !plainSessionId) {
      throw new Error(`Failed creating plain session: ${JSON.stringify(plainCreateRes)}`);
    }

    // 4a. Agent turn -> directTools must NOT include "codemode"
    const prompt1Res = await ipcInvoke(renderer, "pi-desktop/agent/prompt", {
      sessionId: plainSessionId,
      content: "SCENARIO:MODE_CHECK_1",
    });
    if (!prompt1Res?.ok) throw new Error(`MODE_CHECK_1 failed: ${JSON.stringify(prompt1Res)}`);
    await waitForAgentIdle(renderer, plainSessionId);
    const reqMode1 = [...stub.requests].reverse().find((r) => r.prompt.includes("SCENARIO:MODE_CHECK_1"));
    check(
      "4a. Plain Agent session sends without codemode in directTools",
      Boolean(reqMode1) && !reqMode1.directTools.includes("codemode"),
      `toolsCount=${reqMode1?.directTools?.length ?? 0}, hasCodemode=${Boolean(reqMode1?.directTools?.includes("codemode"))}`,
    );

    // 4b. Idle configure Agent -> PTC -> directTools MUST contain "codemode"
    const toPtcRes = await ipcInvoke(renderer, "pi-desktop/session/configure", plainSessionId, { mode: "ptc" });
    const prompt2Res = await ipcInvoke(renderer, "pi-desktop/agent/prompt", {
      sessionId: plainSessionId,
      content: "SCENARIO:MODE_CHECK_2",
    });
    if (!prompt2Res?.ok) throw new Error(`MODE_CHECK_2 failed: ${JSON.stringify(prompt2Res)}`);
    await waitForAgentIdle(renderer, plainSessionId);
    const reqMode2 = [...stub.requests].reverse().find((r) => r.prompt.includes("SCENARIO:MODE_CHECK_2"));
    check(
      "4b. Idle Agent -> PTC switch succeeds and exposes codemode in directTools",
      toPtcRes?.ok === true &&
        toPtcRes?.data?.session?.mode === "ptc" &&
        Boolean(reqMode2) &&
        reqMode2.directTools.includes("codemode"),
      `configuredMode=${toPtcRes?.data?.session?.mode}, hasCodemode=${Boolean(reqMode2?.directTools?.includes("codemode"))}`,
    );

    // 4c. Idle configure PTC -> Agent -> directTools must omit "codemode" again
    const toAgentRes = await ipcInvoke(renderer, "pi-desktop/session/configure", plainSessionId, { mode: "agent" });
    const prompt3Res = await ipcInvoke(renderer, "pi-desktop/agent/prompt", {
      sessionId: plainSessionId,
      content: "SCENARIO:MODE_CHECK_3",
    });
    if (!prompt3Res?.ok) throw new Error(`MODE_CHECK_3 failed: ${JSON.stringify(prompt3Res)}`);
    await waitForAgentIdle(renderer, plainSessionId);
    const reqMode3 = [...stub.requests].reverse().find((r) => r.prompt.includes("SCENARIO:MODE_CHECK_3"));
    check(
      "4c. Idle PTC -> Agent switch succeeds and removes codemode from directTools",
      toAgentRes?.ok === true &&
        toAgentRes?.data?.session?.mode === "agent" &&
        Boolean(reqMode3) &&
        !reqMode3.directTools.includes("codemode"),
      `configuredMode=${toAgentRes?.data?.session?.mode}, hasCodemode=${Boolean(reqMode3?.directTools?.includes("codemode"))}`,
    );

    // 4d. Running-turn Agent -> PTC switch rejected with AGENT_BUSY
    const slowPromptRes = await ipcInvoke(renderer, "pi-desktop/agent/prompt", {
      sessionId: plainSessionId,
      content: "SCENARIO:SLOW_TURN",
    });
    if (!slowPromptRes?.ok) throw new Error(`SLOW_TURN prompt failed: ${JSON.stringify(slowPromptRes)}`);
    await waitForAgentRunning(renderer, plainSessionId, 15_000);
    const busySwitchRes = await ipcInvoke(renderer, "pi-desktop/session/configure", plainSessionId, { mode: "ptc" });
    await waitForAgentIdle(renderer, plainSessionId, 45_000);
    check(
      "4d. Switching Agent -> PTC while a turn is running fails with AGENT_BUSY",
      busySwitchRes?.ok === false && busySwitchRes?.error?.code === "AGENT_BUSY",
      JSON.stringify(busySwitchRes),
    );

    // 4e. Agent-only Expert (`rust-reviewer@1.0.0`) rejects switch to PTC with EXPERT_BASE_MODE_NOT_ALLOWED
    const agentOnlyExpertRes = await ipcInvoke(renderer, "pi-desktop/session/create", {
      title: "Agent-Only Rust Reviewer v1.0.0",
      mode: "agent",
      projectPath: alpha,
      ...(defaultProviderId ? { providerId: defaultProviderId } : {}),
      ...(defaultModelId ? { modelId: defaultModelId } : {}),
      expert: {
        pluginId: "example.rust-auditor",
        expertId: "rust-reviewer",
        boundVersion: "2.0.0",
      },
    });
    const agentOnlyExpertId = agentOnlyExpertRes?.data?.session?.id;
    // New sessions bind the latest version; simulate an Expert session pinned
    // to the historical Agent-only 1.0.0 before exercising the mode guard.
    if (agentOnlyExpertId) {
      sqliteExec(dbPath, `PRAGMA busy_timeout = 5000; UPDATE sessions SET expert_bound_version = '1.0.0' WHERE id = '${agentOnlyExpertId}';`);
    }
    const dbBoundAfterExec = agentOnlyExpertId
      ? sqliteJson(dbPath, `SELECT id, expert_bound_version FROM sessions WHERE id = '${agentOnlyExpertId}';`)[0]
      : null;
    const rejectPtcRes = agentOnlyExpertId
      ? await ipcInvoke(renderer, "pi-desktop/session/configure", agentOnlyExpertId, { mode: "ptc" })
      : null;
    check(
      "4e. Agent-only Expert (rust-reviewer@1.0.0) rejects session/configure to PTC with EXPERT_BASE_MODE_NOT_ALLOWED",
      agentOnlyExpertRes?.ok === true &&
        rejectPtcRes?.ok === false &&
        rejectPtcRes?.error?.code === "EXPERT_BASE_MODE_NOT_ALLOWED",
      `createOk=${agentOnlyExpertRes?.ok}, dbRow=${JSON.stringify(dbBoundAfterExec)}, configureRes=${JSON.stringify(rejectPtcRes)}`,
    );

    // =========================================================================
    // Scenario 5 — Scheduled Task `reusable_session` Skips Expert Sessions
    // =========================================================================
    const sExpertCreateRes = await ipcInvoke(renderer, "pi-desktop/session/create", {
      title: "Rust Reviewer v2.0.0 Alpha Expert",
      mode: "agent",
      projectPath: alpha,
      ...(defaultProviderId ? { providerId: defaultProviderId } : {}),
      ...(defaultModelId ? { modelId: defaultModelId } : {}),
      expert: {
        pluginId: "example.rust-auditor",
        expertId: "rust-reviewer",
        boundVersion: "2.0.0",
      },
    });
    const sExpert = sExpertCreateRes?.data?.session?.id;
    if (!sExpertCreateRes?.ok || !sExpert) {
      throw new Error(`Failed creating sExpert session: ${JSON.stringify(sExpertCreateRes)}`);
    }

    const schedCreateRes = await ipcInvoke(renderer, "pi-desktop/scheduled/create", {
      title: "Reusable Skip Expert Check",
      prompt: "Scheduled health check prompt",
      cadence: "manual",
      mode: "agent",
      sessionMode: "reuse",
      workspacePath: alpha,
    });
    const schedTaskId = schedCreateRes?.data?.task?.id;
    if (!schedCreateRes?.ok || !schedTaskId) {
      throw new Error(`Failed creating scheduled task: ${JSON.stringify(schedCreateRes)}`);
    }

    // Link the task's newest completed run in `task_runs` to the Expert session `sExpert`.
    const nowMs = Date.now();
    sqliteExec(
      dbPath,
      `PRAGMA busy_timeout = 5000;
       INSERT INTO task_runs (id, task_id, session_id, status, error_code, started_at, ended_at)
       VALUES ('run-prior-expert-1', ${sqlEscape(schedTaskId)}, ${sqlEscape(sExpert)}, 'completed', NULL, ${nowMs - 5000}, ${nowMs - 4000});`,
    );

    const schedRun1Res = await ipcInvoke(renderer, "pi-desktop/scheduled/run", schedTaskId);
    const schedSession1Id = schedRun1Res?.data?.sessionId;
    const schedSession1 = schedSession1Id ? await getSession(renderer, schedSession1Id, 5) : null;
    check(
      "5a. Scheduled reusable_session skips prior Expert session (sExpert) and creates a clean non-Expert session",
      schedRun1Res?.ok === true &&
        typeof schedSession1Id === "string" &&
        schedSession1Id.length > 0 &&
        schedSession1Id !== sExpert &&
        schedSession1?.expert == null,
      `sExpert=${sExpert}, returned=${schedSession1Id}, expert=${JSON.stringify(schedSession1?.expert ?? null)}`,
    );

    // Positive control: once that plain session's run completes, the next run DOES reuse it.
    if (schedRun1Res?.data?.runId) {
      sqliteExec(
        dbPath,
        `PRAGMA busy_timeout = 5000;
         UPDATE task_runs SET status = 'completed', ended_at = ${Date.now()} WHERE id = ${sqlEscape(schedRun1Res.data.runId)};`,
      );
    }
    const schedRun2Res = await ipcInvoke(renderer, "pi-desktop/scheduled/run", schedTaskId);
    const schedSession2Id = schedRun2Res?.data?.sessionId;
    if (schedRun2Res?.data?.runId) {
      sqliteExec(
        dbPath,
        `PRAGMA busy_timeout = 5000;
         UPDATE task_runs SET status = 'completed', ended_at = ${Date.now()} WHERE id = ${sqlEscape(schedRun2Res.data.runId)};`,
      );
    }
    check(
      "5b. Scheduled reusable_session positive control reuses non-Expert session on subsequent run",
      schedRun2Res?.ok === true && schedSession2Id === schedSession1Id,
      `first=${schedSession1Id}, second=${schedSession2Id}, run2Res=${JSON.stringify(schedRun2Res)}`,
    );

    // =========================================================================
    // Scenario 6 — Remote Workspace `EXPERT_UNSUPPORTED_SURFACE` on BOTH
    //              `session/create` AND `session/moveProject`
    // =========================================================================
    const remotePath = "remote-project:host1:/srv/app";
    const remoteCreateRes = await ipcInvoke(renderer, "pi-desktop/session/create", {
      title: "Remote Expert Should Be Rejected",
      mode: "agent",
      projectPath: remotePath,
      ...(defaultProviderId ? { providerId: defaultProviderId } : {}),
      ...(defaultModelId ? { modelId: defaultModelId } : {}),
      expert: {
        pluginId: "example.rust-auditor",
        expertId: "rust-reviewer",
        boundVersion: "2.0.0",
      },
    });
    check(
      "6a. session/create rejects Expert binding on remote workspace with EXPERT_UNSUPPORTED_SURFACE",
      remoteCreateRes?.ok === false && remoteCreateRes?.error?.code === "EXPERT_UNSUPPORTED_SURFACE",
      JSON.stringify(remoteCreateRes),
    );

    const remoteMoveRes = await ipcInvoke(renderer, "pi-desktop/session/moveProject", {
      sessionId: sExpert,
      projectPath: remotePath,
    });
    const sExpertAfterMove = await getSession(renderer, sExpert, 1);
    check(
      "6b. session/moveProject rejects moving Expert session onto remote workspace with EXPERT_UNSUPPORTED_SURFACE",
      remoteMoveRes?.ok === false &&
        remoteMoveRes?.error?.code === "EXPERT_UNSUPPORTED_SURFACE" &&
        normalizePath(sExpertAfterMove?.projectPath) === normalizePath(alpha),
      `moveRes=${JSON.stringify(remoteMoveRes)}, projectPath=${sExpertAfterMove?.projectPath}`,
    );

    // =========================================================================
    // Scenario 7 — LAN WebUI Real HTTP Server `readOnly: true, readOnlyReason: "expert"`
    //              + HTTP `409 READ_ONLY`
    // =========================================================================
    const lanPort = await freePort();
    const lanStartRes = await ipcInvoke(renderer, "pi-desktop/lan-webui/admin", {
      kind: "start",
      address: "127.0.0.1",
      port: lanPort,
    });
    lanStarted = Boolean(lanStartRes?.ok && lanStartRes?.data?.running);
    const lanOrigin = lanStartRes?.data?.origin ?? `http://127.0.0.1:${lanPort}`;

    const lanCodeRes = await ipcInvoke(renderer, "pi-desktop/lan-webui/admin", { kind: "issueCode" });
    const pairingCode = lanCodeRes?.data?.code?.value;

    const pairResp = await fetch(`${lanOrigin}/pair`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: lanOrigin,
      },
      body: JSON.stringify({ code: pairingCode, label: "e2e" }),
    });
    const pairBody = await pairResp.json().catch(() => null);
    const rawSetCookie = pairResp.headers.get("set-cookie") ?? "";
    const cookieMatch = rawSetCookie.match(/pi_lan=([^;]+)/);
    const lanCookie = cookieMatch ? `pi_lan=${cookieMatch[1]}` : "";
    check(
      "7a. LAN WebUI started on loopback and paired device via POST /pair with pi_lan cookie",
      lanStarted && pairResp.status === 200 && pairBody?.state === "paired" && Boolean(lanCookie),
      `origin=${lanOrigin}, status=${pairResp.status}, body=${JSON.stringify(pairBody)}, hasCookie=${Boolean(lanCookie)}`,
    );

    // Fetch /v1/sessions (paginating if needed) and /v1/sessions/:sExpert
    const allLanSessions = [];
    let cursor = null;
    for (let page = 0; page < 10; page += 1) {
      const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const listResp = await fetch(`${lanOrigin}/v1/sessions${qs}`, {
        headers: { Cookie: lanCookie },
      });
      const listBody = await listResp.json().catch(() => null);
      if (Array.isArray(listBody?.items)) allLanSessions.push(...listBody.items);
      cursor = listBody?.nextCursor ?? null;
      if (!cursor) break;
    }
    const lanExpertEntry = allLanSessions.find((s) => s.id === sExpert);
    const lanPlainEntry = allLanSessions.find((s) => s.id === plainSessionId);

    const detailResp = await fetch(`${lanOrigin}/v1/sessions/${encodeURIComponent(sExpert)}`, {
      headers: { Cookie: lanCookie },
    });
    const detailBody = await detailResp.json().catch(() => null);

    check(
      '7b. LAN WebUI GET /v1/sessions & /v1/sessions/:id mark Expert readOnly=true (readOnlyReason="expert") and plain session readOnly=false',
      lanExpertEntry?.readOnly === true &&
        lanExpertEntry?.readOnlyReason === "expert" &&
        lanPlainEntry?.readOnly === false &&
        detailResp.status === 200 &&
        detailBody?.session?.readOnly === true &&
        detailBody?.session?.readOnlyReason === "expert" &&
        detailBody?.canSelectModel === false,
      `listExpert=${JSON.stringify(lanExpertEntry && { readOnly: lanExpertEntry.readOnly, readOnlyReason: lanExpertEntry.readOnlyReason })}, listPlain=${JSON.stringify(lanPlainEntry && { readOnly: lanPlainEntry.readOnly, readOnlyReason: lanPlainEntry.readOnlyReason })}, detailStatus=${detailResp.status}, canSelectModel=${detailBody?.canSelectModel}`,
    );

    const meResp = await fetch(`${lanOrigin}/v1/me`, {
      headers: { Cookie: lanCookie },
    });
    const meBody = await meResp.json().catch(() => null);
    const csrfToken = meBody?.csrf ?? "";

    const turnResp = await fetch(`${lanOrigin}/v1/sessions/${encodeURIComponent(sExpert)}/turns`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: lanCookie,
        "X-CSRF-Token": csrfToken,
        Origin: lanOrigin,
      },
      body: JSON.stringify({ text: "Attempt turn against read-only Expert session via LAN WebUI" }),
    });
    const turnBody = await turnResp.json().catch(() => null);
    check(
      "7c. LAN WebUI POST /v1/sessions/:sExpert/turns rejects Expert session with HTTP 409 READ_ONLY",
      meResp.status === 200 && Boolean(csrfToken) && turnResp.status === 409 && turnBody?.code === "READ_ONLY",
      `meStatus=${meResp.status}, turnStatus=${turnResp.status}, turnBody=${JSON.stringify(turnBody)}`,
    );

    const lanStopRes = await ipcInvoke(renderer, "pi-desktop/lan-webui/admin", { kind: "stop" });
    lanStarted = Boolean(lanStopRes?.data?.running);
    check(
      "7d. LAN WebUI stopped cleanly via lan-webui/admin stop",
      lanStopRes?.ok === true && lanStopRes?.data?.running === false,
      JSON.stringify({ ok: lanStopRes?.ok, running: lanStopRes?.data?.running }),
    );

    // =========================================================================
    // Scenario 8 — Bonus Idempotency Check: Start Epoch 2 Goal on legacy-ptc-pure-1,
    //              Restart Real Electron Against Same dataDir, Verify Goal Retained (paused)
    // =========================================================================
    const startGoalRes = await ipcInvoke(renderer, "pi-desktop/task/startGoal", {
      sessionId: "legacy-ptc-pure-1",
      objective: "Verify Epoch 2 migration idempotency across real Electron restart",
      acceptance: "Goal task remains paused after restart and is never wiped by re-migration",
    });
    const goalBeforeRestart = sqliteJson(
      dbPath,
      "SELECT session_id, status FROM session_goal_state WHERE session_id = 'legacy-ptc-pure-1';",
    )[0];
    check(
      "8a. Started Epoch 2 Goal on legacy-ptc-pure-1 via task/startGoal",
      startGoalRes?.ok === true && startGoalRes?.data?.task?.kind === "goal",
      `task=${JSON.stringify(startGoalRes?.data?.task ?? startGoalRes)}, dbGoalBeforeRestart=${JSON.stringify(goalBeforeRestart)}`,
    );

    await safeShutdownDesktop(desktop);
    desktop = null;

    // Reboot real Electron against the exact same dataDir.
    desktop = await harness.bootDesktop();
    renderer = desktop.renderer;

    const ptcSessionAfterRestart = await waitForDom(
      renderer,
      async () => {
        const res = await window.piDesktop.invoke("pi-desktop/session/get", {
          id: "legacy-ptc-pure-1",
          messageLimit: 10,
        });
        return res?.ok ? (res.data?.session ?? null) : null;
      },
      null,
      "legacy-ptc-pure-1 loaded after restart",
      20_000,
    );

    const versionAfterRestart = sqliteExec(dbPath, "PRAGMA user_version;");
    const bakVersionAfterRestart = sqliteExec(bakPath, "PRAGMA user_version;");
    const ptcDbAfterRestart = sqliteJson(
      dbPath,
      "SELECT id, mode, base_mode, epoch, task_kind, task_phase FROM sessions WHERE id = 'legacy-ptc-pure-1';",
    )[0];
    const ptcGoalAfterRestart = sqliteJson(
      dbPath,
      "SELECT session_id, status, objective FROM session_goal_state WHERE session_id = 'legacy-ptc-pure-1';",
    )[0];

    check(
      "8b. Real Electron restart is idempotent: legacy-ptc-pure-1 retains task.kind=goal (paused), base_mode=ptc, and v40 backup stays intact",
      versionAfterRestart === SCHEMA_VERSION &&
        bakVersionAfterRestart === "40" &&
        ptcDbAfterRestart?.mode === "ptc" &&
        ptcDbAfterRestart?.base_mode === "ptc" &&
        Number(ptcDbAfterRestart?.epoch) === 2 &&
        ptcDbAfterRestart?.task_kind === "goal" &&
        ptcDbAfterRestart?.task_phase === "paused" &&
        ptcGoalAfterRestart?.status === "paused" &&
        ptcSessionAfterRestart?.task?.kind === "goal" &&
        ptcSessionAfterRestart?.task?.phase === "paused",
      `version=${versionAfterRestart}, backup=${bakVersionAfterRestart}, db=${JSON.stringify(ptcDbAfterRestart)}, goal=${JSON.stringify(ptcGoalAfterRestart)}, ipcTask=${JSON.stringify(ptcSessionAfterRestart?.task)}`,
    );
  } finally {
    if (lanStarted && desktop?.renderer) {
      await ipcInvoke(desktop.renderer, "pi-desktop/lan-webui/admin", { kind: "stop" }).catch(() => {});
    }
    await safeShutdownDesktop(desktop);
    if (stub) await stub.close().catch(() => {});
    harness.cleanup();
  }

  const report = summary("Session Experts Lifecycle Gates E2E");
  if (report.failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("FATAL:", error);
  process.exit(1);
});
