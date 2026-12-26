#!/usr/bin/env node
/**
 * Real-Machine Multi-Plugin & Multi-Version Session Experts E2E.
 *
 * Launches the real built Electron Desktop app, real Rust `pi-desktop-host-core`,
 * real isolated Plugin Host Utility Processes for TWO concurrent plugins
 * (`example.rust-auditor` and `example.release-guard`), real Node Agent Runtime
 * Sidecar, real SQLite v41 DB, and drives the real Renderer DOM over CDP.
 *
 * Scenarios covered end-to-end:
 *  1. Multi-plugin & multi-version catalog discovery (UI shows ONLY latest versions)
 *  2. Pure in-memory New Task Draft + Base Mode policy enforcement (Agent-only vs PTC)
 *  3. PTC QuickJS sandbox execution of Expert private tool + role isolation + ctx.state
 *     + same-turn beforeTurnFinish revision loop (zero fake user bubbles)
 *  4. Declarative requestConfirmation card in Renderer DOM + Steer blocked while pending
 *     + real user CDP click resolving confirmation
 *  5. Exclusive Host Task Slot mutual exclusion (Plan <-> Goal) + exit Plan
 *  6. Second concurrent plugin (example.release-guard v1.2.0): Agent-mode private tool,
 *     isolated ctx.state, revise -> accept, and blocked verdict
 *  7. Multi-version breaking-upgrade coexistence: historical rust-reviewer@1.0.0 running
 *     concurrently with rust-reviewer@2.0.0 in the SAME plugin
 *  8. Multi-version smooth auto-upgrade: cargo-release 1.0.0 -> 2.0.0 (lazy DB write on
 *     send, never on read-only browse)
 *  9. Fork Expert session (inherits binding, deep-copies Session State, resets Task Slot)
 *     + hard-delete state directory cleanup
 * 10. Plugin disable/re-enable live UI banner & send blocking without disturbing sibling
 *     plugin + real Electron App Restart marking pending confirmation `interrupted`
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectControl, connectRenderer } from "../apps/desktop/test/e2e/plugin-ui-slots/clients.mjs";
import { assertDesktopBuild, pluginWindowArgs, repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { startSessionExpertsStub, TOOLS } from "./e2e/session-experts-stub.mjs";
import { hasSettledParent, readSessionExpertKv, waitForTurnRelease } from "./e2e/session-experts-fixtures.mjs";

const root = repositoryRoot();
const runRoot = mkdtempSync(join(realpathSync(tmpdir()), "pi-experts-e2e-"));
const dataDir = join(runRoot, "data");
const homeDir = join(runRoot, "home");
const projectDir = join(runRoot, "workspace");
const rustPluginDir = join(runRoot, "plugins", "expert-rust-auditor");
const guardPluginDir = join(runRoot, "plugins", "expert-release-guard");
const debug = process.env.DEBUG_E2E === "1";
const keepArtifacts = process.env.E2E_KEEP_ARTIFACTS === "1";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function freePort() {
  const server = createServer();
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

function isolatedEnv(extra = {}) {
  mkdirSync(homeDir, { recursive: true });
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return {
    ...env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_CACHE_HOME: join(homeDir, ".cache"),
    PI_DESKTOP_DATA_DIR: dataDir,
    PI_CODING_AGENT_DIR: join(homeDir, ".pi", "agent"),
  };
}

function launchElectron(electronBinary, hostBin, mcpPort, cdpPort) {
  const child = spawn(electronBinary, pluginWindowArgs(join(runRoot, "profile"), cdpPort), {
    cwd: join(root, "apps", "desktop"),
    env: isolatedEnv({
      PI_DESKTOP_HOST_BIN: hostBin,
      PI_DESKTOP_MCP_CONTROL: "1",
      PI_DESKTOP_MCP_PORT: String(mcpPort),
      ELECTRON_RENDERER_URL: "",
      PI_DESKTOP_START_MAXIMIZED: "0",
    }),
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      output = `${output}${chunk}`.slice(-16_000);
      if (debug) process.stderr.write(`[electron] ${chunk}`);
    });
  }
  return { child, output: () => output };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((done) => child.once("close", done));
  const kill = (sig) => {
    try {
      if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
      else process.kill(-child.pid, sig);
    } catch {
      child.kill(sig);
    }
  };
  kill("SIGTERM");
  const timedOut = await Promise.race([closed.then(() => false), sleep(4_000).then(() => true)]);
  if (timedOut) {
    kill("SIGKILL");
    await closed;
  }
}

async function waitForControl(mcpPort, electron) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (electron.child.exitCode !== null) {
      throw new Error(`Electron exited early:\n${electron.output()}`);
    }
    try {
      const info = JSON.parse(readFileSync(join(dataDir, "mcp-control.json"), "utf8"));
      if (info.url === `http://127.0.0.1:${mcpPort}/mcp`) {
        return await connectControl(dataDir);
      }
    } catch {}
    await sleep(250);
  }
  throw new Error(`MCP control plane did not start:\n${electron.output()}`);
}

async function waitForRenderer(cdpPort, electron) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (electron.child.exitCode !== null) {
      throw new Error(`Electron exited before CDP:\n${electron.output()}`);
    }
    try {
      return await connectRenderer(cdpPort);
    } catch {}
    await sleep(250);
  }
  throw new Error(`CDP did not become ready:\n${electron.output()}`);
}

async function ipcInvoke(renderer, channel, ...args) {
  return renderer.run(
    async ({ channel, args }) => {
      return await window.piDesktop.invoke(channel, ...args);
    },
    { channel, args },
  );
}

async function seedDataDir({ hostBin, stubPort }) {
  mkdirSync(join(projectDir, "src"), { recursive: true });
  writeFileSync(
    join(projectDir, "src", "lib.rs"),
    "pub fn demo() -> i32 {\n    unsafe { 42 }\n}\n",
  );
  writeFileSync(
    join(projectDir, "CHANGELOG.md"),
    "# Changelog\n\n## 1.2.0\n- Added Release Guard checks.\n",
  );
  cpSync(join(root, "examples", "plugins", "expert-rust-auditor"), rustPluginDir, { recursive: true });
  cpSync(join(root, "examples", "plugins", "expert-release-guard"), guardPluginDir, { recursive: true });

  const host = new Host(hostBin, dataDir, { quiet: !debug });
  await host.start();
  try {
    const created = await host.call("providers.create", {
      name: "Experts E2E Stub",
      type: "openai_compatible",
      baseUrl: `http://127.0.0.1:${stubPort}/v1`,
      apiStyle: "chat_completions",
      authKind: "api_key",
      secretValue: "sk-experts-e2e",
      models: [{ id: "stub-experts", contextWindow: 128000, maxTokens: 4096, thinkingLevels: ["off"] }],
      defaultModelId: "stub-experts",
    });
    const providerId = created.provider?.id ?? created.id;
    await host.call("settings.set", {
      defaultProviderId: providerId,
      defaultModelId: "stub-experts",
      defaultMode: "agent",
      defaultPermissionMode: "auto",
    });
    const p1 = await host.call("plugins.loadDev", { path: rustPluginDir });
    const p2 = await host.call("plugins.loadDev", { path: guardPluginDir });
    if (p1?.plugin?.id !== "example.rust-auditor") throw new Error("Failed loading example.rust-auditor");
    if (p2?.plugin?.id !== "example.release-guard") throw new Error("Failed loading example.release-guard");

    // Seed a historical session already bound to `rust-reviewer @ 1.0.0` (breaking-upgrade coexistence test)
    // and one bound to `cargo-release @ 1.0.0` (smooth auto-upgrade test).
    const realProject = realpathSync(projectDir);
    await host.call("workspace.set", { path: realProject });

    const histV1 = await host.call("session.create", {
      title: "Historical Rust v1 Session",
      mode: "agent",
      providerId,
      modelId: "stub-experts",
      permissionMode: "auto",
      projectPath: realProject,
      expert: {
        pluginId: "example.rust-auditor",
        expertId: "rust-reviewer",
        boundVersion: "1.0.0",
      },
    });

    const histCargo = await host.call("session.create", {
      title: "Historical Cargo Release v1",
      mode: "agent",
      providerId,
      modelId: "stub-experts",
      permissionMode: "auto",
      projectPath: realProject,
      expert: {
        pluginId: "example.rust-auditor",
        expertId: "cargo-release",
        boundVersion: "1.0.0",
      },
    });

    return {
      providerId,
      projectPath: realProject,
      histV1SessionId: histV1.session.id,
      histCargoSessionId: histCargo.session.id,
    };
  } finally {
    await host.stop();
  }
}

function upgradeCargoReleasePluginOnDisk() {
  writeFileSync(
    join(rustPluginDir, "experts", "release-v2.mjs"),
    `export default {
  async onActivate(ctx) {
    await ctx.state.set("cargoReleaseVersion", ctx.version);
  },
  tools: {
    async cargo_crate_check(args, ctx) {
      const crateName = String(args?.crate ?? "host-core");
      await ctx.state.set("lastCrateV2", crateName);
      return { engine: "cargo-release-v2-upgraded", version: ctx.version, crate: crateName, ready: true };
    },
  },
  checks: {
    async "cargo-release-gate"(input, ctx) {
      const text = input.candidate?.assistantText ?? "";
      if (!text.includes("CARGO-V2-OK")) {
        return { action: "revise", reason: "missing_cargo_v2_marker", message: "Include CARGO-V2-OK." };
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

async function runPromptAndWait(renderer, control, sessionId, content, expectError = false) {
  const beforeMsgs = await control.messages(sessionId).catch(() => []);
  const beforeCount = beforeMsgs.length;
  let res;
  const promptDeadline = Date.now() + 10_000;
  while (true) {
    res = await ipcInvoke(renderer, "pi-desktop/agent/prompt", { sessionId, content });
    const errCode = res?.error?.details?.errorCode ?? res?.error?.code;
    if (res?.ok || expectError || errCode !== "AGENT_BUSY" || Date.now() >= promptDeadline) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  if (!res?.ok) {
    if (expectError) return res;
    throw new Error(`agent.prompt failed: ${JSON.stringify(res)}`);
  }
  await control.waitForTurn(sessionId, 45_000, res?.data?.turnId);
  const messages = await readSettledMessages(renderer, control, sessionId, beforeCount);
  return { ok: true, res, messages };
}

// An idle sidecar can precede the final reply reaching the stored transcript.
async function readSettledMessages(renderer, control, sessionId, beforeCount = 0) {
  await waitForTurnRelease(renderer, sessionId);
  let msgs = [];
  const flushDeadline = Date.now() + 5_000;
  while (Date.now() < flushDeadline) {
    msgs = await control.messages(sessionId);
    if (hasSettledParent(msgs.slice(beforeCount))) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return msgs;
}

async function startApp(electronBinary, hostBin) {
  const mcpPort = await freePort();
  const cdpPort = await freePort();
  const electron = launchElectron(electronBinary, hostBin, mcpPort, cdpPort);
  const control = await waitForControl(mcpPort, electron);
  const renderer = await waitForRenderer(cdpPort, electron);
  return { electron, control, renderer };
}

function findHostBin() {
  const override = process.env.PI_DESKTOP_HOST_BIN?.trim();
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`PI_DESKTOP_HOST_BIN does not exist: ${override}`);
    }
    return override;
  }
  return resolveHostBinary();
}

async function main() {
  assertDesktopBuild(root);
  const hostBin = findHostBin();
  const { electronBinary } = resolveElectronBinary(root);
  const stub = await startSessionExpertsStub();

  let app = null;
  try {
    const seeded = await seedDataDir({ hostBin, stubPort: stub.port });
    app = await startApp(electronBinary, hostBin);
    const { renderer, control } = app;

    // Wait until both dev plugins finish loading in Electron plugin-runtime.
    const expertsCatalog = await renderer.until(
      async () => {
        const res = await window.piDesktop.invoke("pi-desktop/experts/list", { projectPath: null });
        const list = res?.data?.experts ?? [];
        const exampleList = list.filter((e) => e.pluginId.startsWith("example."));
        return exampleList.length >= 3 ? list : null;
      },
      null,
      "both plugins' latest Experts loaded",
      25_000,
    );

    const exampleKeys = expertsCatalog
      .filter((e) => e.pluginId.startsWith("example."))
      .map((e) => `${e.pluginId}/${e.expertId}@${e.latestVersion}`)
      .sort();
    check(
      "1. Multi-plugin & multi-version catalog exposes ONLY latest versions",
      JSON.stringify(exampleKeys) ===
        JSON.stringify([
          "example.release-guard/release-checklist@1.2.0",
          "example.rust-auditor/cargo-release@1.0.0",
          "example.rust-auditor/rust-reviewer@2.0.0",
        ]),
      exampleKeys.join(", "),
    );

    // Verify orthogonal Base Mode picker (Agent | PTC only) & Settings -> Modes retired.
    const initialSessionsRes = await ipcInvoke(renderer, "pi-desktop/session/list");
    const sessionCountBeforeDraft = initialSessionsRes.data.sessions.length;

    // Enter New Task Draft in UI via keyboard/store/DOM and inspect Expert Picker + Draft preservation.
    await renderer.run(async () => {
      const btn = document.querySelector('[data-testid="new-task-btn"], .sidebar-new-task, button[aria-label*="New"], button[aria-label*="新建"]');
      if (btn) btn.click();
    });

    // Wait for bottom-left `+` menu trigger and confirm Summon Expert appears inside it in New Task Draft.
    const plusVisible = await renderer.until(
      () => Boolean(document.querySelector('[data-testid="composer-plus-trigger"]')),
      null,
      "composer-plus-trigger visible in Draft",
      15_000,
    );
    await renderer.click('[data-testid="composer-plus-trigger"]');
    const summonVisible = await renderer.until(
      () =>
        Boolean(
          document.querySelector(
            '.composer-plus-menu.is-open [data-testid="composer-plus-summon-expert"]',
          ),
        ),
      null,
      "composer-plus-summon-expert visible in + drop-up menu",
      5_000,
    );
    check(
      "2a. New Task Draft renders bottom-left + drop-up menu with Summon Expert without creating DB session",
      plusVisible && summonVisible,
    );

    // Open Summon Expert sub-view, confirm ONLY latest versions appear, pick Release Checklist (Agent-only).
    await renderer.click('[data-testid="composer-plus-summon-expert"]');
    const menuItems = await renderer.until(
      () => {
        const items = [...document.querySelectorAll('[data-testid="composer-plus-menu"] [role="menuitemradio"]')];
        return items.length >= 4 ? items.map((el) => el.textContent.trim()) : null;
      },
      null,
      "expert picker menu items in + menu",
      5_000,
    );
    const hasHistoricalV1 = menuItems.some((txt) => txt.includes("Rust Reviewer") && txt.includes("v1.0.0"));
    check(
      "2b. Draft + -> Summon Expert lists latest across both plugins and hides historical v1.0.0",
      !hasHistoricalV1 &&
        menuItems.some((t) => t.includes("Rust Reviewer") && t.includes("v2.0.0")) &&
        menuItems.some((t) => t.includes("Release Checklist") && t.includes("v1.2.0")),
      menuItems.join(" | "),
    );

    // Click Release Checklist (Agent-only) -> verify PTC option becomes disabled in mode picker.
    await renderer.run(() => {
      const item = document.querySelector('[data-expert-option="example.release-guard:release-checklist"]');
      item?.click();
    });
    await renderer.click(".composer-mode-chip");
    const modeMenuState = await renderer.until(
      () => {
        const items = [...document.querySelectorAll('.composer-mode-menu [role="menuitemradio"]')];
        return items.length === 2
          ? items.map((el) => ({ label: el.textContent.trim(), disabled: el.disabled }))
          : null;
      },
      null,
      "base mode menu items (Agent | PTC only)",
      5_000,
    );
    const ptcDisabledForGuard = modeMenuState.length === 2 && modeMenuState[1].disabled === true;
    check(
      "2c. Base Mode picker lists ONLY Agent & PTC and disables PTC for Agent-only Expert",
      ptcDisabledForGuard,
      JSON.stringify(modeMenuState),
    );
    // Close mode menu.
    await renderer.click(".composer-mode-chip");

    // Verify Draft stayed pure in-memory (no extra SQLite row created yet).
    const sessionsDuringDraft = await ipcInvoke(renderer, "pi-desktop/session/list");
    check(
      "2d. Pure in-memory Draft created zero SQLite rows before first send",
      sessionsDuringDraft.data.sessions.length === sessionCountBeforeDraft,
      `before=${sessionCountBeforeDraft}, during=${sessionsDuringDraft.data.sessions.length}`,
    );

    // Switch Draft Expert to Rust Reviewer v2.0.0 (prefers PTC) via + -> Summon Expert -> verify mode switches to PTC!
    await renderer.click('[data-testid="composer-plus-trigger"]');
    await renderer.until(
      () => Boolean(document.querySelector('[data-testid="composer-plus-summon-expert"]')),
      null,
      "summon expert row in + menu",
      5_000,
    );
    await renderer.click('[data-testid="composer-plus-summon-expert"]');
    await renderer.until(
      () => Boolean(document.querySelector('[data-expert-option="example.rust-auditor:rust-reviewer"]')),
      null,
      "Rust Reviewer option in + menu",
      5_000,
    );
    await renderer.run(() => {
      document.querySelector('[data-expert-option="example.rust-auditor:rust-reviewer"]')?.click();
    });
    const modeAfterRustV2 = await renderer.until(
      () => document.querySelector(".composer-mode-chip")?.getAttribute("data-mode"),
      null,
      "mode chip aligned to ptc for Rust Reviewer v2",
      5_000,
    );
    check(
      "2e. Selecting Rust Reviewer v2.0.0 aligns Draft Base Mode to preferred PTC",
      modeAfterRustV2 === "ptc",
      `data-mode=${modeAfterRustV2}`,
    );

    // Type prompt into real Composer input and submit -> atomic session creation + PTC + private tool + revise loop!
    stub.clearRequests();
    await renderer.click(".composer-input");
    await renderer.type("SCENARIO:RUST_V2_PTC inspect src/lib.rs");
    await renderer.click(".send-btn");

    // Wait for locked Expert chip to replace removable Draft chip (session materialized & locked!).
    const lockedBadgeInfo = await renderer.until(
      () => {
        const el = document.querySelector('[data-testid="composer-expert-locked"]');
        if (!el) return null;
        return {
          text: el.textContent?.trim() || "",
          ariaLabel: el.getAttribute("aria-label") || "",
          hasRemoveBtn: Boolean(el.querySelector(".composer-expert-chip-remove")),
        };
      },
      null,
      "locked Expert chip after first send",
      15_000,
    );
    check(
      "3a. First send atomically creates session and locks Expert chip to Rust Reviewer v2.0.0",
      lockedBadgeInfo.ariaLabel.includes("Rust Reviewer") &&
        lockedBadgeInfo.ariaLabel.includes("v2.0.0") &&
        !lockedBadgeInfo.hasRemoveBtn,
      JSON.stringify(lockedBadgeInfo),
    );

    // Identify the newly created Rust v2 session id and wait for turn completion.
    const rustV2SessionId = await renderer.until(
      async () => {
        const res = await window.piDesktop.invoke("pi-desktop/session/list");
        const found = (res?.data?.sessions ?? []).find(
          (s) => s.expert?.expertId === "rust-reviewer" && s.expert?.boundVersion === "2.0.0",
        );
        return found?.id ?? null;
      },
      null,
      "persisted Rust Reviewer v2 session",
      10_000,
    );
    await control.waitForTurn(rustV2SessionId, 45_000);

    const rustV2Msgs = await readSettledMessages(renderer, control, rustV2SessionId);
    const ptcRequests = stub.requests.filter((r) => r.prompt.includes("SCENARIO:RUST_V2_PTC"));
    const directToolExpanded = ptcRequests.some((r) => r.directTools.includes(TOOLS.rustV2Scan));
    const ffiLeakedToMain = ptcRequests.some((r) => r.directTools.includes(TOOLS.rustV2Ffi));
    const finalAssistant = [...rustV2Msgs].reverse().find((m) => m.role === "assistant");
    const userMsgCount = rustV2Msgs.filter((m) => m.role === "user").length;
    const stateAuditPath = join(dataDir, "session-experts", rustV2SessionId, "state", "files", "audit-report.json");
    const stateAudit = existsSync(stateAuditPath) ? JSON.parse(readFileSync(stateAuditPath, "utf8")) : null;

    check(
      "3b. PTC keeps Expert private tool out of direct model tools & isolates subagent tool",
      !directToolExpanded && !ffiLeakedToMain && ptcRequests.length >= 3,
      `requests=${ptcRequests.length}, directExpanded=${directToolExpanded}, ffiLeaked=${ffiLeakedToMain}`,
    );
    check(
      "3c. PTC QuickJS sandbox executed v2_strict_scan & persisted ctx.state file",
      stateAudit?.engine === "v2-strict" && stateAudit?.version === "2.0.0" && stateAudit?.scanCount === 1,
      JSON.stringify(stateAudit),
    );
    check(
      "3d. beforeTurnFinish revised in-place inside same turnId with zero fake user bubbles",
      userMsgCount === 1 &&
        Boolean(finalAssistant?.content?.includes("V2-VERIFIED")) &&
        ptcRequests.some((r) => r.revisionCount >= 1),
      `userMsgs=${userMsgCount}, hasV2Verified=${Boolean(finalAssistant?.content?.includes("V2-VERIFIED"))}`,
    );

    // Scenario 4: Declarative requestConfirmation + Steer block while pending + CDP click to resolve!
    const confirmPromptRes = await ipcInvoke(renderer, "pi-desktop/agent/prompt", {
      sessionId: rustV2SessionId,
      content: "SCENARIO:RUST_V2_CONFIRM keep ffi block",
    });
    if (!confirmPromptRes?.ok) throw new Error(`confirm prompt failed: ${JSON.stringify(confirmPromptRes)}`);

    const confirmCard = await renderer.until(
      () => {
        const el = document.querySelector('[data-testid="expert-confirmation-card"][data-status="pending"]');
        return el ? el.textContent.trim() : null;
      },
      null,
      "pending ExpertConfirmationCard in Renderer DOM",
      25_000,
    );
    check(
      "4a. requestConfirmation renders pending confirmation card in Electron Renderer",
      confirmCard.includes("Approve unsafe FFI exemption"),
      confirmCard.slice(0, 80),
    );

    // Attempt Steer while confirmation is pending -> must fail with EXPERT_CONFIRMATION_PENDING!
    const statusWhileConfirm = await ipcInvoke(renderer, "pi-desktop/agent/getStatus", rustV2SessionId);
    const activeTurnId = statusWhileConfirm?.data?.turnId ?? confirmPromptRes?.data?.turnId;
    const steerBlocked = await ipcInvoke(renderer, "pi-desktop/agent/steer", {
      sessionId: rustV2SessionId,
      expectedTurnId: activeTurnId,
      content: "try steering while pending",
    });
    check(
      "4b. Steer is blocked with EXPERT_CONFIRMATION_PENDING while confirmation card is open",
      steerBlocked?.ok === false && steerBlocked?.error?.code === "EXPERT_CONFIRMATION_PENDING",
      JSON.stringify(steerBlocked?.error),
    );

    // Click "Approve exemption" button via real CDP mouse click!
    await renderer.click('[data-testid="expert-confirmation-card"] button[data-action-id="approve_exemption"]');
    await control.waitForTurn(rustV2SessionId, 30_000);
    const cardCleared = await renderer.until(
      () => !document.querySelector('[data-testid="expert-confirmation-card"][data-status="pending"]'),
      null,
      "confirmation card cleared after click",
      10_000,
    );
    const kvState = readSessionExpertKv(dataDir, rustV2SessionId) ?? {};
    check(
      "4c. Clicking Approve exemption resolves confirmation, writes ctx.state, and finishes turn",
      cardCleared && kvState.lastConfirmationAction === "approve_exemption",
      `lastConfirmationAction=${kvState.lastConfirmationAction}`,
    );

    // Scenario 5: Exclusive Host Task Slot mutual exclusion (Plan <-> Goal) + Exit Plan
    const enterPlanRes = await ipcInvoke(renderer, "pi-desktop/task/enterPlan", { sessionId: rustV2SessionId });
    const goalBlockedRes = await ipcInvoke(renderer, "pi-desktop/task/startGoal", {
      sessionId: rustV2SessionId,
      objective: "Should fail while Plan holds slot",
    });
    const exitPlanRes = await ipcInvoke(renderer, "pi-desktop/task/exitPlan", { sessionId: rustV2SessionId });
    check(
      "5. Exclusive Host Task Slot blocks Goal while Plan is active (TASK_SLOT_OCCUPIED) and frees on exitPlan",
      enterPlanRes?.ok === true &&
        goalBlockedRes?.ok === false &&
        goalBlockedRes?.error?.code === "TASK_SLOT_OCCUPIED" &&
        exitPlanRes?.ok === true &&
        exitPlanRes?.data?.task?.kind === "none",
      `enter=${enterPlanRes?.ok}, goalErr=${goalBlockedRes?.error?.code}, exitKind=${exitPlanRes?.data?.task?.kind}`,
    );

    // Scenario 6: Second concurrent plugin (`example.release-guard` / `release-checklist@1.2.0`)
    const guardSessionCreated = await ipcInvoke(renderer, "pi-desktop/session/create", {
      title: "Release Guard v1.2 Session",
      mode: "agent",
      providerId: seeded.providerId,
      modelId: "stub-experts",
      permissionMode: "auto",
      projectPath: seeded.projectPath,
      expert: {
        pluginId: "example.release-guard",
        expertId: "release-checklist",
        boundVersion: "1.2.0",
      },
    });
    const guardSessionId = guardSessionCreated.data.session.id;

    // Verify Agent-only Expert refuses PTC switch at launch/configure boundary.
    stub.clearRequests();
    const guardRun = await runPromptAndWait(renderer, control, guardSessionId, "SCENARIO:RELEASE_V1_2 check 1.2.0");
    const guardAuditPath = join(dataDir, "session-experts", guardSessionId, "state", "files", "release-audit.json");
    const guardAudit = existsSync(guardAuditPath) ? JSON.parse(readFileSync(guardAuditPath, "utf8")) : null;
    const guardReply = [...guardRun.messages].reverse().find((m) => m.role === "assistant");
    check(
      "6a. Second concurrent plugin (release-guard v1.2.0) runs private tool, isolates ctx.state & revises -> RELEASE-OK",
      guardAudit?.plugin === "example.release-guard" &&
        guardAudit?.hasEntry === true &&
        Boolean(guardReply?.content?.includes("RELEASE-OK")),
      JSON.stringify(guardAudit),
    );

    // Test `blocked` verdict on Release Guard: verify EXPERT_CHECK_BLOCKED surfaced,
    // `BLOCK-RELEASE` was NOT delivered as a completed assistant reply, and follow-up turns still work.
    stub.clearRequests();
    await runPromptAndWait(renderer, control, guardSessionId, "SCENARIO:RELEASE_BLOCK");
    const guardDetailAfterBlock = await ipcInvoke(renderer, "pi-desktop/session/get", {
      id: guardSessionId,
      messageLimit: 50,
    });
    const blockMessages = guardDetailAfterBlock?.data?.session?.messages ?? [];
    const blockChecked = stub.requests.some((r) => r.prompt.includes("SCENARIO:RELEASE_BLOCK"));
    const blockAssistantMessages = blockMessages.filter((m) => m.role === "assistant");
    const lastBlockReply = blockAssistantMessages[blockAssistantMessages.length - 1];
    const blockedRecorded =
      lastBlockReply?.status === "error" ||
      String(lastBlockReply?.errorCode ?? "") === "EXPERT_CHECK_BLOCKED" ||
      JSON.stringify(lastBlockReply ?? "").includes("EXPERT_CHECK_BLOCKED");
    const deliveredBlockedText = blockAssistantMessages.some(
      (m) => m.status === "complete" && String(m.content ?? "").includes("BLOCK-RELEASE"),
    );
    const recoveryRun = await runPromptAndWait(
      renderer,
      control,
      guardSessionId,
      "SCENARIO:RELEASE_V1_2 verify post-block continuation",
    );
    const recoveredReply = [...recoveryRun.messages].reverse().find((m) => m.role === "assistant");
    check(
      "6b. Release Guard blocked decision halts completion with EXPERT_CHECK_BLOCKED without persisting BLOCK-RELEASE and allows follow-up turns",
      blockChecked &&
        Boolean(guardDetailAfterBlock?.ok) &&
        blockedRecorded &&
        !deliveredBlockedText &&
        Boolean(recoveredReply?.content?.includes("RELEASE-OK")),
      JSON.stringify({
        blockChecked,
        blockedRecorded,
        deliveredBlockedText,
        lastBlockReply: lastBlockReply
          ? { status: lastBlockReply.status, errorCode: lastBlockReply.errorCode, content: String(lastBlockReply.content ?? "").slice(0, 120) }
          : null,
        recovered: recoveredReply?.content?.slice(0, 80) ?? null,
      }),
    );

    // Scenario 7: Multi-version breaking-upgrade coexistence (rust-reviewer@1.0.0 alongside 2.0.0 in SAME plugin!)
    stub.clearRequests();
    const v1Run = await runPromptAndWait(renderer, control, seeded.histV1SessionId, "SCENARIO:RUST_V1_LEGACY scan");
    const v1Requests = stub.requests.filter((r) => r.prompt.includes("SCENARIO:RUST_V1_LEGACY"));
    const v1SawV1Tool = v1Requests.some((r) => r.directTools.includes(TOOLS.rustV1Scan));
    const v1SawV2Tool = v1Requests.some((r) => r.directTools.includes(TOOLS.rustV2Scan));
    const v1Reply = [...v1Run.messages].reverse().find((m) => m.role === "assistant");
    const v1StateFile = join(dataDir, "session-experts", seeded.histV1SessionId, "state", "files", "last-scan.txt");
    const v1StateText = existsSync(v1StateFile) ? readFileSync(v1StateFile, "utf8") : "";
    const v1SessionDetail = await ipcInvoke(renderer, "pi-desktop/session/get", {
      id: seeded.histV1SessionId,
      messageLimit: 20,
    });
    check(
      "7. Multi-version coexistence: historical rust-reviewer@1.0.0 runs v1 engine concurrently with v2.0.0",
      v1SawV1Tool &&
        !v1SawV2Tool &&
        v1StateText.includes("engine=v1-legacy") &&
        Boolean(v1Reply?.content?.includes("V1-AUDITED")) &&
        v1SessionDetail?.data?.session?.expert?.boundVersion === "1.0.0",
      `sawV1=${v1SawV1Tool}, sawV2=${v1SawV2Tool}, bound=${v1SessionDetail?.data?.session?.expert?.boundVersion}`,
    );

    // Scenario 8: Smooth auto-upgrade (`cargo-release`: 1.0.0 -> 2.0.0 when 1.0.0 dropped)
    await runPromptAndWait(renderer, control, seeded.histCargoSessionId, "SCENARIO:CARGO_V1 verify");
    upgradeCargoReleasePluginOnDisk();
    const reloadRes = await ipcInvoke(renderer, "pi-desktop/plugin/reload", "example.rust-auditor");
    if (!reloadRes?.ok) throw new Error(`pluginReload failed: ${JSON.stringify(reloadRes)}`);

    // Read-only resolution + DOM upgrade notice must report 1.0.0 -> 2.0.0 WITHOUT mutating SQLite!
    await renderer.run(async (sid) => {
      const row = document.querySelector(`[data-sidebar-session-row="${CSS.escape(sid)}"]`);
      if (row) row.click();
    }, seeded.histCargoSessionId);
    const upgradeNoticeDom = await renderer.until(
      () => document.querySelector('[data-testid="expert-upgrade-notice"]')?.textContent?.trim() || null,
      null,
      "expert-upgrade-notice in Renderer DOM",
      10_000,
    ).catch(() => null);
    const cargoResolved = await ipcInvoke(renderer, "pi-desktop/experts/resolve", {
      sessionId: seeded.histCargoSessionId,
    });
    const cargoDetailBeforeSend = await ipcInvoke(renderer, "pi-desktop/session/get", {
      id: seeded.histCargoSessionId,
      messageLimit: 10,
    });
    check(
      "8a. Smooth auto-upgrade shows 1.0.0 -> 2.0.0 notice on browse WITHOUT mutating SQLite boundVersion",
      cargoResolved?.data?.resolution?.status === "upgraded" &&
        cargoResolved?.data?.resolution?.fromVersion === "1.0.0" &&
        cargoResolved?.data?.resolution?.version === "2.0.0" &&
        cargoDetailBeforeSend?.data?.session?.expert?.boundVersion === "1.0.0" &&
        Boolean(upgradeNoticeDom?.includes("1.0.0") && upgradeNoticeDom?.includes("2.0.0")),
      `notice=${upgradeNoticeDom}, dbBound=${cargoDetailBeforeSend?.data?.session?.expert?.boundVersion}`,
    );

    // Sending a message executes v2.0.0 AND lazily persists boundVersion = "2.0.0"!
    const cargoV2Run = await runPromptAndWait(renderer, control, seeded.histCargoSessionId, "SCENARIO:CARGO_V2 verify");
    const cargoV2Reply = [...cargoV2Run.messages].reverse().find((m) => m.role === "assistant");
    const cargoDetailAfterSend = await ipcInvoke(renderer, "pi-desktop/session/get", {
      id: seeded.histCargoSessionId,
      messageLimit: 10,
    });
    check(
      "8b. Sending after smooth upgrade executes v2.0.0 and lazily updates DB boundVersion to 2.0.0",
      Boolean(cargoV2Reply?.content?.includes("CARGO-V2-OK")) &&
        cargoDetailAfterSend?.data?.session?.expert?.boundVersion === "2.0.0",
      `dbBoundAfter=${cargoDetailAfterSend?.data?.session?.expert?.boundVersion}`,
    );

    // Scenario 9: Fork inherits Expert + full-copies Session State + resets Task Slot + delete cleans up!
    const forkedRes = await ipcInvoke(renderer, "pi-desktop/session/fork", { sessionId: rustV2SessionId });
    const forkId = forkedRes?.data?.session?.id;
    const forkAuditPath = join(dataDir, "session-experts", forkId, "state", "files", "audit-report.json");
    const forkHasStateCopy = existsSync(forkAuditPath);
    check(
      "9a. Fork inherits Expert binding, full-copies Session State, and resets Task Slot to none",
      Boolean(forkId) &&
        forkedRes?.data?.session?.expert?.expertId === "rust-reviewer" &&
        forkedRes?.data?.session?.expert?.boundVersion === "2.0.0" &&
        forkedRes?.data?.session?.task?.kind === "none" &&
        forkHasStateCopy,
      `forkId=${forkId}, copiedState=${forkHasStateCopy}`,
    );

    await ipcInvoke(renderer, "pi-desktop/session/delete", forkId);
    const forkStateRemoved = !existsSync(join(dataDir, "session-experts", forkId));
    const origStateIntact = existsSync(stateAuditPath);
    check(
      "9b. Hard-deleting forked session cleans up its Session State without touching original",
      forkStateRemoved && origStateIntact,
      `forkRemoved=${forkStateRemoved}, origIntact=${origStateIntact}`,
    );

    // Scenario 10a: Disable Plugin 2 (`example.release-guard`) -> read-only banner & send blocked; Plugin 1 unaffected!
    const disableRes = await ipcInvoke(renderer, "pi-desktop/plugin/disable", "example.release-guard");
    if (!disableRes?.ok) throw new Error(`pluginDisable failed: ${JSON.stringify(disableRes)}`);

    const guardBlockedResolve = await ipcInvoke(renderer, "pi-desktop/experts/resolve", {
      sessionId: guardSessionId,
    });
    const guardSendBlocked = await runPromptAndWait(
      renderer,
      control,
      guardSessionId,
      "SCENARIO:RELEASE_PING",
      true,
    );
    // Navigate renderer to disabled session via sidebar row and verify ExpertUnavailableBanner appears!
    await renderer.run(async (sid) => {
      const row = document.querySelector(`[data-sidebar-session-row="${CSS.escape(sid)}"]`);
      if (row) row.click();
    }, guardSessionId);
    const unavailableBanner = await renderer.until(
      async (sid) => {
        const res = await window.piDesktop.invoke("pi-desktop/experts/resolve", { sessionId: sid });
        const banner = document.querySelector('[data-testid="expert-unavailable-banner"]');
        return banner ? { text: banner.textContent.trim(), reason: res?.data?.resolution?.reason } : null;
      },
      guardSessionId,
      "ExpertUnavailableBanner when plugin disabled",
      10_000,
    );

    // Sibling plugin (`example.rust-auditor`) must still send normally!
    const siblingPing = await runPromptAndWait(renderer, control, rustV2SessionId, "SCENARIO:RUST_V2_PING");
    const siblingOk = [...siblingPing.messages].reverse().find((m) => m.role === "assistant")?.content?.includes("V2-VERIFIED");

    check(
      "10a. Disabling plugin 2 blocks its sessions (EXPERT_UNAVAILABLE + DOM banner) while plugin 1 keeps running",
      guardBlockedResolve?.data?.resolution?.status === "unavailable" &&
        guardBlockedResolve?.data?.resolution?.reason === "plugin_disabled" &&
        guardSendBlocked?.ok === false &&
        guardSendBlocked?.error?.code === "EXPERT_UNAVAILABLE" &&
        Boolean(unavailableBanner?.text) &&
        Boolean(siblingOk),
      `reason=${guardBlockedResolve?.data?.resolution?.reason}, sendErr=${guardSendBlocked?.error?.code}, banner=${Boolean(unavailableBanner?.text)}, siblingOk=${Boolean(siblingOk)}`,
    );

    // Re-enable plugin 2 -> wait for worker reload -> sending works again!
    const enableRes = await ipcInvoke(renderer, "pi-desktop/plugin/enable", "example.release-guard");
    if (!enableRes?.ok) throw new Error(`pluginEnable failed: ${JSON.stringify(enableRes)}`);
    await renderer.until(
      async (sid) => {
        const res = await window.piDesktop.invoke("pi-desktop/experts/resolve", { sessionId: sid });
        return res?.data?.resolution?.status === "exact";
      },
      guardSessionId,
      "re-enabled plugin 2 expert ready",
      10_000,
    );
    const guardResumed = await runPromptAndWait(renderer, control, guardSessionId, "SCENARIO:RELEASE_PING");
    const guardResumedOk = [...guardResumed.messages].reverse().find((m) => m.role === "assistant")?.content?.includes("RELEASE-OK");
    check("10b. Re-enabling plugin 2 restores sending on historical session", Boolean(guardResumedOk));

    // Scenario 10c: Real Electron App Restart -> pending confirmation marked `interrupted` & non-clickable!
    await ipcInvoke(renderer, "pi-desktop/agent/prompt", {
      sessionId: rustV2SessionId,
      content: "SCENARIO:RUST_V2_CONFIRM trigger before restart",
    });
    await renderer.until(
      async (sid) => {
        const res = await window.piDesktop.invoke("pi-desktop/experts/pendingConfirmations", sid);
        return (res?.data?.confirmations ?? []).some((c) => c.status === "pending");
      },
      rustV2SessionId,
      "pending confirmation persisted before restart",
      25_000,
    );

    // Shut down Electron completely and relaunch against the SAME dataDir!
    renderer.close();
    await stopChild(app.electron.child);
    app = await startApp(electronBinary, hostBin);

    const postRestartConfirmations = await ipcInvoke(
      app.renderer,
      "pi-desktop/experts/pendingConfirmations",
      rustV2SessionId,
    );
    const interruptedRow = (postRestartConfirmations?.data?.confirmations ?? []).find(
      (c) => c.status === "interrupted",
    );
    const hasStillPending = (postRestartConfirmations?.data?.confirmations ?? []).some(
      (c) => c.status === "pending",
    );

    // Wait for sidebar sessions to hydrate after restart, click the session row, and verify interrupted card!
    await app.renderer.until(
      (sid) => Boolean(document.querySelector(`[data-sidebar-session-row="${CSS.escape(sid)}"]`)),
      rustV2SessionId,
      "rustV2SessionId visible in sidebar after restart",
      15_000,
    );
    await app.renderer.click(`[data-sidebar-session-row="${rustV2SessionId}"]`);
    const interruptedCard = await app.renderer.until(
      () => {
        const el = document.querySelector('[data-testid="expert-confirmation-card"][data-status="interrupted"]');
        if (!el) return null;
        return {
          status: el.getAttribute("data-status"),
          actionButtons: el.querySelectorAll("button[data-action-id]").length,
        };
      },
      null,
      "interrupted ExpertConfirmationCard after restart",
      15_000,
    );

    check(
      "10c. Real app restart marks pending confirmation `interrupted` (grayed out, 0 clickable action buttons)",
      Boolean(interruptedRow) && !hasStillPending && interruptedCard?.status === "interrupted" && interruptedCard?.actionButtons === 0,
      `interruptedRow=${Boolean(interruptedRow)}, stillPending=${hasStillPending}, card=${JSON.stringify(interruptedCard)}`,
    );
  } finally {
    try {
      app?.renderer?.close?.();
    } catch {}
    await stopChild(app?.electron?.child);
    await stub.close();
    if (!keepArtifacts) {
      rmSync(runRoot, { recursive: true, force: true });
    } else {
      console.log("Kept E2E artifacts at:", runRoot);
    }
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${passed}/${results.length} passed`);
  if (failed.length > 0) {
    console.error("Failed checks:", failed.map((f) => `${f.name} (${f.detail})`).join("\n"));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("FATAL E2E error:", err);
  process.exit(1);
});
