#!/usr/bin/env node
/**
 * Launch an isolated hands-on test preview of PI-Desktop with:
 * - Built-in Session Expert plugins loaded directly from `apps/desktop/resources/plugins/`:
 *     1. `pi.expert-rust-auditor` (`Rust Reviewer` v1.0.0 + v2.0.0 [PTC], `Cargo Release` v1.0.0)
 *     2. `pi.expert-release-guard` (`Release Checklist` v1.2.0 [Agent-only])
 *     3. `pi.expert-cn-studio` (`安全审计专家` v1.0.0 [6-char clamp], `代码助手` v1.0.0 [4-char])
 * - Isolated data directory (`/tmp/pi-desktop-experts-preview/`) so personal app data is untouched
 * - Two realistic pre-seeded workspaces (`alpha-rust-service`, `beta-web-console`)
 * - Genuine v40->v41 migrated historical sessions + pre-seeded Expert / Plan / Goal sessions
 * - Persistent interactive local OpenAI-compatible mock model (`Demo Stub` / `demo-model`)
 *   so every interactive flow (Chat, Plan SubmitPlan, Goal, Expert confirmation, PTC scan) works
 *   immediately out of the box without requiring an API key.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { assertDesktopBuild, repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import {
  seedRichWorkspaces,
  sqliteExec,
  sqliteJson,
  startConfigurableStub,
} from "./e2e/session-experts-fixtures.mjs";

const SENTINEL_FILE = ".pi-experts-preview-sentinel";

function resolvePreviewRoot() {
  const safeTmpRoot = realpathSync(tmpdir());
  const dirFlagIdx = process.argv.indexOf("--dir");
  if (dirFlagIdx !== -1 && process.argv[dirFlagIdx + 1]) {
    const requested = resolve(process.argv[dirFlagIdx + 1]);
    const rel = relative(safeTmpRoot, requested);
    if (!rel || rel.startsWith("..") || rel.includes("\0")) {
      throw new Error(`--dir must live inside ${safeTmpRoot}: ${requested}`);
    }
    return { previewRoot: requested, explicit: true };
  }
  const unique = mkdtempSync(join(safeTmpRoot, "pi-desktop-experts-preview-"));
  writeFileSync(join(unique, SENTINEL_FILE), `pid=${process.pid}\n`);
  return { previewRoot: unique, explicit: false };
}

const { previewRoot: PREVIEW_ROOT, explicit: EXPLICIT_PREVIEW_DIR } = resolvePreviewRoot();
const RESET = process.argv.includes("--reset") || !existsSync(join(PREVIEW_ROOT, "data", "pi.sqlite"));

function buildInteractiveDecider() {
  return (info) => {
    const prompt = info.allUserTexts[info.allUserTexts.length - 1] ?? info.prompt ?? "";
    const lower = prompt.toLowerCase();
    const isRustV2 = info.systemPrompt.includes("Rust Reviewer") || info.systemPrompt.includes("v2_strict_scan");
    const isRustV1 = info.systemPrompt.includes("v1_legacy_scan");
    const isReleaseGuard = info.systemPrompt.includes("check_changelog") || info.systemPrompt.includes("Release Checklist");
    const isPtc = info.directTools.includes("codemode");
    const hasPlanTool = info.directTools.includes("SubmitPlan");
    const alreadySubmittedPlan = info.calledNames.includes("SubmitPlan");

    // 1. Plan mode active -> call real SubmitPlan so PlanApprovalBar renders live!
    if (hasPlanTool && !alreadySubmittedPlan) {
      return {
        call: "SubmitPlan",
        args: {
          title: prompt.slice(0, 36).trim() || "示例执行计划",
          question: "请确认是否按此计划执行？（可直接编辑 .pi/plan/*.md 或驳回修改）",
          markdown: [
            `# ${prompt.slice(0, 48).trim() || "示例执行计划"}`,
            "",
            "## 执行步骤",
            "1. 检查工作区相关源码与边界条件。",
            "2. 按最小改动实施重构并保留向后兼容。",
            "3. 运行单元测试与实机验证。",
            "",
            "## Rollback",
            "若验证不通过，回滚本次变更提交并恢复原有配置。",
            "",
          ].join("\n"),
        },
      };
    }

    // 2. Trigger declarative Expert confirmation card on Rust Reviewer v2 when user mentions 确认 / confirm!
    if (isRustV2 && (prompt.includes("确认") || lower.includes("confirm"))) {
      if (info.revisionCount > 0) {
        return {
          text: `已根据你的确认/修改意见完成安全改写（第 ${info.revisionCount} 次同轮修正，无伪造用户消息）。\n\nV2-VERIFIED`,
        };
      }
      return {
        text: "检测到 `src/ffi.rs` 存在裸指针 `unsafe` 块，候选方案申请保留豁免，请确认是否放行。\n\nNEEDS-CONFIRM",
      };
    }

    // 3. Trigger PTC QuickJS private tool scan when user mentions 扫描 / scan on Rust Reviewer v2!
    if (isRustV2 && isPtc && (prompt.includes("扫描") || lower.includes("scan")) && !info.calledNames.includes("codemode")) {
      return {
        call: "codemode",
        args: {
          code: `const res = await tools.expert_pi_expert_rust_auditor_rust_reviewer_v2_strict_scan({ target: "src/lib.rs" });
return JSON.stringify(res);`,
        },
      };
    }

    // 4. Trigger Release Guard blocked check when user mentions 阻断 / block!
    if (isReleaseGuard && (prompt.includes("阻断") || lower.includes("block"))) {
      return { text: "检测到未通过发布门禁的紧急操作。BLOCK-RELEASE" };
    }

    // 5. Normal interactive replies respecting each Expert's pre-completion check markers!
    const modeTag = isPtc ? "PTC" : "Agent";
    if (isRustV2) {
      if (info.revisionCount === 0 && (prompt.includes("修正") || lower.includes("revise"))) {
        return { text: "首轮初稿：已完成初步检查（故意缺少验签标记以触发 beforeTurnFinish 自动修正）。" };
      }
      return {
        text: `【Rust Reviewer v2.0.0 · ${modeTag}】已收到请求：「${prompt}」\n\n- 已校验上下文与当前任务槽状态\n- 如需体验业务确认卡片，请发送包含「确认」的消息\n- 如需体验 PTC 沙箱私有工具，请发送包含「扫描」的消息\n\nV2-VERIFIED`,
      };
    }
    if (isRustV1) {
      return {
        text: `【Rust Reviewer v1.0.0 历史版本 · Agent】已收到请求：「${prompt}」\n\n历史会话继续使用 v1.0.0 引擎，不受 v2.0.0 共存影响。\n\nV1-LEGACY-OK`,
      };
    }
    if (isReleaseGuard) {
      return {
        text: `【Release Checklist v1.2.0 · 仅 Agent】已收到请求：「${prompt}」\n\n发布清单核对通过。如需体验检查阻断，请发送包含「阻断」的消息。\n\nRELEASE-OK`,
      };
    }
    return {
      text: `【测试模型回复 · ${modeTag}】已收到：「${prompt}」\n\n提示：\n- 输入 \`/plan 你的任务\` 或点击左下角 \`+\` → 规划，即可弹出计划审批卡片\n- 输入 \`/goal 你的目标\` 或点击左下角 \`+\` → 目标，即可启动 256 轮默认预算的持续工作栏\n- 点击左下角 \`+\` → 召唤专家，可附加内置专家并在权限右侧查看头像/5字截断与 hover \`×\` 移除`,
    };
  };
}

function seedPreviewSessions(dataDir, alphaDir, betaDir, providerId, modelId) {
  const dbPath = join(dataDir, "pi.sqlite");
  const realAlpha = realpathSync(alphaDir);
  const realBeta = realpathSync(betaDir);
  const projects = sqliteJson(dbPath, "SELECT id, path FROM projects;");
  const alphaId = projects.find((p) => p.path === realAlpha)?.id ?? null;
  const betaId = projects.find((p) => p.path === realBeta)?.id ?? null;
  const esc = (v) => (v == null ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);
  const now = Date.now();

  // First downgrade to v40 with 2 legacy sessions so the first real boot performs a genuine v40 -> v41 migration + backup!
  const appRow = sqliteJson(dbPath, "SELECT value_json FROM kv WHERE ns='app' AND key='app';");
  const settings = appRow[0]?.value_json ? JSON.parse(appRow[0].value_json) : {};
  settings.defaultMode = "plan";

  sqliteExec(
    dbPath,
    `
    PRAGMA trusted_schema = ON;
    PRAGMA journal_mode = DELETE;
    DROP TABLE IF EXISTS expert_confirmations;
    ALTER TABLE sessions DROP COLUMN epoch;
    ALTER TABLE sessions DROP COLUMN base_mode;
    ALTER TABLE sessions DROP COLUMN expert_plugin_id;
    ALTER TABLE sessions DROP COLUMN expert_id;
    ALTER TABLE sessions DROP COLUMN expert_bound_version;
    ALTER TABLE sessions DROP COLUMN task_kind;
    ALTER TABLE sessions DROP COLUMN task_phase;
    ALTER TABLE sessions DROP COLUMN plan_file_path;

    INSERT INTO sessions(id, title, project_id, provider_id, model_id, mode, thinking_level, permission_mode, pinned, last_seq, created_at, updated_at)
    VALUES
      ('preview-legacy-plan', '[v40迁移] 历史 Plan 会话（已归档）', ${esc(alphaId)}, ${esc(providerId)}, ${esc(modelId)}, 'plan', 'off', 'auto', 0, 2, ${now - 600_000}, ${now - 600_000}),
      ('preview-legacy-ptc', '[v40迁移] 历史纯 PTC 会话', ${esc(betaId)}, ${esc(providerId)}, ${esc(modelId)}, 'ptc', 'off', 'auto', 0, 2, ${now - 500_000}, ${now - 500_000});

    INSERT INTO messages(id, session_id, seq, role, text, created_at)
    VALUES
      ('pm-leg-1u', 'preview-legacy-plan', 0, 'user', '这是旧版本（Schema v40）里的历史 Plan 对话，升级后对话完整保留。', ${now - 599_000}),
      ('pm-leg-1a', 'preview-legacy-plan', 1, 'assistant', '旧版待审批计划已自动归档为 EPOCH_MIGRATED，可继续正常对话，且不再允许事后绑定专家。', ${now - 598_000}),
      ('pm-leg-2u', 'preview-legacy-ptc', 0, 'user', '这是旧版本（Schema v40）里的纯 PTC 会话。', ${now - 499_000}),
      ('pm-leg-2a', 'preview-legacy-ptc', 1, 'assistant', '迁移到 Epoch 2 后已完整保留 PTC 基础模式。', ${now - 498_000});

    INSERT INTO plan_approvals(request_id, session_id, turn_id, tool_call_id, kind, plan_json, title, question, status, created_at, updated_at, expires_at, version)
    VALUES
      ('pa-legacy-demo', 'preview-legacy-plan', 't-leg-1', 'tc-leg-1', 'plan', '# Legacy v40 Plan', '旧版待审批计划', '确认执行？', 'pending', ${now - 597_000}, ${now - 597_000}, ${now + 9_000_000}, 1);

    UPDATE kv SET value_json = ${esc(JSON.stringify(settings))} WHERE ns = 'app' AND key = 'app';
    PRAGMA user_version = 40;
    `,
  );

  // Write matching v2 JSONL transcripts for the 2 legacy sessions.
  const sessionsDir = join(dataDir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const writeJsonl = (sid, title, pairs) => {
    const lines = [
      JSON.stringify({ type: "session", schema: 2, sessionId: sid, title, createdAt: new Date(now - 600_000).toISOString() }),
      ...pairs.map((m, idx) =>
        JSON.stringify({
          type: "message",
          id: m.id,
          role: m.role,
          blocks: [{ type: "text", text: m.text }],
          createdAt: new Date(now - 590_000 + idx * 1000).toISOString(),
        }),
      ),
    ];
    writeFileSync(join(sessionsDir, `${sid}.jsonl`), `${lines.join("\n")}\n`);
  };
  writeJsonl("preview-legacy-plan", "[v40迁移] 历史 Plan 会话（已归档）", [
    { id: "pm-leg-1u", role: "user", text: "这是旧版本（Schema v40）里的历史 Plan 对话，升级后对话完整保留。" },
    { id: "pm-leg-1a", role: "assistant", text: "旧版待审批计划已自动归档为 EPOCH_MIGRATED，可继续正常对话，且不再允许事后绑定专家。" },
  ]);
  writeJsonl("preview-legacy-ptc", "[v40迁移] 历史纯 PTC 会话", [
    { id: "pm-leg-2u", role: "user", text: "这是旧版本（Schema v40）里的纯 PTC 会话。" },
    { id: "pm-leg-2a", role: "assistant", text: "迁移到 Epoch 2 后已完整保留 PTC 基础模式。" },
  ]);

  return { alphaId, betaId, writeJsonl };
}

async function seedEpoch2DemoSessions(host, dataDir, alphaDir, betaDir, providerId, modelId, writeJsonl) {
  const dbPath = join(dataDir, "pi.sqlite");
  const realAlpha = realpathSync(alphaDir);
  const realBeta = realpathSync(betaDir);

  // 1. Rust Reviewer v2.0.0 (PTC) locked session with pre-seeded ctx.state
  const sV2 = await host.call("session.create", {
    title: "[专家v2·PTC] Rust 安全审查",
    mode: "ptc",
    providerId,
    modelId,
    permissionMode: "auto",
    projectPath: realAlpha,
    expert: { pluginId: "pi.expert-rust-auditor", expertId: "rust-reviewer", boundVersion: "2.0.0" },
  });
  const sidV2 = sV2.session.id;
  const v2StateDir = join(dataDir, "sessions", sidV2, "expert-state");
  mkdirSync(v2StateDir, { recursive: true });
  writeFileSync(
    join(v2StateDir, "kv.json"),
    JSON.stringify({ activeEngine: "rust-reviewer@2.0.0", scanCount: 2, lastEngine: "v2-strict" }, null, 2),
  );
  writeJsonl(sidV2, "[专家v2·PTC] Rust 安全审查", [
    { id: "pm-v2-u1", role: "user", text: "请用 PTC 模式检查 src/ffi.rs 的安全边界。" },
    { id: "pm-v2-a1", role: "assistant", text: "已完成 v2 严格扫描。你可以在这里发送「确认」触发专家业务确认卡片，或发送「扫描」触发 PTC 私有工具。V2-VERIFIED" },
  ]);
  sqliteExec(
    dbPath,
    `PRAGMA trusted_schema = ON;
     INSERT INTO messages(id, session_id, seq, role, text, created_at) VALUES
      ('pm-v2-u1', '${sidV2}', 0, 'user', '请用 PTC 模式检查 src/ffi.rs 的安全边界。', ${Date.now() - 400_000}),
      ('pm-v2-a1', '${sidV2}', 1, 'assistant', '已完成 v2 严格扫描。V2-VERIFIED', ${Date.now() - 399_000});
     UPDATE sessions SET last_seq = 2 WHERE id = '${sidV2}';`,
  );

  // 2. Historical Rust Reviewer v1.0.0 (Agent-only) coexisting session
  const sV1 = await host.call("session.create", {
    title: "[专家v1·共存] Rust 旧版审计",
    mode: "agent",
    providerId,
    modelId,
    permissionMode: "auto",
    projectPath: realAlpha,
    expert: { pluginId: "pi.expert-rust-auditor", expertId: "rust-reviewer", boundVersion: "1.0.0" },
  });
  const sidV1 = sV1.session.id;
  writeJsonl(sidV1, "[专家v1·共存] Rust 旧版审计", [
    { id: "pm-v1-u1", role: "user", text: "检查历史版本 v1.0.0 共存行为。" },
    { id: "pm-v1-a1", role: "assistant", text: "当前会话绑定 Rust Reviewer v1.0.0（仅支持 Agent，尝试切 PTC 会被拦截），新建任务仅可选最新 v2.0.0。V1-LEGACY-OK" },
  ]);
  sqliteExec(
    dbPath,
    `PRAGMA trusted_schema = ON;
     INSERT INTO messages(id, session_id, seq, role, text, created_at) VALUES
      ('pm-v1-u1', '${sidV1}', 0, 'user', '检查历史版本 v1.0.0 共存行为。', ${Date.now() - 350_000}),
      ('pm-v1-a1', '${sidV1}', 1, 'assistant', '当前会话绑定 Rust Reviewer v1.0.0。V1-LEGACY-OK', ${Date.now() - 349_000});
     UPDATE sessions SET last_seq = 2 WHERE id = '${sidV1}';`,
  );

  // 3. 安全审计专家 (6-char name) + Active Goal (default 256 turns!)
  const sGoal = await host.call("session.create", {
    title: "[专家+Goal] 安全审计持续任务",
    mode: "agent",
    providerId,
    modelId,
    permissionMode: "auto",
    projectPath: realBeta,
    expert: { pluginId: "pi.expert-cn-studio", expertId: "cn-sec-auditor", boundVersion: "1.0.0" },
  });
  const sidGoal = sGoal.session.id;
  await host.call("task.startGoal", {
    sessionId: sidGoal,
    objective: "审计 beta-web-console 全部鉴权接口并修复弱 token 校验",
    acceptance: "所有接口通过安全单测，无弱校验残留",
  });
  writeJsonl(sidGoal, "[专家+Goal] 安全审计持续任务", [
    { id: "pm-g-u1", role: "user", text: "启动持续安全审计目标（默认 256 轮预算）。" },
    { id: "pm-g-a1", role: "assistant", text: "已进入持续工作（Goal）任务槽。重启后将自动暂停但继续占用任务槽；此时若在输入框用 `/plan` 发送会触发 TASK_SLOT_OCCUPIED 并保留草稿。" },
  ]);
  sqliteExec(
    dbPath,
    `PRAGMA trusted_schema = ON;
     INSERT INTO messages(id, session_id, seq, role, text, created_at) VALUES
      ('pm-g-u1', '${sidGoal}', 0, 'user', '启动持续安全审计目标。', ${Date.now() - 300_000}),
      ('pm-g-a1', '${sidGoal}', 1, 'assistant', '已进入持续工作（Goal）任务槽。', ${Date.now() - 299_000});
     UPDATE sessions SET last_seq = 2 WHERE id = '${sidGoal}';`,
  );

  // 4. Release Checklist (Agent-only) + Active Plan (writing) with mutable .pi/plan/*.md file
  const sPlan = await host.call("session.create", {
    title: "[专家+Plan] 发布检查规划中",
    mode: "agent",
    providerId,
    modelId,
    permissionMode: "auto",
    projectPath: realAlpha,
    expert: { pluginId: "pi.expert-release-guard", expertId: "release-checklist", boundVersion: "1.2.0" },
  });
  const sidPlan = sPlan.session.id;
  const planRel = ".pi/plan/release-readiness-demo.md";
  mkdirSync(join(realAlpha, ".pi", "plan"), { recursive: true });
  writeFileSync(
    join(realAlpha, planRel),
    "# 发布准备检查计划\n\n1. 校验 CHANGELOG.md 2.1.0 条目\n2. 运行全量回归测试\n\n## Rollback\n若发布校验失败则回滚 tag。\n",
  );
  await host.call("task.enterPlan", { sessionId: sidPlan, filePath: planRel });
  writeJsonl(sidPlan, "[专家+Plan] 发布检查规划中", [
    { id: "pm-p-u1", role: "user", text: "进入 Plan 阶段整理 2.1.0 发布计划。" },
    { id: "pm-p-a1", role: "assistant", text: "当前处于 Plan（writing）任务槽，计划文件位于 `.pi/plan/release-readiness-demo.md`。直接发送任意消息可触发 SubmitPlan 审批条；尝试 `/goal` 发送会提示任务槽被占用。" },
  ]);
  sqliteExec(
    dbPath,
    `PRAGMA trusted_schema = ON;
     INSERT INTO messages(id, session_id, seq, role, text, created_at) VALUES
      ('pm-p-u1', '${sidPlan}', 0, 'user', '进入 Plan 阶段整理 2.1.0 发布计划。', ${Date.now() - 250_000}),
      ('pm-p-a1', '${sidPlan}', 1, 'assistant', '当前处于 Plan（writing）任务槽。', ${Date.now() - 249_000});
     UPDATE sessions SET last_seq = 2 WHERE id = '${sidPlan}';`,
  );
}

async function main() {
  const root = repositoryRoot();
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

  if (RESET && EXPLICIT_PREVIEW_DIR && existsSync(PREVIEW_ROOT)) {
    if (!existsSync(join(PREVIEW_ROOT, SENTINEL_FILE))) {
      throw new Error(
        `Refusing to reset ${PREVIEW_ROOT}: missing ownership sentinel ${SENTINEL_FILE}`,
      );
    }
    rmSync(PREVIEW_ROOT, { recursive: true, force: true });
  }
  mkdirSync(PREVIEW_ROOT, { recursive: true });
  writeFileSync(join(PREVIEW_ROOT, SENTINEL_FILE), `pid=${process.pid}\n`);
  const dataDir = join(PREVIEW_ROOT, "data");
  const homeDir = join(PREVIEW_ROOT, "home");
  const profileDir = join(PREVIEW_ROOT, "profile");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });

  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_CACHE_HOME: join(homeDir, ".cache"),
    PI_DESKTOP_DATA_DIR: dataDir,
    PI_CODING_AGENT_DIR: join(homeDir, ".pi", "agent"),
    PI_DESKTOP_HOST_BIN: hostBin,
    PI_DESKTOP_BUILTIN_PLUGINS_DIR: join(root, "apps", "desktop", "resources", "plugins"),
    ELECTRON_RENDERER_URL: "",
  };
  delete env.ELECTRON_RUN_AS_NODE;

  // Start interactive local mock LLM stub so user can immediately chat out of the box!
  const stub = await startConfigurableStub(buildInteractiveDecider());
  console.log(`[preview] Interactive local stub LLM listening on ${stub.url}/v1`);

  const { alpha, beta } = seedRichWorkspaces(PREVIEW_ROOT);
  const realAlpha = realpathSync(alpha);
  const realBeta = realpathSync(beta);

  // Seed DB & run real v40->v41 migration + Epoch 2 demo sessions on fresh preview!
  if (RESET) {
    const host1 = new Host(hostBin, dataDir, { env, quiet: true });
    await host1.start();
    let providerId;
    try {
      const created = await host1.call("providers.create", {
        name: "内置演示模型 (Local Mock)",
        type: "openai_compatible",
        baseUrl: `${stub.url}/v1`,
        apiStyle: "chat_completions",
        authKind: "api_key",
        secretValue: "sk-preview-local-mock",
        models: [{ id: "demo-model", contextWindow: 128000, maxTokens: 8192, thinkingLevels: ["off"] }],
        defaultModelId: "demo-model",
      });
      providerId = created.provider?.id ?? created.id;
      await host1.call("settings.set", {
        defaultProviderId: providerId,
        defaultModelId: "demo-model",
        defaultMode: "agent",
        defaultPermissionMode: "auto",
        onboardingCompleted: true,
        codemodeEnabled: false,
        language: "zh-CN",
      });
      await host1.call("workspace.set", { path: realBeta });
      await host1.call("workspace.set", { path: realAlpha });
    } finally {
      await host1.stop();
    }

    // Downgrade to v40 with 2 legacy sessions so next Host open performs genuine v40 -> v41 migration + backup.
    const { writeJsonl } = seedPreviewSessions(dataDir, realAlpha, realBeta, providerId, "demo-model");

    // Re-open Host -> migrates v40 -> v41 (creating pi.sqlite.v40.bak!), then seed Epoch 2 Expert/Plan/Goal sessions.
    const host2 = new Host(hostBin, dataDir, { env, quiet: true });
    await host2.start();
    try {
      await seedEpoch2DemoSessions(host2, dataDir, realAlpha, realBeta, providerId, "demo-model", writeJsonl);
    } finally {
      await host2.stop();
    }
    console.log(`[preview] Seeded workspaces + v40->v41 migrated DB + 6 demo sessions at ${PREVIEW_ROOT}`);
  } else {
    // Update stub URL for existing preview DB on restart.
    const dbPath = join(dataDir, "pi.sqlite");
    const rows = sqliteJson(dbPath, "SELECT id, config_json FROM providers WHERE name LIKE '内置演示模型%';");
    if (rows[0]) {
      const cfg = JSON.parse(rows[0].config_json);
      cfg.baseUrl = `${stub.url}/v1`;
      sqliteExec(
        dbPath,
        `UPDATE providers SET config_json = '${JSON.stringify(cfg).replace(/'/g, "''")}' WHERE id = '${rows[0].id}';`,
      );
    }
  }

  console.log(`[preview] Launching real Electron window from ${root}/apps/desktop ...`);
  console.log(`[preview] Data Dir: ${dataDir}`);
  console.log(`[preview] Alpha Workspace: ${realAlpha}`);
  console.log(`[preview] Beta Workspace:  ${realBeta}`);

  const child = spawn(electronBinary, [`--user-data-dir=${profileDir}`, "."], {
    cwd: join(root, "apps", "desktop"),
    env,
    stdio: "inherit",
  });

  child.once("exit", async (code) => {
    console.log(`[preview] Electron exited with code ${code}; stopping stub server.`);
    await stub.close().catch(() => {});
    process.exit(code ?? 0);
  });

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      try { child.kill("SIGTERM"); } catch {}
    });
  }
}

main().catch((err) => {
  console.error("[preview fatal]", err);
  process.exit(1);
});
