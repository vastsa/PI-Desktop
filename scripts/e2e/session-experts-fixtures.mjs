/**
 * Shared Real-Machine E2E Harness & Rich Fixture Builders for Session Experts.
 *
 * Provides:
 * - Isolated Electron + Rust `host-core` + CDP + MCP control-plane harness
 * - Rich multi-project workspaces (Rust service `alpha-rust-service` + TS console `beta-web-console`)
 * - Global user subagents (`global-inherit` with `tools: inherit`, `global-readonly`, and `scanner` shadow test)
 * - 3rd multi-version / multi-subagent fixture plugin (`example.sec-ops` v3.0.0) with:
 *     - 3 coexisting versions (`1.0.0`, `2.0.0`, `3.0.0`) + optional `dropV2` mutation
 *     - `inheritGlobal: true` + 2 distinct local subagents (`scanner` with builtinTools, `remediator` private-tool-only)
 *     - Per-role private tools & skills (`main_triage`, `state_bulk_write`, `vuln_probe`, `patch_verify`)
 *     - `beforeTurnFinish` checks (`delivery` with `SLOW-CHECK` abort/steer hook + `planDraft` check)
 * - Configurable OpenAI-compatible Chat Completions stub server with full request telemetry
 * - Genuine Schema v40 SQLite database seeder with rich historical transcripts & legacy tasks
 */
import { execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { connectControl, connectRenderer } from "../../apps/desktop/test/e2e/plugin-ui-slots/clients.mjs";
import { assertDesktopBuild, pluginWindowArgs, repositoryRoot, resolveElectronBinary } from "./boot.mjs";
import { Host, resolveHostBinary } from "./host.mjs";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Compare workspace paths the way Host stores them (forward slashes, case-insensitive on Windows). */
function canonicalWorkspacePath(value) {
  const normalized = String(value ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export const SEC_OPS_TOOLS = {
  mainTriage: "expert_example_sec_ops_sec_ops_main_triage",
  stateBulkWrite: "expert_example_sec_ops_sec_ops_state_bulk_write",
  vulnProbe: "expert_example_sec_ops_sec_ops_vuln_probe",
  patchVerify: "expert_example_sec_ops_sec_ops_patch_verify",
};

export const LOOP_GUARD_TOOLS = {
  loopProbe: "expert_example_loop_guard_loop_auditor_loop_probe",
};

export const SEC_OPS_SKILLS = {
  mainPolicy: "expert:example.sec-ops:sec-ops:skills/main-policy.md",
  scannerPlaybook: "expert:example.sec-ops:sec-ops:skills/scanner-playbook.md",
  remediatorGuide: "expert:example.sec-ops:sec-ops:skills/remediator-guide.md",
};

export const RUST_AUDITOR_SKILLS = {
  unsafeChecklist: "expert:example.rust-auditor:rust-reviewer:skills/unsafe-checklist.md",
};

export async function freePort() {
  const server = createNetServer();
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

export function createChecker() {
  const results = [];
  function check(name, ok, detail = "") {
    results.push({ name, ok: Boolean(ok), detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  }
  function summary(label) {
    const passed = results.filter((r) => r.ok).length;
    const failed = results.length - passed;
    console.log(`\n=== ${label}: ${passed}/${results.length} passed (${failed} failed) ===`);
    return { passed, failed, total: results.length, results };
  }
  return { check, summary, results };
}

/**
 * Create an isolated real-machine E2E environment (dataDir, homeDir, profileDir).
 */
export function createE2EHarness(prefix = "pi-experts-suite-") {
  const root = repositoryRoot();
  const runRoot = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const dataDir = join(runRoot, "data");
  const homeDir = join(runRoot, "home");
  const profileDir = join(runRoot, "profile");
  const debug = process.env.DEBUG_E2E === "1";
  const keepArtifacts = process.env.E2E_KEEP_ARTIFACTS === "1";

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });

  assertDesktopBuild(root);
  const { electronBinary } = resolveElectronBinary(root);
  const hostBin = (() => {
    const override = process.env.PI_DESKTOP_HOST_BIN?.trim();
    if (override) {
      if (!existsSync(override)) {
        throw new Error(`PI_DESKTOP_HOST_BIN does not exist: ${override}`);
      }
      return override;
    }
    return resolveHostBinary(root);
  })();

  function isolatedEnv(extra = {}) {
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
      PI_DESKTOP_AGENTS_DIR: join(homeDir, ".agents"),
    };
  }

  function launchElectron(mcpPort, cdpPort, extraEnv = {}) {
    const child = spawn(electronBinary, pluginWindowArgs(profileDir, cdpPort), {
      cwd: join(root, "apps", "desktop"),
      env: isolatedEnv({
        PI_DESKTOP_HOST_BIN: hostBin,
        PI_DESKTOP_MCP_CONTROL: "1",
        PI_DESKTOP_MCP_PORT: String(mcpPort),
        ELECTRON_RENDERER_URL: "",
        PI_DESKTOP_START_MAXIMIZED: "0",
        ...extraEnv,
      }),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        output = `${output}${chunk}`.slice(-24_000);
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
        if (process.platform === "win32") {
          spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
        } else {
          process.kill(-child.pid, sig);
        }
      } catch {
        try { child.kill(sig); } catch {}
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

  async function bootDesktop(extraEnv = {}) {
    const mcpPort = await freePort();
    const cdpPort = await freePort();
    const electron = launchElectron(mcpPort, cdpPort, extraEnv);
    let control = null;
    let renderer = null;
    try {
      control = await waitForControl(mcpPort, electron);
      renderer = await waitForRenderer(cdpPort, electron);
      await renderer.until(
        () => Boolean(window.piDesktop?.invoke),
        undefined,
        "preload bridge ready",
        30_000,
      );
    } catch (error) {
      try { await renderer?.close?.(); } catch {}
      try { await control?.close?.(); } catch {}
      await stopChild(electron.child);
      throw error;
    }
    return {
      electron,
      control,
      renderer,
      mcpPort,
      cdpPort,
      async shutdown() {
        try { await renderer.close?.(); } catch {}
        try { await control.close?.(); } catch {}
        await stopChild(electron.child);
      },
    };
  }

  async function seedHost({
    stubUrl,
    workspaces = [],
    pluginDirs = [],
    defaultMode = "agent",
    settingsExtra = {},
  }) {
    const host = new Host(hostBin, dataDir, { env: isolatedEnv(), quiet: !debug });
    await host.start();
    try {
      const created = await host.call("providers.create", {
        name: "E2E Stub",
        type: "openai_compatible",
        baseUrl: `${stubUrl}/v1`,
        apiStyle: "chat_completions",
        authKind: "api_key",
        secretValue: "sk-experts-e2e",
        models: [{ id: "stub-model", contextWindow: 128000, maxTokens: 8192, thinkingLevels: ["off"] }],
        defaultModelId: "stub-model",
      });
      const providerId = created.provider?.id ?? created.id;
      await host.call("settings.set", {
        defaultProviderId: providerId,
        defaultModelId: "stub-model",
        defaultMode,
        defaultPermissionMode: "auto",
        onboardingCompleted: true,
        codemodeEnabled: false,
        language: "en",
        ...settingsExtra,
      });
      for (const dir of workspaces) {
        await host.call("workspace.set", { path: realpathSync(dir) });
      }
      for (const pdir of pluginDirs) {
        await host.call("plugins.loadDev", { path: pdir });
      }
      return { providerId, modelId: "stub-model" };
    } finally {
      await host.stop();
    }
  }

  function cleanup() {
    if (!keepArtifacts) {
      rmSync(runRoot, { recursive: true, force: true });
    } else {
      console.log(`Artifacts preserved at ${runRoot}`);
    }
  }

  return {
    root,
    runRoot,
    dataDir,
    homeDir,
    profileDir,
    electronBinary,
    hostBin,
    isolatedEnv,
    bootDesktop,
    seedHost,
    cleanup,
  };
}

export async function ipcInvoke(renderer, channel, ...args) {
  return renderer.run(
    async ({ channel, args }) => await window.piDesktop.invoke(channel, ...args),
    { channel, args },
  );
}

export async function waitForTurnRelease(renderer, sessionId, timeoutMs = 45_000) {
  await renderer.until(async (id) => {
    const list = await window.piDesktop.invoke("pi-desktop/session/list");
    const running = list?.data?.runningSessionIds;
    return list?.ok && Array.isArray(running) && !running.includes(id);
  }, sessionId, `Main to release session ${sessionId} after session.endTurn`, timeoutMs);
}

export function countStartedDelegations(messages) {
  return (messages ?? []).filter(
    (message) => message.role === "tool" && message.toolName === "Task" && message.toolResult?.details?.delegationId,
  ).length;
}

export function hasSettledParent(messages) {
  const last = messages.findLast((message) => !message.parentToolCallId);
  if (!last) return false;
  if (last.role === "error") return true;
  if (last.role !== "assistant") return false;
  if (last.status === "streaming") return false;
  if (last.toolCallId || last.toolName || last.tool_calls?.length || last.stopReason === "toolUse") {
    return false;
  }
  // Persisted UiMessage rows drop tool-only metadata, so an intermediate
  // tool-call row arrives as `{ role: "assistant", status: "complete", content: "" }`.
  // Keep waiting for the final parent reply while preserving real failure and
  // cancellation terminals.
  if (last.error || last.isError || ["error", "aborted", "interrupted", "cancelled", "canceled"].includes(last.status)) {
    return true;
  }
  return typeof last.content === "string" && last.content.trim().length > 0;
}

export async function waitForIdle(renderer, sessionId, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await ipcInvoke(renderer, "pi-desktop/agent/getStatus", sessionId);
    const isRunning = res?.data?.status?.isRunning ?? res?.data?.isRunning ?? res?.data?.running;
    if (res?.ok && isRunning === false) return res.data;
    await sleep(200);
  }
  throw new Error(`Session ${sessionId} did not become idle within ${timeoutMs}ms`);
}

export async function waitForRunning(renderer, sessionId, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await ipcInvoke(renderer, "pi-desktop/agent/getStatus", sessionId);
    const isRunning = res?.data?.status?.isRunning ?? res?.data?.isRunning ?? res?.data?.running;
    if (res?.ok && isRunning === true) return res.data;
    await sleep(100);
  }
  throw new Error(`Session ${sessionId} did not become running within ${timeoutMs}ms`);
}

export async function waitForSelector(renderer, selector, timeoutMs = 20_000) {
  await renderer.until(
    ({ selector }) => Boolean(document.querySelector(selector)),
    { selector },
    `selector ${selector}`,
    timeoutMs,
  );
}

export async function selectSidebarSession(renderer, sessionId) {
  await renderer.until(
    ({ id }) => Boolean(document.querySelector(`[data-sidebar-session-row="${CSS.escape(id)}"]`)),
    { id: sessionId },
    `sidebar row ${sessionId}`,
    20_000,
  );
  await renderer.run(({ id }) => {
    const row = document.querySelector(`[data-sidebar-session-row="${CSS.escape(id)}"]`);
    row?.querySelector("button")?.click() ?? row?.click();
  }, { id: sessionId });
  await sleep(300);
}

export async function getSession(renderer, sessionId, messageLimit = 50) {
  const res = await ipcInvoke(renderer, "pi-desktop/session/get", { id: sessionId, messageLimit });
  return res?.data?.session ?? null;
}

/**
 * Seed two rich, realistic workspaces (Rust microservice + TS Web Console).
 */
export function seedRichWorkspaces(runRoot) {
  const alpha = join(runRoot, "workspaces", "alpha-rust-service");
  const beta = join(runRoot, "workspaces", "beta-web-console");

  mkdirSync(join(alpha, "src"), { recursive: true });
  mkdirSync(join(alpha, "tests"), { recursive: true });
  writeFileSync(
    join(alpha, "Cargo.toml"),
    `[package]\nname = "alpha-rust-service"\nversion = "2.1.0"\nedition = "2021"\n\n[dependencies]\nserde = { version = "1", features = ["derive"] }\n`,
  );
  writeFileSync(
    join(alpha, "src", "lib.rs"),
    `pub mod ffi;\npub mod config;\n\npub fn compute_checksum(data: &[u8]) -> u32 {\n    data.iter().fold(0u32, |acc, b| acc.wrapping_add(*b as u32))\n}\n\npub fn legacy_entry(ptr: *const u8, len: usize) -> u32 {\n    // TODO: migrate to NonNull wrapper\n    unsafe { ffi::sum_raw(ptr, len) }\n}\n`,
  );
  writeFileSync(
    join(alpha, "src", "ffi.rs"),
    `/// # Safety\n/// Caller must ensure ptr is non-null and valid for len bytes.\npub unsafe fn sum_raw(ptr: *const u8, len: usize) -> u32 {\n    if ptr.is_null() { return 0; }\n    let slice = std::slice::from_raw_parts(ptr, len);\n    slice.iter().map(|b| *b as u32).sum()\n}\n`,
  );
  writeFileSync(
    join(alpha, "src", "config.rs"),
    `pub const DEFAULT_TIMEOUT_MS: u64 = 5_000;\npub const MAX_RETRIES: usize = 3;\n`,
  );
  writeFileSync(
    join(alpha, "CHANGELOG.md"),
    `# Changelog\n\n## [Unreleased]\n- Added FFI bounds guard\n\n## [2.1.0] - 2026-12-10\n- Upgraded serialization layer\n`,
  );
  writeFileSync(join(alpha, "README.md"), `# Alpha Rust Service\nCore FFI checksum worker.\n`);

  mkdirSync(join(beta, "src"), { recursive: true });
  mkdirSync(join(beta, "docs"), { recursive: true });
  writeFileSync(
    join(beta, "package.json"),
    JSON.stringify(
      {
        name: "beta-web-console",
        version: "1.4.2",
        private: true,
        scripts: { test: "node --test", build: "tsc" },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(beta, "src", "server.ts"),
    `import { verifyToken } from "./auth";\nexport function handleRequest(token: string): boolean {\n  return verifyToken(token);\n}\n`,
  );
  writeFileSync(
    join(beta, "src", "auth.ts"),
    `// Fixture auth module with weak token check for sec-ops scanner demo\nexport function verifyToken(token: string): boolean {\n  return token.length > 0 && token.startsWith("tok_");\n}\n`,
  );
  writeFileSync(
    join(beta, "docs", "runbook.md"),
    `# Beta Console Runbook\nRotate signing keys every 30 days and verify audit logs.\n`,
  );
  writeFileSync(join(beta, "README.md"), `# Beta Web Console\nOperator dashboard.\n`);

  return { alpha, beta };
}

/**
 * Copy the two bundled companion example plugins into runRoot for isolated mutation.
 */
export function copyCompanionExamplePlugins(root, runRoot) {
  const rustPluginDir = join(runRoot, "plugins", "expert-rust-auditor");
  const guardPluginDir = join(runRoot, "plugins", "expert-release-guard");
  mkdirSync(join(runRoot, "plugins"), { recursive: true });
  cpSync(join(root, "examples", "plugins", "expert-rust-auditor"), rustPluginDir, { recursive: true });
  cpSync(join(root, "examples", "plugins", "expert-release-guard"), guardPluginDir, { recursive: true });
  return { rustPluginDir, guardPluginDir };
}

/**
 * Seed global user subagents under `<homeDir>/.agents/subagents/` to verify:
 * - `global-inherit` (`tools: inherit`) NEVER inherits `main`'s Expert private tools or Expert skills
 * - `global-readonly` is hidden when `inheritGlobal: false`, visible when `inheritGlobal: true`
 * - `scanner` global definition is shadowed by `example.sec-ops`'s local `scanner` subagent
 */
export function seedGlobalSubagents(homeDir) {
  const dir = join(homeDir, ".agents", "subagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "global-inherit.md"),
    `---\nname: global-inherit\ndescription: Global helper inheriting parent tools\ntools: inherit\n---\nGLOBAL-INHERIT-PROMPT: You are a general global helper.\n`,
  );
  writeFileSync(
    join(dir, "global-readonly.md"),
    `---\nname: global-readonly\ndescription: Read-only global code explorer\ntools: Read, Grep\n---\nGLOBAL-READONLY-PROMPT: Explore files read-only.\n`,
  );
  writeFileSync(
    join(dir, "scanner.md"),
    `---\nname: scanner\ndescription: Global scanner that MUST be shadowed by Expert local scanner\ntools: Read\n---\nGLOBAL-SHADOWED-SCANNER-MARKER: This global prompt must NEVER appear inside sec-ops.\n`,
  );
  return dir;
}

/**
 * Build the 3rd multi-version, multi-subagent fixture plugin (`example.sec-ops` v3.0.0).
 *
 * Versions:
 * - `1.0.0` (historical pinned, Agent-only, simple `main_triage`)
 * - `2.0.0` (middle version — can be removed via `dropV2: true` to test selective middle-version smooth upgrade `2.0.0 -> 3.0.0` while `1.0.0` stays pinned!)
 * - `3.0.0` (latest, `agent` + `ptc`, `inheritGlobal: true`, local subagents `scanner` + private-tool-only `remediator`, slow check for Abort/Steer, `state_bulk_write` for multi-file & 10 MiB quota tests)
 */
export function createSecOpsPluginFixture(targetDir, options = {}) {
  const { dropV2 = false } = options;
  mkdirSync(join(targetDir, "experts"), { recursive: true });
  mkdirSync(join(targetDir, "skills"), { recursive: true });

  writeFileSync(
    join(targetDir, "skills", "main-policy.md"),
    `---\nname: SecOps Main Policy\ndescription: Triage checklist exclusive to main role\n---\n# MAIN-POLICY-SECRET-TOKEN\nAlways record triage results before approving deployment.\n`,
  );
  writeFileSync(
    join(targetDir, "skills", "scanner-playbook.md"),
    `---\nname: Scanner Playbook\ndescription: Vulnerability probing guide exclusive to scanner subagent\n---\n# SCANNER-PLAYBOOK-SECRET-TOKEN\nInspect auth modules and raw pointer boundaries.\n`,
  );
  writeFileSync(
    join(targetDir, "skills", "remediator-guide.md"),
    `---\nname: Remediator Guide\ndescription: Patch verification guide exclusive to remediator subagent\n---\n# REMEDIATOR-GUIDE-SECRET-TOKEN\nVerify every patch closes the reported CVE vector.\n`,
  );

  writeFileSync(
    join(targetDir, "main.js"),
    `module.exports = { activate() {}, deactivate() {} };\n`,
  );

  writeFileSync(
    join(targetDir, "experts", "sec-v1.mjs"),
    `export default {
  async onActivate(ctx) {
    const n = Number((await ctx.state.get("activations")) ?? 0) + 1;
    await ctx.state.set("activations", n);
    await ctx.state.set("activeVersion", "1.0.0");
  },
  tools: {
    async main_triage(args, ctx) {
      await ctx.state.set("lastTool", "v1_main_triage");
      return { ok: true, version: "1.0.0", target: args?.target ?? "unknown", severity: "low" };
    },
  },
  checks: {
    async "sec-v1-check"(input) {
      const txt = String(input.candidate?.assistantText ?? "");
      if (txt.includes("SEC-V1-OK")) return { action: "accept" };
      return { action: "revise", reason: "missing_v1_tag", message: "Include SEC-V1-OK." };
    },
  },
};\n`,
  );

  writeFileSync(
    join(targetDir, "experts", "sec-v2.mjs"),
    `export default {
  async onActivate(ctx) {
    await ctx.state.set("activeVersion", "2.0.0");
  },
  tools: {
    async main_triage(args, ctx) {
      await ctx.state.set("lastTool", "v2_main_triage");
      return { ok: true, version: "2.0.0", target: args?.target ?? "unknown", severity: "medium" };
    },
  },
  checks: {
    async "sec-v2-check"(input) {
      const txt = String(input.candidate?.assistantText ?? "");
      if (txt.includes("SEC-V2-OK")) return { action: "accept" };
      return { action: "revise", reason: "missing_v2_tag", message: "Include SEC-V2-OK." };
    },
  },
};\n`,
  );

  writeFileSync(
    join(targetDir, "experts", "sec-v3.mjs"),
    `export default {
  async onActivate(ctx) {
    const n = Number((await ctx.state.get("activations")) ?? 0) + 1;
    await ctx.state.set("activations", n);
    await ctx.state.set("activeVersion", "3.0.0");
  },
  tools: {
    async main_triage(args, ctx) {
      await ctx.state.set("lastMainTriage", { target: args?.target ?? "default", at: Date.now() });
      return { ok: true, version: "3.0.0", role: "main", target: args?.target ?? "default" };
    },
    async vuln_probe(args, ctx) {
      const target = String(args?.target ?? "src/auth.ts");
      await ctx.state.set("lastVulnProbe", target);
      return { ok: true, version: "3.0.0", role: "scanner", target, findings: ["WEAK_TOKEN_PREFIX"] };
    },
    async patch_verify(args, ctx) {
      const cve = String(args?.cve ?? "CVE-DEMO-001");
      await ctx.state.set("lastPatchVerify", cve);
      return { ok: true, version: "3.0.0", role: "remediator", cve, verified: true };
    },
    async state_bulk_write(args, ctx) {
      const op = String(args?.op ?? "multi");
      if (op === "multi") {
        await ctx.state.set("audit_meta", { suite: "tasks-guards", version: "3.0.0" });
        await ctx.state.writeFile("report.md", "# SecOps Audit\\nAll checks logged.\\n");
        await ctx.state.writeFile("findings.json", JSON.stringify({ count: 2, status: "reviewed" }));
        const readBack = await ctx.state.readFile("report.md");
        const keys = await ctx.state.list();
        return { ok: true, op, keys, reportBytes: readBack?.length ?? 0 };
      }
      if (op === "quota_exceed") {
        // Attempt to write > 10 MiB to verify Host 10 MiB quota enforcement (LIMIT_EXCEEDED).
        const bigChunk = "X".repeat(6 * 1024 * 1024);
        await ctx.state.writeFile("blob-1.bin", bigChunk);
        try {
          await ctx.state.writeFile("blob-2.bin", bigChunk);
          return { ok: false, error: "expected quota failure" };
        } catch (err) {
          await ctx.state.deleteFile("blob-1.bin").catch(() => {});
          return {
            ok: true,
            quotaRejected: true,
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }
      throw new Error("Unsupported op: " + op);
    },
  },
  checks: {
    async "sec-plan"(input) {
      const md = String(input.candidate?.planMarkdown ?? "");
      if (!/threat model/i.test(md)) {
        return {
          action: "revise",
          reason: "missing_threat_model",
          message: "Plan must include a Threat Model section before submission.",
        };
      }
      return { action: "accept" };
    },
    async "sec-delivery"(input, ctx) {
      const txt = String(input.candidate?.assistantText ?? "");
      if (txt.includes("SLOW-CHECK")) {
        const started = Date.now();
        await ctx.state.set("slowCheckStarted", started);
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 15_000);
          if (ctx.signal?.aborted) {
            clearTimeout(timer);
            resolve();
            return;
          }
          ctx.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        if (ctx.signal?.aborted) {
          await ctx.state.set("slowCheckAborted", true);
          throw new Error("slow check cancelled by signal");
        }
        return { action: "accept" };
      }
      if (txt.includes("SEC-OK")) return { action: "accept" };
      return {
        action: "revise",
        reason: "missing_sec_tag",
        message: "Include SEC-OK once security verification completes.",
      };
    },
  },
};\n`,
  );

  const versions = {
    "1.0.0": {
      entry: "experts/sec-v1.mjs",
      prompt: "You are SecOps v1.0.0 (historical).",
      baseModes: { allowed: ["agent"], preferred: "agent" },
      privateTools: [
        {
          name: "main_triage",
          description: "Legacy v1 triage",
          risk: "low",
          schema: { type: "object", properties: { target: { type: "string" } } },
        },
      ],
      roles: { main: { tools: ["main_triage"], skills: [] } },
      checks: [{ id: "sec-v1-check", appliesTo: ["delivery"], required: true, timeoutMs: 15000 }],
    },
    ...(dropV2
      ? {}
      : {
          "2.0.0": {
            entry: "experts/sec-v2.mjs",
            prompt: "You are SecOps v2.0.0 (removable middle version).",
            baseModes: { allowed: ["agent", "ptc"], preferred: "agent" },
            privateTools: [
              {
                name: "main_triage",
                description: "v2 triage",
                risk: "low",
                schema: { type: "object", properties: { target: { type: "string" } } },
              },
            ],
            roles: { main: { tools: ["main_triage"], skills: [] } },
            checks: [{ id: "sec-v2-check", appliesTo: ["delivery"], required: true, timeoutMs: 15000 }],
          },
        }),
    "3.0.0": {
      entry: "experts/sec-v3.mjs",
      prompt: "You are SecOps v3.0.0 with multi-subagent isolation and slow-check guards.",
      baseModes: { allowed: ["agent", "ptc"], preferred: "agent" },
      privateTools: [
        {
          name: "main_triage",
          description: "Main-only security triage",
          risk: "low",
          schema: { type: "object", properties: { target: { type: "string" } } },
        },
        {
          name: "state_bulk_write",
          description: "Write multi-file or quota-exceeding state artifacts",
          risk: "low",
          schema: { type: "object", properties: { op: { type: "string" } } },
        },
        {
          name: "vuln_probe",
          description: "Scanner-only vulnerability probe",
          risk: "low",
          schema: { type: "object", properties: { target: { type: "string" } } },
        },
        {
          name: "patch_verify",
          description: "Remediator-only CVE patch verifier",
          risk: "low",
          schema: { type: "object", properties: { cve: { type: "string" } } },
        },
      ],
      skills: [
        "skills/main-policy.md",
        "skills/scanner-playbook.md",
        "skills/remediator-guide.md",
      ],
      subagents: {
        inheritGlobal: true,
        local: [
          {
            name: "scanner",
            description: "Local SecOps vulnerability scanner (shadows global scanner)",
            prompt: "LOCAL-SECOPS-SCANNER-MARKER: Probe targets with vuln_probe and scanner-playbook.",
            builtinTools: ["Read", "Grep"],
            tools: ["vuln_probe"],
            skills: ["skills/scanner-playbook.md"],
          },
          {
            name: "remediator",
            description: "Private-tool-only CVE patch verifier (omits builtinTools)",
            prompt: "LOCAL-SECOPS-REMEDIATOR-MARKER: Verify fixes using patch_verify and remediator-guide.",
            tools: ["patch_verify"],
            skills: ["skills/remediator-guide.md"],
          },
        ],
      },
      roles: {
        main: { tools: ["main_triage", "state_bulk_write"], skills: ["skills/main-policy.md"] },
        scanner: { tools: ["vuln_probe"], skills: ["skills/scanner-playbook.md"] },
        remediator: { tools: ["patch_verify"], skills: ["skills/remediator-guide.md"] },
      },
      checks: [
        { id: "sec-delivery", appliesTo: ["delivery"], required: true, timeoutMs: 30000 },
        { id: "sec-plan", appliesTo: ["planDraft"], required: true, timeoutMs: 15000 },
      ],
    },
  };

  writeFileSync(
    join(targetDir, "manifest.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        id: "example.sec-ops",
        name: "Example SecOps Experts",
        version: dropV2 ? "3.1.0" : "3.0.0",
        description: "Multi-version, multi-subagent security operations fixture plugin",
        author: "PI-Desktop",
        main: "main.js",
        permissions: ["agent.expert"],
        engines: { piDesktop: ">=0.25.0-beta.5" },
        activationEvents: ["onStartup"],
        contributes: {
          experts: [
            {
              id: "sec-ops",
              label: "SecOps Commander",
              description: "Multi-subagent security operations expert (v1/v2/v3)",
              latest: "3.0.0",
              versions,
            },
          ],
        },
      },
      null,
      2,
    ),
  );
  return targetDir;
}

/**
 * Extract plain text from an OpenAI Chat Completions message content field.
 */
export function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
  }
  return "";
}

/**
 * Parse an incoming Chat Completions payload into structured turn telemetry.
 */
export function inspectChatPayload(payload) {
  const messages = payload.messages ?? [];
  const directTools = (payload.tools ?? []).map((t) => t?.function?.name).filter(Boolean);
  const systemPrompt = messages
    .filter((m) => m?.role === "system")
    .map((m) => textOf(m.content))
    .join("\n");

  const userIndices = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]?.role === "user") userIndices.push(i);
  }
  let rootUserIdx = -1;
  let revisionCount = 0;
  const feedbackMessages = [];
  for (let i = userIndices.length - 1; i >= 0; i -= 1) {
    const idx = userIndices[i];
    const txt = textOf(messages[idx]?.content);
    if (
      txt.includes("<expert-check-feedback") ||
      txt.includes("[Expert ") ||
      txt.includes('Expert "') ||
      txt.includes("requires including")
    ) {
      revisionCount += 1;
      feedbackMessages.unshift(txt);
      continue;
    }
    rootUserIdx = idx;
    break;
  }
  const prompt = rootUserIdx >= 0 ? textOf(messages[rootUserIdx]?.content) : "";
  const afterRoot = rootUserIdx >= 0 ? messages.slice(rootUserIdx + 1) : messages;
  const calledTools = afterRoot
    .flatMap((m) => m?.tool_calls ?? [])
    .map((tc) => ({ name: tc?.function?.name, rawArgs: tc?.function?.arguments }))
    .filter((c) => Boolean(c.name));
  const toolOutputs = afterRoot
    .filter((m) => m?.role === "tool")
    .map((m) => ({ toolCallId: m.tool_call_id, content: textOf(m?.content) }));
  const allUserTexts = userIndices.map((idx) => textOf(messages[idx]?.content));

  return {
    messages,
    directTools,
    toolSet: new Set(directTools),
    systemPrompt,
    prompt,
    allUserTexts,
    revisionCount,
    feedbackMessages,
    calledTools,
    calledNames: calledTools.map((c) => c.name),
    calledSet: new Set(calledTools.map((c) => c.name)),
    toolOutputs,
  };
}

/**
 * Start a deterministic OpenAI-compatible Chat Completions SSE/JSON stub server.
 * `decide(info, helpers)` returns either:
 *   - `{ call: toolName, args: object }`
 *   - `{ calls: [{ call, args }, ...] }`
 *   - `{ text: string, delayMs?: number }`
 */
export async function startConfigurableStub(decide) {
  const requests = [];
  let counter = 0;

  const server = createHttpServer((req, res) => {
    const url = req.url ?? "";
    if (req.method === "GET" && (url === "/v1/models" || url === "/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "stub-model", object: "model" }] }));
      return;
    }
    if (req.method !== "POST" || !url.includes("/chat/completions")) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", async () => {
      try {
        const payload = JSON.parse(raw || "{}");
        const info = inspectChatPayload(payload);
        const record = {
          seq: requests.length + 1,
          prompt: info.prompt,
          allUserTexts: info.allUserTexts,
          revisionCount: info.revisionCount,
          feedbackMessages: info.feedbackMessages,
          directTools: info.directTools,
          systemPrompt: info.systemPrompt,
          calledNames: info.calledNames,
          toolOutputs: info.toolOutputs,
          messageCount: info.messages.length,
        };
        requests.push(record);

        const decision = (await decide(info, { requests, record })) ?? { text: "OK" };
        if (decision.delayMs) {
          await new Promise((resolve) => {
            const t = setTimeout(resolve, decision.delayMs);
            res.once("close", () => { clearTimeout(t); resolve(); });
          });
          if (res.destroyed || res.writableEnded) return;
        }

        const id = `chatcmpl-e2e-${++counter}`;
        const model = payload.model || "stub-model";
        const created = Math.floor(Date.now() / 1000);
        const toolCalls = decision.calls
          ? decision.calls.map((c, idx) => ({
              id: `call_e2e_${counter}_${idx}`,
              type: "function",
              function: { name: c.call, arguments: JSON.stringify(c.args ?? {}) },
            }))
          : decision.call
            ? [
                {
                  id: `call_e2e_${counter}`,
                  type: "function",
                  function: { name: decision.call, arguments: JSON.stringify(decision.args ?? {}) },
                },
              ]
            : null;

        if (payload.stream === true) {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          const send = (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          if (toolCalls) {
            send({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: toolCalls.map((tc, index) => ({ index, ...tc })),
                  },
                  finish_reason: null,
                },
              ],
            });
            send({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 96, completion_tokens: 24, total_tokens: 120 },
            });
          } else {
            send({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [{ index: 0, delta: { role: "assistant", content: decision.text ?? "OK" }, finish_reason: null }],
            });
            send({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 96, completion_tokens: 24, total_tokens: 120 },
            });
          }
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            created,
            model,
            choices: [
              {
                index: 0,
                message: toolCalls
                  ? { role: "assistant", content: null, tool_calls: toolCalls }
                  : { role: "assistant", content: decision.text ?? "OK" },
                finish_reason: toolCalls ? "tool_calls" : "stop",
              },
            ],
            usage: { prompt_tokens: 96, completion_tokens: 24, total_tokens: 120 },
          }),
        );
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(err) } }));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * Run a SQL query or statement against a SQLite database. Prefer the system
 * `sqlite3` CLI; hosts without it (Windows dev machines) fall back to Node's
 * built-in `node:sqlite`.
 */
const require = createRequire(import.meta.url);
let nodeSqliteModule;

function withNodeSqlite(dbPath, run) {
  if (nodeSqliteModule === undefined) {
    try {
      nodeSqliteModule = require("node:sqlite");
    } catch {
      nodeSqliteModule = null;
    }
  }
  if (!nodeSqliteModule) {
    throw new Error("SQLite access requires the sqlite3 CLI or a Node build with node:sqlite");
  }
  const db = new nodeSqliteModule.DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return run(db);
  } finally {
    db.close();
  }
}

export function sqliteExec(dbPath, sql) {
  try {
    return execFileSync("sqlite3", [dbPath, sql], { encoding: "utf8" }).trim();
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return withNodeSqlite(dbPath, (db) => {
      const statements = sql.split(";").map((part) => part.trim()).filter(Boolean);
      if (statements.length > 1) {
        db.exec(sql);
        return "";
      }
      const statement = db.prepare(sql);
      if (statement.columns().length > 0) {
        return statement.all().map((row) => Object.values(row).join("|")).join("\n");
      }
      statement.run();
      return "";
    });
  }
}

export function sqliteJson(dbPath, sql) {
  try {
    const out = execFileSync("sqlite3", ["-json", dbPath, sql], { encoding: "utf8" }).trim();
    return out ? JSON.parse(out) : [];
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return withNodeSqlite(dbPath, (db) => db.prepare(sql).all());
  }
}

/** Read the SQLite-backed Session State KV map for one session. */
export function readSessionExpertKv(dataDir, sessionId) {
  const rows = sqliteJson(
    join(dataDir, "pi.sqlite"),
    `SELECT key, value_json FROM session_expert_kv WHERE session_id = '${String(sessionId).replaceAll("'", "''")}' ORDER BY key ASC;`,
  );
  if (!rows.length) return null;
  return Object.fromEntries(rows.map((row) => [row.key, JSON.parse(row.value_json)]));
}

/** Read a disk JSON artifact, resolving the retired state/kv.json path from SQLite. */
export function readJsonIfExistsOrSessionKv(filePath) {
  const kvMatch = /[\\/]session-experts[\\/]([^\\/]+)[\\/]state[\\/]kv\.json$/.exec(filePath);
  if (kvMatch) {
    return readSessionExpertKv(join(filePath, "..", "..", "..", ".."), kvMatch[1]);
  }
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Construct a genuine Schema v40 SQLite database (with rich multi-session history,
 * pending `plan_approvals`, active `mode_runs`, `session_goal_state`, `turn_queue.start_goal=1`,
 * `settings.defaultMode='plan'`, and legacy `~/.pi/modes/` files on disk) ready for
 * real Electron boot v40 -> v41 Epoch 2 migration verification.
 */
export async function seedSchemaV40Fixture({
  hostBin,
  dataDir,
  homeDir,
  isolatedEnv,
  stubUrl,
  workspaceAlpha,
  workspaceBeta,
  pluginDirs = [],
}) {
  // 1. Let real host-core initialize the base tables, provider, workspaces, and plugins first.
  const host = new Host(hostBin, dataDir, { env: isolatedEnv() });
  let providerId = "";
  await host.start();
  try {
    const created = await host.call("providers.create", {
      name: "E2E Stub",
      type: "openai_compatible",
      baseUrl: `${stubUrl}/v1`,
      apiStyle: "chat_completions",
      authKind: "api_key",
      secretValue: "sk-experts-e2e",
      models: [{ id: "stub-model", contextWindow: 128000, maxTokens: 8192, thinkingLevels: ["off"] }],
      defaultModelId: "stub-model",
    });
    providerId = created.provider?.id ?? created.id;
    await host.call("settings.set", {
      defaultProviderId: providerId,
      defaultModelId: "stub-model",
      defaultMode: "agent",
      defaultPermissionMode: "auto",
      onboardingCompleted: true,
      codemodeEnabled: false,
      language: "en",
    });
    await host.call("workspace.set", { path: realpathSync(workspaceAlpha) });
    await host.call("workspace.set", { path: realpathSync(workspaceBeta) });
    for (const pdir of pluginDirs) {
      await host.call("plugins.loadDev", { path: pdir });
    }
  } finally {
    await host.stop();
  }

  // 2. Downgrade cleanly from v41 -> exact Schema v40 and seed rich legacy Epoch 1 data.
  const dbPath = join(dataDir, "pi.sqlite");
  const realAlpha = realpathSync(workspaceAlpha);
  const realBeta = realpathSync(workspaceBeta);
  const projects = sqliteJson(dbPath, "SELECT id, path FROM projects;");
  const alphaProjectId =
    projects.find((p) => canonicalWorkspacePath(p.path) === canonicalWorkspacePath(realAlpha))?.id ?? null;
  const betaProjectId =
    projects.find((p) => canonicalWorkspacePath(p.path) === canonicalWorkspacePath(realBeta))?.id ?? null;

  const esc = (v) => (v == null ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);
  const appSettingsRow = sqliteJson(dbPath, "SELECT value_json FROM kv WHERE ns='app' AND key='app';");
  const appSettings = appSettingsRow[0]?.value_json ? JSON.parse(appSettingsRow[0].value_json) : {};
  appSettings.defaultMode = "plan";

  const sql = `
    PRAGMA trusted_schema = ON;
    PRAGMA journal_mode = DELETE;
    DROP TABLE IF EXISTS expert_confirmations;
    DROP INDEX IF EXISTS idx_sessions_active_task;
    ALTER TABLE sessions DROP COLUMN epoch;
    ALTER TABLE sessions DROP COLUMN base_mode;
    ALTER TABLE sessions DROP COLUMN expert_plugin_id;
    ALTER TABLE sessions DROP COLUMN expert_id;
    ALTER TABLE sessions DROP COLUMN expert_bound_version;
    ALTER TABLE sessions DROP COLUMN task_kind;
    ALTER TABLE sessions DROP COLUMN task_phase;
    ALTER TABLE sessions DROP COLUMN plan_file_path;

    INSERT INTO mode_snapshots(hash, json, created_at)
    VALUES
      ('snap-review-1', '{"id":"custom-review","name":"Custom Review","source":"user"}', '2026-12-01T00:00:00.000Z'),
      ('snap-ptc-legacy', '{"id":"ptc","name":"Legacy PTC Bundle","source":"user"}', '2026-12-01T00:00:00.000Z');

    INSERT INTO sessions(id, title, project_id, mode, mode_snapshot_hash, thinking_level, permission_mode, pinned, last_seq, created_at, updated_at)
    VALUES
      ('legacy-plan-1', 'Legacy Plan Session', ${esc(alphaProjectId)}, 'plan', NULL, 'off', 'auto', 0, 2, 1700000001000, 1700000001000),
      ('legacy-goal-1', 'Legacy Goal Session', ${esc(alphaProjectId)}, 'goal', NULL, 'off', 'auto', 0, 2, 1700000002000, 1700000002000),
      ('legacy-custom-1', 'Legacy Custom Mode', ${esc(betaProjectId)}, 'custom-review', 'snap-review-1', 'off', 'ask', 0, 2, 1700000003000, 1700000003000),
      ('legacy-ptc-custom-1', 'Legacy Custom PTC', ${esc(betaProjectId)}, 'ptc', 'snap-ptc-legacy', 'off', 'ask', 0, 1, 1700000004000, 1700000004000),
      ('legacy-ptc-pure-1', 'Builtin Pure PTC', ${esc(alphaProjectId)}, 'ptc', NULL, 'off', 'auto', 0, 2, 1700000005000, 1700000005000),
      ('legacy-agent-goal-1', 'Legacy Agent + Hidden Goal', NULL, 'agent', NULL, 'off', 'auto', 0, 2, 1700000006000, 1700000006000);

    INSERT INTO messages(id, session_id, seq, role, text, created_at)
    VALUES
      ('m-plan-u1', 'legacy-plan-1', 1, 'user', 'Draft migration plan for alpha service', 1700000001100),
      ('m-plan-a1', 'legacy-plan-1', 2, 'assistant', 'Historical plan reply preserved across v40->v41.', 1700000001200),
      ('m-goal-u1', 'legacy-goal-1', 1, 'user', 'Autonomous refactor goal', 1700000002100),
      ('m-goal-a1', 'legacy-goal-1', 2, 'assistant', 'Historical goal progress preserved.', 1700000002200),
      ('m-custom-u1', 'legacy-custom-1', 1, 'user', 'Run custom-review checklist', 1700000003100),
      ('m-custom-a1', 'legacy-custom-1', 2, 'assistant', 'Custom review history preserved.', 1700000003200),
      ('m-ptc-u1', 'legacy-ptc-pure-1', 1, 'user', 'Run PTC script', 1700000005100),
      ('m-ptc-a1', 'legacy-ptc-pure-1', 2, 'assistant', 'PTC script output preserved.', 1700000005200);

    INSERT INTO plan_approvals(request_id, session_id, turn_id, tool_call_id, kind, plan_json, title, question, status, created_at, updated_at, expires_at, version)
    VALUES
      ('legacy-plan-req-1', 'legacy-plan-1', 't-legacy-1', 'tc-legacy-1', 'plan', '# Legacy Plan\\nOld epoch draft', 'Legacy Plan', 'Approve?', 'pending', 1700000001300, 1700000001300, 9999999999999, 1);

    INSERT INTO mode_runs(id, session_id, mode_id, snapshot_hash, input, stage_id, state, wait_reason, artifact_paths, created_at, updated_at)
    VALUES
      ('mr-custom-1', 'legacy-custom-1', 'custom-review', 'snap-review-1', 'Run review', 'audit', 'waiting', 'approval', '{}', 1700000003100, 1700000003200);

    INSERT INTO session_goal_state(session_id, objective, status, revision, next_due_at, created_at, updated_at)
    VALUES
      ('legacy-goal-1', 'Finish legacy goal', 'paused', 2, 9999999999999, 1700000002100, 1700000002200),
      ('legacy-agent-goal-1', 'Hidden agent goal', 'active', 1, 9999999999999, 1700000006100, 1700000006200);

    INSERT INTO turn_queue(id, session_id, principal, input_hash, content, permission_mode, position, start_goal, created_at)
    VALUES
      ('tq-legacy-goal', 'legacy-goal-1', 'desktop', 'hash-goal', 'Auto start goal', 'auto', 0, 1, 1700000002500),
      ('tq-legacy-normal', 'legacy-plan-1', 'desktop', 'hash-norm', 'Normal queued prompt', 'auto', 0, 0, 1700000001500);

    UPDATE kv SET value_json = ${esc(JSON.stringify(appSettings))} WHERE ns = 'app' AND key = 'app';
    PRAGMA user_version = 40;
  `;
  sqliteExec(dbPath, sql);

  // 3. Seed corresponding JSONL transcripts so Renderer UI loads real conversation history after migration.
  const sessionsDir = join(dataDir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const writeTranscript = (id, title, userText, assistantText) => {
    const lines = [
      JSON.stringify({ type: "session", schema: 2, sessionId: id, title, createdAt: "2026-12-01T00:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        id: `m-${id}-u1`,
        role: "user",
        blocks: [{ type: "text", text: userText }],
        createdAt: "2026-12-01T00:00:01.000Z",
      }),
      JSON.stringify({
        type: "message",
        id: `m-${id}-a1`,
        role: "assistant",
        blocks: [{ type: "text", text: assistantText }],
        createdAt: "2026-12-01T00:00:02.000Z",
      }),
    ];
    writeFileSync(join(sessionsDir, `${id}.jsonl`), `${lines.join("\n")}\n`);
  };
  writeTranscript("legacy-plan-1", "Legacy Plan Session", "Draft migration plan for alpha service", "Historical plan reply preserved across v40->v41.");
  writeTranscript("legacy-goal-1", "Legacy Goal Session", "Autonomous refactor goal", "Historical goal progress preserved.");
  writeTranscript("legacy-custom-1", "Legacy Custom Mode", "Run custom-review checklist", "Custom review history preserved.");
  writeTranscript("legacy-ptc-pure-1", "Builtin Pure PTC", "Run PTC script", "PTC script output preserved.");

  // 4. Seed retired `~/.pi/modes/` files on disk to verify complete retirement after boot.
  const legacyCustomDir = join(homeDir, ".pi", "modes", "custom-review");
  const legacyAgentDir = join(homeDir, ".pi", "modes", "agent");
  mkdirSync(legacyCustomDir, { recursive: true });
  mkdirSync(legacyAgentDir, { recursive: true });
  writeFileSync(
    join(legacyCustomDir, "mode.md"),
    `---\nname: custom-review\ndescription: Retired custom mode from v40\n---\nRETIRED-CUSTOM-MODE-PROMPT\n`,
  );
  writeFileSync(
    join(legacyAgentDir, "mode.md"),
    `---\nname: agent\ndescription: Retired builtin override from v40\n---\nRETIRED-AGENT-OVERRIDE-PROMPT\n`,
  );

  return { dbPath, alphaProjectId, betaProjectId, providerId, modelId: "stub-model" };
}

/**
 * Build a dedicated lightweight fixture plugin (`example.loop-guard` v1.0.0,
 * Expert `loop-auditor`) designed specifically for exhaustive round-defense
 * E2E verification:
 * - Plugin-controlled moderate revisions (e.g., 10 consecutive rounds, zero premature host cap)
 * - Real 256-round soft guard (`revision_loop_guard`): `continue`, `stop`, 512 double-threshold, & restart interruption
 * - Mid-loop Abort & Steer cancellation
 * - Multi-round `planDraft` revision defense & `planDraft` blocked verdict
 * - Same-digest dedup across sequential checks (`check-primary` -> `check-secondary` confirmation)
 */
export function createLoopDefensePluginFixture(targetDir) {
  mkdirSync(join(targetDir, "experts"), { recursive: true });
  writeFileSync(
    join(targetDir, "main.js"),
    `module.exports = { activate() {}, deactivate() {} };\n`,
  );
  writeFileSync(
    join(targetDir, "experts", "loop-auditor.mjs"),
    `const MILESTONES = new Set([0, 1, 2, 3, 5, 10, 50, 100, 200, 255, 256, 257, 300, 400, 511, 512]);

export default {
  async onActivate(ctx) {
    const n = Number((await ctx.state.get("activations")) ?? 0) + 1;
    await ctx.state.set("activations", n);
  },
  tools: {
    async loop_probe(args, ctx) {
      const tag = String(args?.tag ?? "probe");
      await ctx.state.set("lastProbe", tag);
      return { ok: true, tag, expert: "loop-auditor" };
    },
  },
  checks: {
    async "plan-loop-check"(input, ctx) {
      const md = String(input.candidate?.planMarkdown ?? "");
      if (md.includes("PLAN-BLOCK-NOW")) {
        await ctx.state.set("lastPlanDecision", "blocked");
        return { action: "blocked", reason: "plan_policy_violation", details: "Blocked by plan-loop-check." };
      }
      const match = md.match(/NEED-PLAN-STAGE:(\\d+)/);
      const requiredStage = match ? Number(match[1]) : 1;
      const stageMatch = md.match(/PLAN-STAGE:(\\d+)/);
      const currentStage = stageMatch ? Number(stageMatch[1]) : 0;
      if (currentStage < requiredStage) {
        await ctx.state.set("lastPlanRevisionCount", input.revisionCount + 1);
        return {
          action: "revise",
          reason: "plan_stage_" + (currentStage + 1) + "_required",
          message: "Advance plan draft to PLAN-STAGE:" + (currentStage + 1) + " of " + requiredStage + ".",
        };
      }
      await ctx.state.set("lastPlanDecision", "accept");
      return { action: "accept", summary: "Plan reached required stage " + requiredStage };
    },

    async "check-primary"(input, ctx) {
      const txt = String(input.candidate?.assistantText ?? "");
      if (txt.includes("DEDUP-CONFIRM")) {
        const prev = Number((await ctx.state.get("primaryDedupRuns")) ?? 0);
        await ctx.state.set("primaryDedupRuns", prev + 1);
        return { action: "accept", summary: "primary accepted" };
      }
      if (txt.includes("LOOP-PASS") || txt.includes("STEER-FIX-NOW")) {
        await ctx.state.set("lastAcceptedTurn", {
          turnId: input.turnId,
          revisionCount: input.revisionCount,
          historyLen: Array.isArray(input.history) ? input.history.length : 0,
        });
        return { action: "accept", summary: "accepted after " + input.revisionCount + " revisions" };
      }
      const delayMatch = txt.match(/LOOP-DELAY:(\\d+)/);
      if (delayMatch) {
        const ms = Number(delayMatch[1]);
        await ctx.state.set("lastDelayedRevision", input.revisionCount);
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, ms);
          if (ctx.signal?.aborted) {
            clearTimeout(timer);
            resolve();
            return;
          }
          ctx.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        if (ctx.signal?.aborted) {
          await ctx.state.set("loopCheckAbortedAt", input.revisionCount);
          throw new Error("loop check cancelled by signal");
        }
      }
      const targetMatch = txt.match(/LOOP-TARGET:(\\d+)/);
      const target = targetMatch ? Number(targetMatch[1]) : 0;
      if (MILESTONES.has(input.revisionCount) || input.revisionCount + 1 === target) {
        await ctx.state.set("lastSeenRevision", {
          turnId: input.turnId,
          revisionCount: input.revisionCount,
          target,
        });
      }
      if (target > 0 && input.revisionCount < target) {
        return {
          action: "revise",
          reason: "loop_round_" + (input.revisionCount + 1),
          message: "Loop defense revision #" + (input.revisionCount + 1) + "/" + target + ". Update attempt counter.",
        };
      }
      return { action: "accept" };
    },

    async "check-secondary"(input, ctx) {
      const txt = String(input.candidate?.assistantText ?? "");
      if (!txt.includes("DEDUP-CONFIRM")) {
        return { action: "accept" };
      }
      const prev = Number((await ctx.state.get("secondaryDedupRuns")) ?? 0);
      await ctx.state.set("secondaryDedupRuns", prev + 1);
      if (!input.confirmationReply) {
        return {
          action: "requestConfirmation",
          confirmation: {
            title: "Secondary Dedup Check",
            summary: "Confirm secondary check without re-running primary check on identical digest.",
            actions: [
              { id: "approve_secondary", label: "Approve Secondary", variant: "primary" },
            ],
          },
        };
      }
      return { action: "accept", summary: "secondary confirmed" };
    },
  },
};\n`,
  );

  writeFileSync(
    join(targetDir, "manifest.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        id: "example.loop-guard",
        name: "Example Loop Defense Expert",
        version: "1.0.0",
        description: "Fixture plugin exercising 256-round soft guard, multi-round planDraft, and digest dedup",
        author: "PI-Desktop",
        main: "main.js",
        permissions: ["agent.expert"],
        engines: { piDesktop: ">=0.25.0-beta.5" },
        activationEvents: ["onStartup"],
        contributes: {
          experts: [
            {
              id: "loop-auditor",
              label: "Loop Auditor",
              description: "Round-defense verification expert",
              latest: "1.0.0",
              versions: {
                "1.0.0": {
                  entry: "experts/loop-auditor.mjs",
                  prompt: "You are Loop Auditor v1.0.0.",
                  baseModes: { allowed: ["agent", "ptc"], preferred: "agent" },
                  privateTools: [
                    {
                      name: "loop_probe",
                      description: "Record loop defense probe",
                      risk: "low",
                      schema: { type: "object", properties: { tag: { type: "string" } } },
                    },
                  ],
                  roles: { main: { tools: ["loop_probe"], skills: [] } },
                  checks: [
                    { id: "check-primary", appliesTo: ["delivery"], required: true, timeoutMs: 30000 },
                    { id: "check-secondary", appliesTo: ["delivery"], required: true, timeoutMs: 30000 },
                    { id: "plan-loop-check", appliesTo: ["planDraft"], required: true, timeoutMs: 15000 },
                  ],
                },
              },
            },
          ],
        },
      },
      null,
      2,
    ),
  );
  return targetDir;
}

/**
 * Build a comprehensive 8-session Schema v40 SQLite database covering ALL legacy
 * active AND historical closed states:
 * - `legacy-plan-pending` (`plan_approvals.status='pending'`)
 * - `legacy-plan-exec-queued` (`plan_approvals.status='approved', execution_state='queued'`)
 * - `legacy-plan-exec-running` (`plan_approvals.status='approved', execution_state='running'`)
 * - `legacy-goal-paused` (`session_goal_state.status='paused'`, `next_due_at` set, `turn_queue.start_goal=1`)
 * - `legacy-goal-achieved` (`session_goal_state.status='achieved'` — closed history MUST remain `achieved`!)
 * - `legacy-custom-waiting` (`mode='custom-review'`, open `mode_runs.state='waiting'` + closed `mode_runs.state='finished'` — `finished` MUST remain `finished`!)
 * - `legacy-ptc-custom` (`mode='ptc'`, `mode_snapshot_hash='snap-ptc-legacy'`)
 * - `legacy-ptc-pure` (`mode='ptc'`, `mode_snapshot_hash=NULL` — preserves `base_mode='ptc'`)
 */
export async function seedComprehensiveV40Fixture({
  hostBin,
  dataDir,
  homeDir,
  isolatedEnv,
  stubUrl,
  workspaceAlpha,
  workspaceBeta,
  pluginDirs = [],
}) {
  const host = new Host(hostBin, dataDir, { env: isolatedEnv() });
  let providerId = "";
  await host.start();
  try {
    const created = await host.call("providers.create", {
      name: "E2E Stub",
      type: "openai_compatible",
      baseUrl: `${stubUrl}/v1`,
      apiStyle: "chat_completions",
      authKind: "api_key",
      secretValue: "sk-experts-e2e",
      models: [{ id: "stub-model", contextWindow: 128000, maxTokens: 8192, thinkingLevels: ["off"] }],
      defaultModelId: "stub-model",
    });
    providerId = created.provider?.id ?? created.id;
    await host.call("settings.set", {
      defaultProviderId: providerId,
      defaultModelId: "stub-model",
      defaultMode: "agent",
      defaultPermissionMode: "auto",
      onboardingCompleted: true,
      codemodeEnabled: false,
      language: "en",
    });
    await host.call("workspace.set", { path: realpathSync(workspaceAlpha) });
    await host.call("workspace.set", { path: realpathSync(workspaceBeta) });
    for (const pdir of pluginDirs) {
      await host.call("plugins.loadDev", { path: pdir });
    }
  } finally {
    await host.stop();
  }

  const dbPath = join(dataDir, "pi.sqlite");
  const realAlpha = realpathSync(workspaceAlpha);
  const realBeta = realpathSync(workspaceBeta);
  const projects = sqliteJson(dbPath, "SELECT id, path FROM projects;");
  const alphaProjectId =
    projects.find((p) => canonicalWorkspacePath(p.path) === canonicalWorkspacePath(realAlpha))?.id ?? null;
  const betaProjectId =
    projects.find((p) => canonicalWorkspacePath(p.path) === canonicalWorkspacePath(realBeta))?.id ?? null;

  const esc = (v) => (v == null ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);
  const appSettingsRow = sqliteJson(dbPath, "SELECT value_json FROM kv WHERE ns='app' AND key='app';");
  const appSettings = appSettingsRow[0]?.value_json ? JSON.parse(appSettingsRow[0].value_json) : {};
  appSettings.defaultMode = "goal";

  const sql = `
    PRAGMA trusted_schema = ON;
    PRAGMA journal_mode = DELETE;
    DROP TABLE IF EXISTS expert_confirmations;
    DROP INDEX IF EXISTS idx_sessions_active_task;
    ALTER TABLE sessions DROP COLUMN epoch;
    ALTER TABLE sessions DROP COLUMN base_mode;
    ALTER TABLE sessions DROP COLUMN expert_plugin_id;
    ALTER TABLE sessions DROP COLUMN expert_id;
    ALTER TABLE sessions DROP COLUMN expert_bound_version;
    ALTER TABLE sessions DROP COLUMN task_kind;
    ALTER TABLE sessions DROP COLUMN task_phase;
    ALTER TABLE sessions DROP COLUMN plan_file_path;

    INSERT INTO mode_snapshots(hash, json, created_at)
    VALUES
      ('snap-review-1', '{"id":"custom-review","name":"Custom Review","source":"user"}', '2026-12-01T00:00:00.000Z'),
      ('snap-ptc-legacy', '{"id":"ptc","name":"Legacy PTC Bundle","source":"user"}', '2026-12-01T00:00:00.000Z');

    INSERT INTO sessions(id, title, project_id, mode, mode_snapshot_hash, thinking_level, permission_mode, pinned, last_seq, created_at, updated_at)
    VALUES
      ('legacy-plan-pending', 'Legacy Plan Pending', ${esc(alphaProjectId)}, 'plan', NULL, 'off', 'auto', 0, 2, 1700000001000, 1700000001000),
      ('legacy-plan-exec-queued', 'Legacy Plan Exec Queued', ${esc(alphaProjectId)}, 'agent', NULL, 'off', 'auto', 0, 2, 1700000002000, 1700000002000),
      ('legacy-plan-exec-running', 'Legacy Plan Exec Running', ${esc(alphaProjectId)}, 'agent', NULL, 'off', 'auto', 0, 2, 1700000003000, 1700000003000),
      ('legacy-goal-paused', 'Legacy Goal Paused', ${esc(alphaProjectId)}, 'goal', NULL, 'off', 'auto', 0, 2, 1700000004000, 1700000004000),
      ('legacy-goal-achieved', 'Legacy Goal Achieved', ${esc(betaProjectId)}, 'agent', NULL, 'off', 'auto', 0, 2, 1700000005000, 1700000005000),
      ('legacy-custom-waiting', 'Legacy Custom Waiting', ${esc(betaProjectId)}, 'custom-review', 'snap-review-1', 'off', 'auto', 0, 2, 1700000006000, 1700000006000),
      ('legacy-ptc-custom', 'Legacy Custom PTC', ${esc(betaProjectId)}, 'ptc', 'snap-ptc-legacy', 'off', 'auto', 0, 2, 1700000007000, 1700000007000),
      ('legacy-ptc-pure', 'Legacy Pure Builtin PTC', ${esc(alphaProjectId)}, 'ptc', NULL, 'off', 'auto', 0, 2, 1700000008000, 1700000008000);

    INSERT INTO messages(id, session_id, seq, role, text, created_at)
    VALUES
      ('m-legacy-plan-pending-u1', 'legacy-plan-pending', 0, 'user', 'Initial v40 plan request', 1700000001100),
      ('m-legacy-plan-pending-a1', 'legacy-plan-pending', 1, 'assistant', 'Historical v40 plan pending reply.', 1700000001200),
      ('m-legacy-plan-exec-queued-u1', 'legacy-plan-exec-queued', 0, 'user', 'Queued plan execution prompt', 1700000002100),
      ('m-legacy-plan-exec-queued-a1', 'legacy-plan-exec-queued', 1, 'assistant', 'Historical queued plan reply.', 1700000002200),
      ('m-legacy-plan-exec-running-u1', 'legacy-plan-exec-running', 0, 'user', 'Running plan execution prompt', 1700000003100),
      ('m-legacy-plan-exec-running-a1', 'legacy-plan-exec-running', 1, 'assistant', 'Historical running plan reply.', 1700000003200),
      ('m-legacy-goal-paused-u1', 'legacy-goal-paused', 0, 'user', 'Paused goal prompt', 1700000004100),
      ('m-legacy-goal-paused-a1', 'legacy-goal-paused', 1, 'assistant', 'Historical paused goal reply.', 1700000004200),
      ('m-legacy-goal-achieved-u1', 'legacy-goal-achieved', 0, 'user', 'Completed goal prompt', 1700000005100),
      ('m-legacy-goal-achieved-a1', 'legacy-goal-achieved', 1, 'assistant', 'Historical achieved goal reply.', 1700000005200),
      ('m-legacy-custom-waiting-u1', 'legacy-custom-waiting', 0, 'user', 'Custom review prompt', 1700000006100),
      ('m-legacy-custom-waiting-a1', 'legacy-custom-waiting', 1, 'assistant', 'Historical custom review reply.', 1700000006200),
      ('m-legacy-ptc-custom-u1', 'legacy-ptc-custom', 0, 'user', 'Custom PTC bundle prompt', 1700000007100),
      ('m-legacy-ptc-custom-a1', 'legacy-ptc-custom', 1, 'assistant', 'Historical custom PTC reply.', 1700000007200),
      ('m-legacy-ptc-pure-u1', 'legacy-ptc-pure', 0, 'user', 'Pure PTC prompt', 1700000008100),
      ('m-legacy-ptc-pure-a1', 'legacy-ptc-pure', 1, 'assistant', 'Historical pure PTC reply.', 1700000008200);

    INSERT INTO plan_approvals(request_id, session_id, turn_id, tool_call_id, kind, plan_json, title, question, status, action, created_at, updated_at, expires_at, resolved_at, version, execution_id, execution_state)
    VALUES
      ('cpa-pending', 'legacy-plan-pending', 't-c1', 'tc-c1', 'plan', '# Old Pending Plan', 'Pending Plan', 'Approve?', 'pending', NULL, 1700000001300, 1700000001300, 9999999999999, NULL, 1, NULL, NULL),
      ('cpa-queued', 'legacy-plan-exec-queued', 't-c2', 'tc-c2', 'plan', '# Old Queued Plan', 'Queued Plan', 'Approve?', 'approved', 'approve', 1700000002300, 1700000002300, 9999999999999, 1700000002400, 2, 'exec-queued-1', 'queued'),
      ('cpa-running', 'legacy-plan-exec-running', 't-c3', 'tc-c3', 'plan', '# Old Running Plan', 'Running Plan', 'Approve?', 'approved', 'approve', 1700000003300, 1700000003300, 9999999999999, 1700000003400, 2, 'exec-running-1', 'running');

    INSERT INTO mode_runs(id, session_id, mode_id, snapshot_hash, input, stage_id, state, wait_reason, artifact_paths, created_at, updated_at, finished_at)
    VALUES
      ('cmr-finished', 'legacy-custom-waiting', 'custom-review', 'snap-review-1', 'Old completed review', 'done', 'finished', NULL, '{}', 1700000006000, 1700000006050, 1700000006050),
      ('cmr-waiting', 'legacy-custom-waiting', 'custom-review', 'snap-review-1', 'Active waiting review', 'audit', 'waiting', 'approval', '{}', 1700000006100, 1700000006200, NULL);

    INSERT INTO session_goal_state(session_id, objective, status, revision, next_due_at, created_at, updated_at)
    VALUES
      ('legacy-goal-paused', 'Legacy paused goal', 'paused', 2, 9999999999999, 1700000004100, 1700000004200),
      ('legacy-goal-achieved', 'Already completed goal', 'achieved', 4, NULL, 1700000005100, 1700000005200);

    INSERT INTO turn_queue(id, session_id, principal, input_hash, content, permission_mode, position, start_goal, created_at)
    VALUES
      ('ctq-goal', 'legacy-goal-paused', 'desktop', 'hash-g', 'Legacy start goal', 'auto', 0, 1, 1700000004500),
      ('ctq-normal', 'legacy-plan-pending', 'desktop', 'hash-n', 'Normal queued item', 'auto', 0, 0, 1700000001500);

    UPDATE kv SET value_json = ${esc(JSON.stringify(appSettings))} WHERE ns = 'app' AND key = 'app';
    PRAGMA user_version = 40;
  `;
  sqliteExec(dbPath, sql);

  const sessionsDir = join(dataDir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const transcripts = [
    ["legacy-plan-pending", "Legacy Plan Pending", "Initial v40 plan request", "Historical v40 plan pending reply."],
    ["legacy-plan-exec-queued", "Legacy Plan Exec Queued", "Queued plan execution prompt", "Historical queued plan reply."],
    ["legacy-plan-exec-running", "Legacy Plan Exec Running", "Running plan execution prompt", "Historical running plan reply."],
    ["legacy-goal-paused", "Legacy Goal Paused", "Paused goal prompt", "Historical paused goal reply."],
    ["legacy-goal-achieved", "Legacy Goal Achieved", "Completed goal prompt", "Historical achieved goal reply."],
    ["legacy-custom-waiting", "Legacy Custom Waiting", "Custom review prompt", "Historical custom review reply."],
    ["legacy-ptc-custom", "Legacy Custom PTC", "Custom PTC bundle prompt", "Historical custom PTC reply."],
    ["legacy-ptc-pure", "Legacy Pure Builtin PTC", "Pure PTC prompt", "Historical pure PTC reply."],
  ];
  for (const [id, title, u, a] of transcripts) {
    const lines = [
      JSON.stringify({ type: "session", schema: 2, sessionId: id, title, createdAt: "2026-12-01T00:00:00.000Z" }),
      JSON.stringify({ type: "message", id: `m-${id}-u1`, role: "user", blocks: [{ type: "text", text: u }], createdAt: "2026-12-01T00:00:01.000Z" }),
      JSON.stringify({ type: "message", id: `m-${id}-a1`, role: "assistant", blocks: [{ type: "text", text: a }], createdAt: "2026-12-01T00:00:02.000Z" }),
    ];
    writeFileSync(join(sessionsDir, `${id}.jsonl`), `${lines.join("\n")}\n`);
  }

  const legacyCustomDir = join(homeDir, ".pi", "modes", "custom-review");
  mkdirSync(legacyCustomDir, { recursive: true });
  writeFileSync(
    join(legacyCustomDir, "mode.md"),
    `---\nname: custom-review\ndescription: Retired v40 custom mode\n---\nRETIRED-CUSTOM-MODE-PROMPT\n`,
  );

  return { dbPath, alphaProjectId, betaProjectId, providerId, modelId: "stub-model" };
}
