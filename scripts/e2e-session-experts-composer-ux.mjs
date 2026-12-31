/**
 * Real-Machine E2E Suite G — Composer `+` Drop-Up Menu, Selected Expert Chip
 * (Position, Avatar+Name ≤5 Chars, Hover `×`, Small-Window Mode), Fixed Row-1
 * Col-1 `/plan` & `/goal` Chip (Zero Caret Shift & Backspace Deletion), and
 * Corrected New Session Draft Persistence/Sending.
 *
 * Runs against the real built Electron app + Rust host-core + local OpenAI
 * stub + 3 concurrent multi-version plugins (`example.rust-auditor`,
 * `example.release-guard`, `example.sec-ops`).
 */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  copyCompanionExamplePlugins,
  createChecker,
  createE2EHarness,
  createSecOpsPluginFixture,
  ipcInvoke,
  seedRichWorkspaces,
  selectSidebarSession,
  sleep,
  sqliteJson,
  startConfigurableStub,
} from "./e2e/session-experts-fixtures.mjs";

function normalizePath(p) {
  return String(p ?? "").trim().replace(/\\/g, "/").replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
}

async function dispatchKey(renderer, key, code, windowsVirtualKeyCode) {
  await renderer.cdp("Input.dispatchKeyEvent", {
    type: "keyDown",
    key,
    code,
    windowsVirtualKeyCode,
    nativeVirtualKeyCode: windowsVirtualKeyCode,
  });
  await renderer.cdp("Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code,
    windowsVirtualKeyCode,
    nativeVirtualKeyCode: windowsVirtualKeyCode,
  });
}

async function moveMouseTo(renderer, x, y) {
  await renderer.cdp("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    button: "none",
    clickCount: 0,
  });
}

async function composerTarget(renderer, selector) {
  return renderer.until(async (target) => {
    const element = document.querySelector(target);
    if (!element || element.matches(":disabled")) return null;
    const before = element.getBoundingClientRect();
    await new Promise(requestAnimationFrame);
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.left !== before.left || rect.top !== before.top ||
      rect.width !== before.width || rect.height !== before.height || element.matches(":disabled")) return null;
    const point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    return element.contains(document.elementFromPoint(point.x, point.y)) ? point : null;
  }, selector, `stable and unobstructed ${selector}`, 5_000);
}

async function hoverExpertChip(renderer, selector) {
  const point = await composerTarget(renderer, selector);
  await moveMouseTo(renderer, point.x, point.y);
  await renderer.until((target) => {
    const chip = document.querySelector(target);
    const card = document.querySelector('[data-testid="composer-expert-card"].is-open');
    return chip?.matches(":hover") && card && chip.getAttribute("aria-describedby") === card.id &&
      getComputedStyle(card).visibility === "visible" && Number(getComputedStyle(card).opacity) === 1;
  }, selector, `visible Expert card anchored to ${selector}`, 5_000);
}

async function setViewportWidth(renderer, width, height = 900) {
  await renderer.cdp("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(220);
}

/**
 * Place the DOM selection caret inside `.composer-input` at an exact logical
 * draft-string index (where each `.composer-chip` and `<br>` counts as 1).
 */
async function setComposerCaret(renderer, targetIndex) {
  const ok = await renderer.run((target) => {
    const el = document.querySelector(".composer-input");
    if (!el) return false;
    el.focus();
    const isChip = (n) => n.nodeType === 1 && n.classList.contains("composer-chip");
    const isTail = (n) => n.nodeType === 1 && n.tagName === "BR" && n.hasAttribute("data-composer-tail");
    let remaining = target;
    let point = null;
    const descend = (parent) => {
      const children = Array.from(parent.childNodes);
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (isTail(child)) {
          if (point === null && remaining <= 0) {
            point = { node: parent, offset: i };
            return true;
          }
          continue;
        }
        if (child.nodeType === 3) {
          const len = (child.nodeValue ?? "").length;
          if (point === null && remaining <= len) {
            point = { node: child, offset: remaining };
            return true;
          }
          remaining -= len;
        } else if (isChip(child) || (child.nodeType === 1 && child.tagName === "BR")) {
          if (point === null && remaining <= 1) {
            point = { node: parent, offset: remaining === 0 ? i : i + 1 };
            return true;
          }
          remaining -= 1;
        } else if (child.nodeType === 1 && descend(child)) {
          return true;
        }
      }
      return false;
    };
    descend(el);
    if (!point) point = { node: el, offset: el.childNodes.length };
    const sel = window.getSelection();
    const range = document.createRange();
    range.setStart(point.node, point.offset);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    return true;
  }, targetIndex);
  if (!ok) throw new Error(`Failed to set composer caret to ${targetIndex}`);
  await sleep(60);
}

/** Read structured state of `.composer-input` (leading task chip + plain text). */
async function readComposerState(renderer) {
  return renderer.run(() => {
    const el = document.querySelector(".composer-input");
    if (!el) return null;
    const chips = Array.from(el.querySelectorAll(".composer-chip")).map((chip) => ({
      kind: chip.dataset.kind || null,
      taskMode: chip.dataset.taskMode || null,
      label: chip.querySelector(".composer-chip-name")?.textContent?.trim() || "",
      isFirstChild: el.firstChild === chip,
    }));
    let plainText = "";
    const walk = (node) => {
      if (node.nodeType === 3) {
        plainText += node.nodeValue ?? "";
        return;
      }
      if (node.nodeType !== 1) return;
      if (node.tagName === "BR") {
        if (!node.hasAttribute("data-composer-tail")) plainText += "\n";
        return;
      }
      if (node.classList.contains("composer-chip")) return;
      for (const c of Array.from(node.childNodes)) walk(c);
    };
    for (const c of Array.from(el.childNodes)) walk(c);
    const sendBtn = document.querySelector(".send-btn");
    return {
      chips,
      plainText,
      sendDisabled: sendBtn ? sendBtn.disabled : null,
    };
  });
}

/** Clear `.composer-input` completely (including any leading task chip). */
async function clearComposerInput(renderer) {
  await renderer.run(() => {
    const el = document.querySelector(".composer-input");
    if (!el) return;
    // Click any task chip remove button first so references clean cleanly.
    const rm = el.querySelector('.composer-chip[data-kind="task"] .composer-chip-remove');
    if (rm) rm.click();
  });
  await sleep(60);
  await renderer.run(() => {
    const el = document.querySelector(".composer-input");
    if (!el) return;
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
  });
  await dispatchKey(renderer, "Backspace", "Backspace", 8);
  await sleep(60);
}

/** Type text via trusted CDP `Input.insertText` followed by a brief settle. */
async function typeIntoComposer(renderer, text) {
  for (const ch of Array.from(text)) {
    if (ch === "\n") {
      await renderer.cdp("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        modifiers: 8, // Shift+Enter inserts newline
        windowsVirtualKeyCode: 13,
        text: "\r",
        unmodifiedText: "\r",
      });
      await renderer.cdp("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        modifiers: 8,
        windowsVirtualKeyCode: 13,
      });
    } else {
      await renderer.type(ch);
    }
    await sleep(18);
  }
  await sleep(80);
}

async function openPlusMenu(renderer) {
  const alreadyOpen = await renderer.run(() =>
    Boolean(document.querySelector('[data-testid="composer-plus-menu"]')),
  );
  if (!alreadyOpen) {
    await composerTarget(renderer, '[data-testid="composer-plus-trigger"]');
    await renderer.click('[data-testid="composer-plus-trigger"]');
    await renderer.until(
      () => Boolean(document.querySelector('[data-testid="composer-plus-menu"]')),
      null,
      "composer-plus-menu visible",
      5_000,
    );
  }
  await sleep(80);
}

async function summonExpertViaPlus(renderer, optionKey) {
  await openPlusMenu(renderer);
  await renderer.click('[data-testid="composer-plus-summon-expert"]');
  const selector = `[data-expert-option="${optionKey}"]`;
  await renderer.until(
    (sel) => Boolean(document.querySelector(sel)),
    selector,
    `expert option ${optionKey}`,
    5_000,
  );
  await renderer.run((sel) => {
    const el = document.querySelector(sel);
    el?.scrollIntoView({ block: "center" });
    el?.click();
  }, selector);
  await sleep(140);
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
  if (!ok) throw new Error(`Missing sidebar + button for ${projectPath}`);
  await renderer.until(
    (key) => {
      const norm = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
      const active = document.querySelector('section[data-sidebar-project-group][data-current-workspace="true"]');
      const homeDock = Boolean(document.querySelector('[data-composer-dock="home"]'));
      return Boolean(active && norm(active.getAttribute("data-sidebar-project-group")) === key && homeDock);
    },
    targetKey,
    `project draft ready for ${targetKey}`,
    10_000,
  );
  await sleep(150);
}

async function clickTopNewTask(renderer) {
  await renderer.run(() => {
    const btn = document.querySelector(
      '[data-testid="new-task-btn"], .sidebar-new-task, button[aria-label*="New task"], button[aria-label*="新建"]',
    );
    btn?.click();
  });
  await renderer.until(
    () => Boolean(document.querySelector('[data-composer-dock="home"]')),
    null,
    "home draft dock visible after top New Task",
    10_000,
  );
  await sleep(150);
}

async function clickTempNewTask(renderer) {
  const clicked = await renderer.run(() => {
    const tempGroup = document.querySelector('section[data-sidebar-temporary-group="true"]');
    const btn = tempGroup?.querySelector("button.sidebar-session-group-add");
    if (!btn) return false;
    btn.click();
    return true;
  });
  if (!clicked) return false;
  await renderer.until(
    () => Boolean(document.querySelector('[data-composer-dock="home"]')),
    null,
    "home draft dock visible after Temporary +",
    10_000,
  );
  await sleep(150);
  return true;
}

/**
 * Create a tiny 4th plugin with a 6-char Chinese Expert label (`安全审计专家`)
 * so we directly test the 5-character clamp on both Chinese and English names!
 */
function createChineseLabelExpertPlugin(targetDir) {
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(
    join(targetDir, "manifest.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        id: "example.cn-auditor",
        name: "Chinese Auditor Fixture",
        version: "1.0.0",
        description: "Fixture with 6-character Chinese Expert label.",
        main: "main.js",
        engines: { piDesktop: ">=0.1.0" },
        activationEvents: ["onStartup"],
        permissions: ["agent.expert"],
        contributes: {
          experts: [
            {
              id: "cn-sec",
              label: "安全审计专家",
              description: "用于验证 5 字符名称截断的专家",
              latest: "1.0.0",
              versions: {
                "1.0.0": {
                  prompt: "You are a concise Chinese security auditor.",
                  baseModes: { allowed: ["agent", "ptc"], preferred: "agent" },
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
  writeFileSync(join(targetDir, "main.js"), "module.exports = { activate() {} };\n");
  return targetDir;
}

async function main() {
  const harness = createE2EHarness("pi-e2e-composer-ux-");
  const { alpha, beta } = seedRichWorkspaces(harness.runRoot);
  const realAlpha = realpathSync(alpha);
  const realBeta = realpathSync(beta);

  const { rustPluginDir, guardPluginDir: releasePluginDir } = copyCompanionExamplePlugins(
    harness.root,
    harness.runRoot,
  );
  const secOpsPluginDir = createSecOpsPluginFixture(join(harness.runRoot, "sec-ops-plugin"));
  const cnPluginDir = createChineseLabelExpertPlugin(join(harness.runRoot, "cn-auditor-plugin"));

  const { check, summary } = createChecker();
  const capturedPrompts = [];
  let app = null;

  const stub = await startConfigurableStub((info) => {
    const lastUser = info.allUserTexts[info.allUserTexts.length - 1] ?? info.prompt ?? "";
    const hasToolResults = info.calledNames.length > 0;
    capturedPrompts.push({ lastUser, directTools: info.directTools });

    if (lastUser.includes("SCENARIO:PLAN_WITH_EXPERT")) {
      if (!hasToolResults && info.directTools.includes("SubmitPlan")) {
        return {
          call: "SubmitPlan",
          args: {
            title: "Auth Refactor Plan",
            question: "Approve this auth refactor plan?",
            summary: "Plan produced with summoned Rust Reviewer + leading /plan chip",
            steps: ["Inspect auth boundaries", "Apply refactor", "Verify tests"],
            markdown:
              "# Auth Refactor Plan\n\n1. Inspect auth boundaries\n2. Apply refactor\n3. Verify tests\n\n## Rollback\nRevert the auth refactor commit if smoke tests regress.\n",
          },
        };
      }
      return { text: "PLAN-DRAFT-SUBMITTED V2-VERIFIED" };
    }

    if (lastUser.includes("SCENARIO:GOAL_WITH_EXPERT")) {
      return { text: "GOAL-TURN-OK SEC-OK" };
    }

    return { text: `ACK:${lastUser.slice(0, 60)}` };
  });

  try {
    await harness.seedHost({
      stubUrl: stub.url,
      workspaces: [realBeta, realAlpha],
      pluginDirs: [rustPluginDir, releasePluginDir, secOpsPluginDir, cnPluginDir],
    });

    const dbPath = join(harness.dataDir, "pi.sqlite");
    app = await harness.bootDesktop();
    const { renderer, control } = app;

    // Wait for Expert catalog to load across all 4 plugins.
    const loadedExperts = await renderer.until(
      async () => {
        const res = await window.piDesktop.invoke("pi-desktop/experts/list", { projectPath: null });
        const list = res?.data?.experts ?? [];
        return list.length >= 5 ? list : null;
      },
      null,
      "all 5 latest Experts loaded across 4 plugins",
      20_000,
    );
    check(
      "0. Setup: 4 plugins loaded (5 latest Experts including Chinese 6-char label)",
      loadedExperts.some((e) => e.expertId === "rust-reviewer" && e.latestVersion === "2.0.0") &&
        loadedExperts.some((e) => e.expertId === "sec-ops" && e.latestVersion === "3.0.0") &&
        loadedExperts.some((e) => e.expertId === "cn-sec" && e.label === "安全审计专家"),
      loadedExperts.map((e) => `${e.expertId}@${e.latestVersion}(${e.label})`).join(", "),
    );

    // Wait for both Alpha and Beta project groups to hydrate in the Sidebar DOM.
    await renderer.until(
      ({ a, b }) => {
        const norm = (p) => String(p ?? "").trim().replace(/\\/g, "/").replace(/(?<![A-Za-z]:)\/+$/, "") || "/";
        const keys = [...document.querySelectorAll("section[data-sidebar-project-group]")].map((el) =>
          norm(el.getAttribute("data-sidebar-project-group")),
        );
        return keys.includes(a) && keys.includes(b);
      },
      { a: normalizePath(realAlpha), b: normalizePath(realBeta) },
      "both Alpha and Beta project groups in sidebar",
      15_000,
    );

    // Ensure clean starting New Task Draft on Alpha.
    await clickProjectAddButton(renderer, realAlpha);
    const initialDbCount = sqliteJson(dbPath, "SELECT COUNT(*) AS n FROM sessions WHERE deleted_at IS NULL;")[0].n;

    // =========================================================================
    // SECTION 1 — Bottom-left `+` drop-up menu structure
    // =========================================================================
    await openPlusMenu(renderer);
    const plusMenuAudit = await renderer.run(() => {
      const trigger = document.querySelector('[data-testid="composer-plus-trigger"]');
      const menu = document.querySelector('[data-testid="composer-plus-menu"]');
      const menuSurface = menu?.closest(".composer-plus-menu");
      if (!trigger || !menu || !menuSurface) return null;
      const trigRect = trigger.getBoundingClientRect();
      const menuRect = menuSurface.getBoundingClientRect();
      const items = [...menu.querySelectorAll("button")].map((b) => ({
        testId: b.getAttribute("data-testid"),
        text: b.textContent.trim(),
      }));
      return {
        opensAbove: menuRect.bottom <= trigRect.top + 8,
        hasSummonExpert: Boolean(menu.querySelector('[data-testid="composer-plus-summon-expert"]')),
        hasUpload: Boolean(menu.querySelector('[data-testid="composer-plus-upload"]')),
        hasPlan: Boolean(menu.querySelector('[data-testid="composer-plus-task-plan"]')),
        hasGoal: Boolean(menu.querySelector('[data-testid="composer-plus-task-goal"]')),
        hasAgentOrPtc: items.some((i) => /\b(agent|ptc)\b/i.test(i.text)),
        items,
      };
    });
    check(
      "1a. Clicking bottom-left `+` opens upward drop-up menu with Summon Expert, Upload files, and Plan/Goal mode selection (NOT Agent/PTC)",
      Boolean(
        plusMenuAudit &&
          plusMenuAudit.opensAbove &&
          plusMenuAudit.hasSummonExpert &&
          plusMenuAudit.hasUpload &&
          plusMenuAudit.hasPlan &&
          plusMenuAudit.hasGoal &&
          !plusMenuAudit.hasAgentOrPtc,
      ),
      JSON.stringify(plusMenuAudit),
    );

    // Open Summon Expert sub-view -> verify only latest versions appear (no historical v1.0.0) & Back returns.
    await renderer.click('[data-testid="composer-plus-summon-expert"]');
    const expertSubmenu = await renderer.until(
      () => {
        const items = [...document.querySelectorAll('[data-testid="composer-plus-menu"] [role="menuitemradio"]')];
        return items.length >= 6 ? items.map((el) => ({ opt: el.getAttribute("data-expert-option"), text: el.textContent.trim() })) : null;
      },
      null,
      "Summon Expert submenu options",
      5_000,
    );
    const hasHistorical = expertSubmenu.some(
      (i) => i.opt === "example.rust-auditor:rust-reviewer" && i.text.includes("v1.0.0"),
    );
    check(
      "1b. Summon Expert sub-view lists latest across all 4 plugins and hides historical v1.0.0",
      !hasHistorical &&
        expertSubmenu.some((i) => i.opt === "example.rust-auditor:rust-reviewer" && i.text.includes("v2.0.0")) &&
        expertSubmenu.some((i) => i.opt === "example.sec-ops:sec-ops" && i.text.includes("v3.0.0")) &&
        expertSubmenu.some((i) => i.opt === "example.cn-auditor:cn-sec" && i.text.includes("安全审计专家")),
      JSON.stringify(expertSubmenu),
    );

    // Verify Back button returns to main `+` menu.
    await renderer.click('[data-testid="composer-plus-back"]');
    const backWorked = await renderer.until(
      () => Boolean(document.querySelector('[data-testid="composer-plus-upload"]')),
      null,
      "back to main + menu",
      5_000,
    );
    check("1c. Back button in Summon Expert sub-view returns to main `+` menu", backWorked);
    // Close `+` menu.
    await renderer.click('[data-testid="composer-plus-trigger"]');
    await sleep(100);

    // =========================================================================
    // SECTION 2 — Selected Expert Chip: Position (Right of Permission), Avatar+Name
    //             (Max 5 chars, No Version), Hover `×`, and Small-Window Mode!
    // =========================================================================
    await summonExpertViaPlus(renderer, "example.cn-auditor:cn-sec");

    // Move mouse away from chip first so we inspect resting (non-hover) state!
    await moveMouseTo(renderer, 20, 20);
    await sleep(160);

    const cnChipAtRest = await renderer.run(() => {
      const leftBar = document.querySelector(".composer-left");
      const permEl = leftBar?.querySelector(".composer-permission");
      const chip = document.querySelector('[data-testid="composer-expert-draft-badge"]');
      if (!leftBar || !permEl || !chip) return null;
      const children = Array.from(leftBar.children);
      const permIdx = children.indexOf(permEl);
      const chipIdx = children.indexOf(chip);
      const permRect = permEl.getBoundingClientRect();
      const chipRect = chip.getBoundingClientRect();
      const avatar = chip.querySelector(".composer-expert-chip-avatar");
      const nameEl = chip.querySelector('[data-testid="composer-expert-chip-name"]');
      const removeBtn = chip.querySelector('[data-testid="composer-expert-draft-clear"]');
      const removeStyle = removeBtn ? getComputedStyle(removeBtn) : null;
      const removeRect = removeBtn ? removeBtn.getBoundingClientRect() : null;
      return {
        permIdx,
        chipIdx,
        isRightOfPermission: chipIdx === permIdx + 1 && chipRect.left >= permRect.right - 2,
        avatarText: avatar?.textContent?.trim() || "",
        nameText: nameEl?.textContent?.trim() || "",
        fullChipText: chip.textContent?.trim() || "",
        containsVersion: /v\d+\.\d+/.test(chip.textContent || ""),
        removeOpacityRest: removeStyle?.opacity,
        removeWidthRest: removeRect?.width ?? -1,
      };
    });

    check(
      "2a. Selected Expert chip renders in bottom-left IMMEDIATELY to the right of Permission picker",
      Boolean(cnChipAtRest && cnChipAtRest.isRightOfPermission),
      JSON.stringify(cnChipAtRest),
    );
    check(
      "2b. Selected Expert chip shows ONLY Avatar + Name (max 5 chars: `安全审计专家` -> `安全审计专…`, NO version text)",
      Boolean(
        cnChipAtRest &&
          cnChipAtRest.avatarText === "安" &&
          cnChipAtRest.nameText === "安全审计专…" &&
          !cnChipAtRest.containsVersion,
      ),
      JSON.stringify(cnChipAtRest),
    );
    check(
      "2c. Remove `×` button is hidden at rest (opacity 0, width ~0) before hovering",
      Boolean(
        cnChipAtRest &&
          Number(cnChipAtRest.removeOpacityRest) === 0 &&
          cnChipAtRest.removeWidthRest <= 1,
      ),
      JSON.stringify(cnChipAtRest),
    );

    // Move mouse OVER the Expert chip -> verify BOTH `×` AND floating Hover Expert Card become visible!
    await hoverExpertChip(renderer, '[data-testid="composer-expert-draft-badge"]');
    const cnChipHover = await renderer.run(() => {
      const chip = document.querySelector('[data-testid="composer-expert-draft-badge"]');
      const removeBtn = chip?.querySelector('[data-testid="composer-expert-draft-clear"]');
      const card = document.querySelector('[data-testid="composer-expert-card"]');
      if (!removeBtn || !chip) return null;
      const style = getComputedStyle(removeBtn);
      const rect = removeBtn.getBoundingClientRect();
      const chipRect = chip.getBoundingClientRect();
      const cardRect = card ? card.getBoundingClientRect() : null;
      return {
        opacity: Number(style.opacity),
        width: rect.width,
        pointerEvents: style.pointerEvents,
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        cardOpen: Boolean(card && card.classList.contains("is-open")),
        cardAboveChip: Boolean(cardRect && cardRect.bottom <= chipRect.top + 4),
        cardName: card?.querySelector('[data-testid="composer-expert-card-name"]')?.textContent?.trim() || "",
        cardVersion: card?.querySelector('[data-testid="composer-expert-card-version"]')?.textContent?.trim() || "",
        cardStatus: card?.getAttribute("data-expert-status") || "",
      };
    });
    check(
      "2d. Hovering the selected Expert chip reveals both `×` and the floating Expert Hover Card with full untruncated name + version",
      Boolean(
        cnChipHover &&
          cnChipHover.opacity > 0.5 &&
          cnChipHover.width >= 14 &&
          cnChipHover.pointerEvents === "auto" &&
          cnChipHover.cardOpen &&
          cnChipHover.cardAboveChip &&
          cnChipHover.cardName === "安全审计专家" &&
          cnChipHover.cardVersion === "v1.0.0" &&
          cnChipHover.cardStatus === "draft",
      ),
      JSON.stringify(cnChipHover),
    );

    // Click the revealed `×` button -> verify Expert is removed cleanly!
    await renderer.cdp("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: cnChipHover.x,
      y: cnChipHover.y,
      button: "left",
      clickCount: 1,
    });
    await renderer.cdp("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: cnChipHover.x,
      y: cnChipHover.y,
      button: "left",
      clickCount: 1,
    });
    const removedAfterClick = await renderer.until(
      () => !document.querySelector('[data-testid="composer-expert-draft-badge"]'),
      null,
      "draft expert chip removed after clicking ×",
      5_000,
    );
    check("2e. Clicking hovered `×` removes the summoned Expert from the Draft", removedAfterClick);

    // Test English 5-char clamp + Small-Window responsive mode (`<= 560px` container)!
    await summonExpertViaPlus(renderer, "example.rust-auditor:rust-reviewer");
    const enNameCheck = await renderer.run(() => {
      const avatar = document.querySelector(".composer-expert-chip-avatar");
      return {
        name: document.querySelector('[data-testid="composer-expert-chip-name"]')?.textContent?.trim(),
        avatar: avatar?.textContent?.trim(),
        avatarKind: avatar?.getAttribute("data-avatar-kind"),
        hasImage: Boolean(avatar?.querySelector('img[src^="data:image/"]')),
      };
    });
    check(
      "2f. English Expert label `Rust Reviewer` displays its Avatar + clamped 5-char name `Rust…`",
      (enNameCheck.avatar === "R" || (enNameCheck.avatarKind === "image" && enNameCheck.hasImage)) &&
        enNameCheck.name === "Rust…",
      JSON.stringify(enNameCheck),
    );

    // Shrink window so `.composer-stack` inline-size drops <= 560px while staying fully inside viewport!
    await setViewportWidth(renderer, 740, 820);
    await moveMouseTo(renderer, 10, 10);
    await sleep(200);
    const smallWindowRest = await renderer.run(() => {
      const stack = document.querySelector(".composer-stack");
      const chip = document.querySelector('[data-testid="composer-expert-draft-badge"]');
      const avatar = chip?.querySelector(".composer-expert-chip-avatar");
      const nameEl = chip?.querySelector('[data-testid="composer-expert-chip-name"]');
      const removeBtn = chip?.querySelector('[data-testid="composer-expert-draft-clear"]');
      if (!stack || !chip || !avatar || !nameEl || !removeBtn) return null;
      return {
        stackWidth: stack.getBoundingClientRect().width,
        nameDisplay: getComputedStyle(nameEl).display,
        avatarWidth: avatar.getBoundingClientRect().width,
        removeOpacityRest: Number(getComputedStyle(removeBtn).opacity),
        removeWidthRest: removeBtn.getBoundingClientRect().width,
      };
    });
    check(
      "2g. Small window (`<= 560px` composer width) hides Expert name and displays ONLY Avatar at rest (`×` hidden)",
      Boolean(
        smallWindowRest &&
          smallWindowRest.stackWidth <= 560 &&
          smallWindowRest.nameDisplay === "none" &&
          smallWindowRest.avatarWidth >= 16 &&
          smallWindowRest.removeOpacityRest === 0 &&
          smallWindowRest.removeWidthRest <= 1,
      ),
      JSON.stringify(smallWindowRest),
    );

    // Hover over avatar in small window -> BOTH `×` AND Hover Card reveal while chip name stays hidden!
    await hoverExpertChip(renderer, '[data-testid="composer-expert-draft-badge"]');
    const smallWindowHover = await renderer.run(() => {
      const chip = document.querySelector('[data-testid="composer-expert-draft-badge"]');
      const nameEl = chip?.querySelector('[data-testid="composer-expert-chip-name"]');
      const removeBtn = chip?.querySelector('[data-testid="composer-expert-draft-clear"]');
      const card = document.querySelector('[data-testid="composer-expert-card"]');
      if (!nameEl || !removeBtn) return null;
      const rect = removeBtn.getBoundingClientRect();
      return {
        nameDisplay: getComputedStyle(nameEl).display,
        removeOpacity: Number(getComputedStyle(removeBtn).opacity),
        removeWidth: rect.width,
        cardOpen: Boolean(card && card.classList.contains("is-open")),
        cardName: card?.querySelector('[data-testid="composer-expert-card-name"]')?.textContent?.trim() || "",
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      };
    });
    check(
      "2h. Small window hover reveals both `×` and full Expert Hover Card while chip name stays hidden",
      Boolean(
        smallWindowHover &&
          smallWindowHover.nameDisplay === "none" &&
          smallWindowHover.removeOpacity > 0.5 &&
          smallWindowHover.removeWidth >= 14 &&
          smallWindowHover.cardOpen &&
          smallWindowHover.cardName === "Rust Reviewer",
      ),
      JSON.stringify(smallWindowHover),
    );
    await renderer.cdp("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: smallWindowHover.x,
      y: smallWindowHover.y,
      button: "left",
      clickCount: 1,
    });
    await renderer.cdp("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: smallWindowHover.x,
      y: smallWindowHover.y,
      button: "left",
      clickCount: 1,
    });
    const removedSmallWin = await renderer.until(
      () => !document.querySelector('[data-testid="composer-expert-draft-badge"]'),
      null,
      "expert removed in small window",
      5_000,
    );
    check("2i. Clicking `×` in small window removes the summoned Expert", removedSmallWin);

    // Restore standard 1440x900 desktop viewport!
    await setViewportWidth(renderer, 1440, 900);

    // =========================================================================
    // SECTION 3 — Fixed Row-1 Col-1 `/plan` & `/goal` Chip + ZERO Caret Shift
    //             + Backspace Deletion
    // =========================================================================
    await clearComposerInput(renderer);
    await renderer.click(".composer-input");
    await typeIntoComposer(renderer, "hello world");
    // Place caret between "hello" and " world" (index 5).
    await setComposerCaret(renderer, 5);
    await openPlusMenu(renderer);
    await renderer.click('[data-testid="composer-plus-task-plan"]');
    await sleep(160);
    // Immediately type probe char `*` WITHOUT clicking or resetting caret!
    await renderer.type("*");
    await sleep(80);
    const afterPlusPlan = await readComposerState(renderer);
    check(
      "3a. `+` -> Plan pins [Plan] chip at row 1 col 1 and keeps exact caret in middle of single-line text (`hello* world`)",
      Boolean(
        afterPlusPlan &&
          afterPlusPlan.chips.length === 1 &&
          afterPlusPlan.chips[0].kind === "task" &&
          afterPlusPlan.chips[0].taskMode === "plan" &&
          afterPlusPlan.chips[0].isFirstChild &&
          afterPlusPlan.plainText === "hello* world",
      ),
      JSON.stringify(afterPlusPlan),
    );

    // Replace with multiline text, place caret mid-line-2, switch Plan -> Goal via `+` menu!
    await clearComposerInput(renderer);
    await renderer.click(".composer-input");
    await typeIntoComposer(renderer, "first line\nsecond line");
    // Index: "first line" (10) + "\n" (1) + "sec" (3) = 14
    await setComposerCaret(renderer, 14);
    await openPlusMenu(renderer);
    await renderer.click('[data-testid="composer-plus-task-plan"]');
    await sleep(140);
    await openPlusMenu(renderer);
    await renderer.click('[data-testid="composer-plus-task-goal"]');
    await sleep(160);
    await renderer.type("#");
    await sleep(80);
    const afterMultilineGoal = await readComposerState(renderer);
    check(
      "3b. Multiline `+` Plan -> Goal swap keeps single leading [Goal] chip at row 1 col 1 and exact line-2 caret (`first line\\nsec#ond line`)",
      Boolean(
        afterMultilineGoal &&
          afterMultilineGoal.chips.length === 1 &&
          afterMultilineGoal.chips[0].taskMode === "goal" &&
          afterMultilineGoal.chips[0].isFirstChild &&
          afterMultilineGoal.plainText === "first line\nsec#ond line",
      ),
      JSON.stringify(afterMultilineGoal),
    );

    // Direct inline `/plan ` in the MIDDLE of single-line text!
    await clearComposerInput(renderer);
    await renderer.click(".composer-input");
    await typeIntoComposer(renderer, "alpha beta");
    await setComposerCaret(renderer, 6); // right before "beta"
    await typeIntoComposer(renderer, "/plan ");
    await sleep(120);
    await renderer.type("@");
    await sleep(80);
    const afterInlineMidPlan = await readComposerState(renderer);
    check(
      "3c. Typing `/plan ` mid-sentence converts into leading [Plan] chip at row 1 col 1 with zero caret shift (`alpha @beta`)",
      Boolean(
        afterInlineMidPlan &&
          afterInlineMidPlan.chips.length === 1 &&
          afterInlineMidPlan.chips[0].taskMode === "plan" &&
          afterInlineMidPlan.chips[0].isFirstChild &&
          afterInlineMidPlan.plainText === "alpha @beta",
      ),
      JSON.stringify(afterInlineMidPlan),
    );

    // Direct inline `/goal ` on line 2 of multiline text + replacing `[Plan]` -> `[Goal]`!
    await clearComposerInput(renderer);
    await renderer.click(".composer-input");
    await typeIntoComposer(renderer, "row1\nrow2");
    await setComposerCaret(renderer, 5); // start of line 2 before "row2"
    await typeIntoComposer(renderer, "/goal ");
    await sleep(120);
    await renderer.type("!");
    await sleep(80);
    const afterLine2Goal = await readComposerState(renderer);
    check(
      "3d. Typing `/goal ` on line 2 pins [Goal] chip at row 1 col 1 while keeping caret on line 2 (`row1\\n!row2`)",
      Boolean(
        afterLine2Goal &&
          afterLine2Goal.chips.length === 1 &&
          afterLine2Goal.chips[0].taskMode === "goal" &&
          afterLine2Goal.chips[0].isFirstChild &&
          afterLine2Goal.plainText === "row1\n!row2",
      ),
      JSON.stringify(afterLine2Goal),
    );

    // Direct CJK prose inline `/plan ` (no space before `/`, matching user's example `改变/goal`)!
    await clearComposerInput(renderer);
    await renderer.click(".composer-input");
    await typeIntoComposer(renderer, "光标位置不能改变");
    await typeIntoComposer(renderer, "/plan ");
    await sleep(120);
    await renderer.type("对");
    await sleep(80);
    const afterCjkPlan = await readComposerState(renderer);
    check(
      "3e. Typing `/plan ` directly after Chinese prose pins [Plan] at row 1 col 1 with zero caret shift (`光标位置不能改变对`)",
      Boolean(
        afterCjkPlan &&
          afterCjkPlan.chips.length === 1 &&
          afterCjkPlan.chips[0].taskMode === "plan" &&
          afterCjkPlan.chips[0].isFirstChild &&
          afterCjkPlan.plainText === "光标位置不能改变对",
      ),
      JSON.stringify(afterCjkPlan),
    );

    // Slash autocomplete `/` mid-sentence (`prefix /goal suffix` + Enter) -> pins [Goal] at row 1 col 1 with zero caret shift!
    await clearComposerInput(renderer);
    await renderer.click(".composer-input");
    await typeIntoComposer(renderer, "prefix  suffix");
    await setComposerCaret(renderer, 7); // between the two spaces, before "suffix"
    await typeIntoComposer(renderer, "/goal");
    const acOpened = await renderer.until(
      () => {
        const rows = [...document.querySelectorAll(".composer-ac-item, .composer-autocomplete [role='option'], .composer-autocomplete button")];
        return rows.some((r) => /goal/i.test(r.textContent || ""));
      },
      null,
      "slash autocomplete shows /goal mid-sentence",
      5_000,
    );
    await dispatchKey(renderer, "Enter", "Enter", 13);
    await sleep(160);
    await renderer.type("X");
    await sleep(80);
    const afterAcGoal = await readComposerState(renderer);
    check(
      "3f. Slash autocomplete `/goal` accepted via Enter mid-sentence pins [Goal] at row 1 col 1 with zero caret shift (`prefix Xsuffix`)",
      Boolean(
        acOpened &&
          afterAcGoal &&
          afterAcGoal.chips.length === 1 &&
          afterAcGoal.chips[0].taskMode === "goal" &&
          afterAcGoal.chips[0].isFirstChild &&
          afterAcGoal.plainText === "prefix Xsuffix",
      ),
      JSON.stringify({ acOpened, afterAcGoal }),
    );

    // Backspace (退回键) immediately after leading chip (index 1) deletes the chip cleanly!
    await setComposerCaret(renderer, 1);
    await dispatchKey(renderer, "Backspace", "Backspace", 8);
    await sleep(120);
    await renderer.type("A");
    await sleep(80);
    const afterBackspace = await readComposerState(renderer);
    check(
      "3g. Pressing Backspace right after leading chip deletes it cleanly, preserves text, and places caret at index 0 (`Aprefix Xsuffix`)",
      Boolean(
        afterBackspace &&
          afterBackspace.chips.length === 0 &&
          afterBackspace.plainText === "Aprefix Xsuffix",
      ),
      JSON.stringify(afterBackspace),
    );

    // Bare task chip with empty text keeps Send disabled (cannot submit empty prompt)!
    await clearComposerInput(renderer);
    await openPlusMenu(renderer);
    await renderer.click('[data-testid="composer-plus-task-plan"]');
    await sleep(120);
    const bareChipState = await readComposerState(renderer);
    check(
      "3h. Bare leading [Plan] chip with empty body keeps Send button disabled",
      Boolean(bareChipState && bareChipState.chips.length === 1 && bareChipState.sendDisabled === true),
      JSON.stringify(bareChipState),
    );

    // =========================================================================
    // SECTION 4 — Corrected New Session Draft Logic across Multi-Entry Switching
    //             (Preserves Text + Summoned Expert + Leading Task Chip, 0 DB rows)
    // =========================================================================
    await clearComposerInput(renderer);
    await clickProjectAddButton(renderer, realAlpha);
    await summonExpertViaPlus(renderer, "example.rust-auditor:rust-reviewer");
    await renderer.click(".composer-input");
    await typeIntoComposer(renderer, "/plan draft survives switches");
    await sleep(100);

    // Create a persisted session and send 1 real message so it renders as a normal docked history session!
    const existingRes = await ipcInvoke(renderer, "pi-desktop/session/create", {
      title: "Existing History Session",
      mode: "agent",
      projectPath: realAlpha,
    });
    const existingSid = existingRes?.data?.session?.id;
    await ipcInvoke(renderer, "pi-desktop/agent/prompt", {
      sessionId: existingSid,
      content: "seed history message",
    });
    await control.waitForTurn(existingSid, 30_000);
    const dbCountWithExisting = sqliteJson(
      dbPath,
      "SELECT COUNT(*) AS n FROM sessions WHERE deleted_at IS NULL;",
    )[0].n;

    // Switch to Beta +, then Temporary +, then visit existing persisted session, then back to Alpha +!
    await clickProjectAddButton(renderer, realBeta);
    const betaDraft = await readComposerState(renderer);
    const betaExpertVisible = await renderer.run(() =>
      Boolean(document.querySelector('[data-testid="composer-expert-draft-badge"]')),
    );
    await clickTempNewTask(renderer);
    // Visit existing persisted session -> New Task Draft must NOT appear as a persisted session row!
    await selectSidebarSession(renderer, existingSid);
    await renderer.until(
      () => document.querySelector("[data-composer-dock]")?.getAttribute("data-composer-dock") === "docked",
      null,
      "docked composer on existing persisted session",
      10_000,
    );
    const onExistingDock = await renderer.run(() => ({
      dock: document.querySelector("[data-composer-dock]")?.getAttribute("data-composer-dock"),
      hasDraftExpert: Boolean(document.querySelector('[data-testid="composer-expert-draft-badge"]')),
    }));

    // Return to Alpha + New Task Draft -> verify text + leading [Plan] chip + summoned Rust Reviewer all survived!
    await clickProjectAddButton(renderer, realAlpha);
    const returnedAlphaDraft = await readComposerState(renderer);
    const returnedExpertChip = await renderer.run(() => ({
      name: document.querySelector('[data-testid="composer-expert-chip-name"]')?.textContent?.trim(),
      mode: document.querySelector(".composer-mode-chip")?.getAttribute("data-mode"),
    }));
    const dbCountAfterSwitches = sqliteJson(
      dbPath,
      "SELECT COUNT(*) AS n FROM sessions WHERE deleted_at IS NULL;",
    )[0].n;

    check(
      "4a. New Session Draft creates ZERO extra DB rows across Alpha+, Beta+, Temporary+, History visit, and return",
      dbCountAfterSwitches === dbCountWithExisting && initialDbCount >= 0,
      `initial=${initialDbCount}, withExisting=${dbCountWithExisting}, afterSwitches=${dbCountAfterSwitches}`,
    );
    check(
      "4b. Switching Draft scopes & returning from history preserves typed text, leading [Plan] chip, AND summoned Expert",
      Boolean(
        betaDraft?.plainText === "draft survives switches" &&
          betaDraft?.chips?.[0]?.taskMode === "plan" &&
          betaExpertVisible &&
          !onExistingDock.hasDraftExpert &&
          returnedAlphaDraft?.plainText === "draft survives switches" &&
          returnedAlphaDraft?.chips?.[0]?.taskMode === "plan" &&
          returnedExpertChip.name === "Rust…" &&
          returnedExpertChip.mode === "ptc",
      ),
      JSON.stringify({ betaDraft, betaExpertVisible, onExistingDock, returnedAlphaDraft, returnedExpertChip }),
    );

    // =========================================================================
    // SECTION 5 — Real End-to-End Sending with `+` Expert + Leading `[Plan]` & `[Goal]`
    //             + Bidirectional `TASK_SLOT_OCCUPIED` Draft Restoration!
    // =========================================================================
    await clearComposerInput(renderer);
    await renderer.click(".composer-input");
    await typeIntoComposer(renderer, "/plan SCENARIO:PLAN_WITH_EXPERT refactor auth");
    await renderer.run(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["check the sign-in flow"], "note.txt", { type: "text/plain" }));
      document.querySelector(".composer-input").dispatchEvent(new DragEvent("drop", {
        dataTransfer: transfer, bubbles: true, cancelable: true,
      }));
    });
    await renderer.until(() => Boolean(document.querySelector('.composer-input .composer-chip[data-kind="file"]')),
      null, "file chip in unsent Plan draft", 10_000);
    check("4c. Dropping an attachment into a draft creates no session",
      sqliteJson(dbPath, "SELECT COUNT(*) AS n FROM sessions WHERE deleted_at IS NULL;")[0].n === dbCountAfterSwitches);
    const preSendPlanCount = capturedPrompts.length;
    await renderer.click(".send-btn");

    // Wait for session materialization (locked Expert chip appears & PlanApprovalBar renders!).
    const lockedPlanChip = await renderer.until(
      () => {
        const el = document.querySelector('[data-testid="composer-expert-locked"]');
        if (!el) return null;
        return {
          name: el.querySelector('[data-testid="composer-expert-chip-name"]')?.textContent?.trim(),
          title: el.getAttribute("title") || "",
          hasRemove: Boolean(el.querySelector(".composer-expert-chip-remove")),
        };
      },
      null,
      "locked Expert chip after Plan send",
      15_000,
    );
    const planSession = await renderer.until(
      async () => {
        const res = await window.piDesktop.invoke("pi-desktop/session/list");
        return (res?.data?.sessions ?? []).find(
          (s) => s.expert?.expertId === "rust-reviewer" && s.expert?.boundVersion === "2.0.0",
        ) ?? null;
      },
      null,
      "persisted Rust Reviewer session in list",
      15_000,
    );
    await control.waitForTurn(planSession.id, 45_000);
    const planBarVisible = await renderer.until(
      () => Boolean(document.querySelector(".plan-approval-bar")),
      null,
      "PlanApprovalBar visible after leading [Plan] chip send",
      15_000,
    );
    const planDbRow = sqliteJson(
      dbPath,
      `SELECT base_mode, task_kind, expert_id, expert_bound_version FROM sessions WHERE id='${planSession.id}';`,
    )[0];
    const sentPlanPrompt = capturedPrompts.slice(preSendPlanCount)[0]?.lastUser ?? "";

    check(
      "5a. Sending Draft with Summoned Expert + leading [Plan] chip creates 1 session, keeps orthogonal base_mode=ptc, enters Plan (PlanApprovalBar renders), strips chip from prompt, and locks Expert without ×",
      Boolean(
        planBarVisible &&
          planDbRow?.base_mode === "ptc" &&
          planDbRow?.task_kind === "plan" &&
          planDbRow?.expert_id === "rust-reviewer" &&
          planDbRow?.expert_bound_version === "2.0.0" &&
          sentPlanPrompt.includes("SCENARIO:PLAN_WITH_EXPERT refactor auth") &&
          sentPlanPrompt.includes("note.txt") && !sentPlanPrompt.includes("pi-draft:") &&
          !/[\uE000-\uF8FF]/.test(sentPlanPrompt) &&
          lockedPlanChip.name === "Rust…" &&
          !lockedPlanChip.hasRemove,
      ),
      JSON.stringify({ planBarVisible, planDbRow, sentPlanPrompt, lockedPlanChip }),
    );

    // Reject/exit Plan? First test mutual exclusion on active Plan (after dismissing pending approval back to writing or via direct task/startGoal? Wait: pending approval blocks composer input, so test Plan vs Goal mutual exclusion right after clicking Reject OR on the Goal session below!).
    // Actually let's start a brand-new Draft with SecOps + leading `[Goal]` chip!
    await clickTopNewTask(renderer);
    await clearComposerInput(renderer);
    await summonExpertViaPlus(renderer, "example.sec-ops:sec-ops");
    await renderer.click(".composer-mode-chip");
    await renderer.until(() => {
      const option = [...document.querySelectorAll('.composer-mode-menu [role="menuitemradio"]')]
        .find(item => item.textContent.trim() === "PTC" && !item.disabled);
      option?.click();
      return Boolean(option);
    }, null, "select PTC for SecOps", 10_000);
    await renderer.until(() => Boolean(document.querySelector('.composer-mode-chip[data-mode="ptc"]')),
      null, "PTC selected for the Goal draft", 10_000);
    await openPlusMenu(renderer);
    await renderer.click('[data-testid="composer-plus-task-goal"]');
    await sleep(120);
    await renderer.click(".composer-input");
    await typeIntoComposer(renderer, "SCENARIO:GOAL_WITH_EXPERT verify endpoints");
    const preSendGoalCount = capturedPrompts.length;
    await renderer.click(".send-btn");

    const goalSession = await renderer.until(
      async () => {
        const res = await window.piDesktop.invoke("pi-desktop/session/list");
        return (res?.data?.sessions ?? []).find(
          (s) => s.expert?.expertId === "sec-ops" && s.expert?.boundVersion === "3.0.0",
        ) ?? null;
      },
      null,
      "persisted SecOps Goal session in list",
      15_000,
    );
    // Wait until the prompt actually reaches the stub. An active Goal keeps
    // auto-continuing, so the session is not expected to become idle here.
    const promptDeadline = Date.now() + 20_000;
    while (capturedPrompts.length <= preSendGoalCount && Date.now() < promptDeadline) {
      await sleep(100);
    }
    const goalBarVisible = await renderer.until(
      () => Boolean(document.querySelector(".goal-bar")),
      null,
      "GoalBar visible after leading [Goal] chip send",
      15_000,
    );
    const goalGetRes = await ipcInvoke(renderer, "pi-desktop/goals/get", goalSession.id);
    const goalDbRow = sqliteJson(
      dbPath,
      `SELECT base_mode, task_kind, task_phase, expert_id, expert_bound_version FROM sessions WHERE id='${goalSession.id}';`,
    )[0];
    const sentGoalPrompt = capturedPrompts.slice(preSendGoalCount)[0]?.lastUser ?? "";
    const goalTools = capturedPrompts[preSendGoalCount]?.directTools ?? [];
    check("5b-PTC. Goal retains task controls without exposing private tools or Write directly",
      goalDbRow?.base_mode === "ptc" && ["codemode", "CompleteStage", "GoalCheckpoint"].every(name => goalTools.includes(name)) &&
        !goalTools.some(name => name.startsWith("expert_") || name === "Write"), JSON.stringify(goalTools));

    // Confirm `+` menu on persisted Expert session hides Summon Expert (locked after first send)!
    await openPlusMenu(renderer);
    const summonOnPersisted = await renderer.run(() =>
      Boolean(document.querySelector('[data-testid="composer-plus-summon-expert"]')),
    );
    await renderer.click('[data-testid="composer-plus-trigger"]');
    await sleep(100);

    const goalMaxTurns =
      goalGetRes?.data?.goal?.maxTurns ?? goalGetRes?.data?.goal?.budget?.maxTurns;
    check(
      "5b. Sending Draft with Summoned SecOps + leading [Goal] chip creates session, starts Goal with fixed 256-round budget, renders GoalBar, strips chip from prompt, and hides Summon Expert in `+`",
      Boolean(
        goalBarVisible &&
          goalGetRes?.data?.goal?.status === "active" &&
          goalMaxTurns === 256 &&
          goalDbRow?.task_kind === "goal" &&
          goalDbRow?.expert_id === "sec-ops" &&
          goalDbRow?.expert_bound_version === "3.0.0" &&
          sentGoalPrompt.includes("SCENARIO:GOAL_WITH_EXPERT verify endpoints") &&
          !/[\uE000-\uF8FF]/.test(sentGoalPrompt) &&
          !summonOnPersisted,
      ),
      JSON.stringify({
        goalBarVisible,
        goalStatus: goalGetRes?.data?.goal?.status,
        maxTurns: goalMaxTurns,
        goalDbRow,
        sentGoalPrompt,
        summonOnPersisted,
      }),
    );

    // 5c: Mutual exclusion on active Goal session — trying to send with leading `[Plan]` chip
    // must surface TASK_SLOT_OCCUPIED toast AND restore the draft (chip + text) intact!
    await renderer.click(".composer-input");
    await typeIntoComposer(renderer, "/plan blocked while goal active");
    await sleep(100);
    await renderer.click(".send-btn");
    const toastSeen = await renderer.until(
      () => {
        const toasts = [...document.querySelectorAll(".toast, [role='status'], [role='alert']")];
        return toasts
          .map((t) => t.textContent?.trim() || "")
          .find((t) =>
            /TASK_SLOT_OCCUPIED|Plan|Goal|计划|目标|active task|当前任务|Finish or cancel|完成或取消/i.test(t),
          ) || null;
      },
      null,
      "TASK_SLOT_OCCUPIED toast on Goal session",
      8_000,
    );
    await sleep(200);
    const restoredAfterConflict = await readComposerState(renderer);
    const slotStillGoal = sqliteJson(
      dbPath,
      `SELECT task_kind FROM sessions WHERE id='${goalSession.id}';`,
    )[0];
    check(
      "5c. Sending with [Plan] chip on an active Goal session rejects with TASK_SLOT_OCCUPIED toast, preserves Goal slot, and restores the draft intact",
      Boolean(
        toastSeen &&
          slotStillGoal?.task_kind === "goal" &&
          restoredAfterConflict?.plainText === "blocked while goal active" &&
          restoredAfterConflict?.chips?.[0]?.taskMode === "plan",
      ),
      JSON.stringify({ toastSeen, slotStillGoal, restoredAfterConflict }),
    );

    // =========================================================================
    // SECTION 6 — Locked Expert Hover Card + Built-in Image Avatars (`<img>` vs Monogram)
    // =========================================================================
    // 6a: Hover over the persisted locked SecOps chip on the active Goal session -> Hover Card shows locked status & full metadata!
    await hoverExpertChip(renderer, '[data-testid="composer-expert-locked"]');
    const lockedHoverCard = await renderer.run(() => {
      const card = document.querySelector('[data-testid="composer-expert-card"]');
      if (!card) return null;
      return {
        open: card.classList.contains("is-open"),
        status: card.getAttribute("data-expert-status"),
        name: card.querySelector('[data-testid="composer-expert-card-name"]')?.textContent?.trim() || "",
        version: card.querySelector('[data-testid="composer-expert-card-version"]')?.textContent?.trim() || "",
        desc: card.querySelector('[data-testid="composer-expert-card-desc"]')?.textContent?.trim() || "",
        modes: [...card.querySelectorAll(".composer-expert-card-mode-pill")].map((el) => el.textContent.trim()),
      };
    });
    check(
      "6a. Hovering persisted locked Expert chip opens Hover Card with locked status, full name, version, description, and supported Base Modes",
      Boolean(
        lockedHoverCard &&
          lockedHoverCard.open &&
          lockedHoverCard.status === "locked" &&
          lockedHoverCard.name === "SecOps Commander" &&
          lockedHoverCard.version === "v3.0.0" &&
          lockedHoverCard.desc.length > 0 &&
          lockedHoverCard.modes.length >= 1,
      ),
      JSON.stringify(lockedHoverCard),
    );
    await moveMouseTo(renderer, 15, 15);
    await sleep(240);

    // 6b: The fallback monogram uses the localized name, not the plugin's original label.
    await clickTopNewTask(renderer);
    await clearComposerInput(renderer);
    await openPlusMenu(renderer);
    await renderer.click('[data-testid="composer-plus-summon-expert"]');
    const avatarSubmenuAudit = await renderer.until(
      () => {
        const imgOpt = document.querySelector('[data-expert-option="pi.expert-cn-studio:cn-sec-auditor"]');
        const fallbackOpt = document.querySelector('[data-expert-option="pi.expert-cn-studio:cn-code-helper"]');
        if (!imgOpt || !fallbackOpt) return null;
        const imgEl = imgOpt.querySelector(".expert-avatar-img");
        const fallbackAvatar = fallbackOpt.querySelector(".expert-avatar");
        return {
          hasImageInMenu: Boolean(imgEl && imgEl.getAttribute("src")?.startsWith("data:image/svg+xml;base64,")),
          imgKind: imgOpt.querySelector(".expert-avatar")?.getAttribute("data-avatar-kind"),
          fallbackKind: fallbackAvatar?.getAttribute("data-avatar-kind"),
          fallbackText: fallbackAvatar?.textContent?.trim(),
        };
      },
      null,
      "built-in image avatar + monogram fallback in + submenu",
      5_000,
    );
    await renderer.click('[data-expert-option="pi.expert-cn-studio:cn-sec-auditor"]');
    await sleep(140);
    const chipImage = await renderer.run(() => {
      const chip = document.querySelector('[data-testid="composer-expert-draft-badge"]');
      const img = chip?.querySelector(".composer-expert-chip-avatar .expert-avatar-img");
      if (!chip || !img) return null;
      return {
        src: img.getAttribute("src") || "",
        complete: img.complete,
        naturalWidth: img.naturalWidth,
      };
    });
    await hoverExpertChip(renderer, '[data-testid="composer-expert-draft-badge"]');
    const cardImgAudit = await renderer.run(() => {
      const card = document.querySelector('[data-testid="composer-expert-card"]');
      const img = card?.querySelector(".composer-expert-card-avatar .expert-avatar-img");
      return {
        cardOpen: Boolean(card && card.classList.contains("is-open")),
        hasCardImg: Boolean(img && img.getAttribute("src")?.startsWith("data:image/svg+xml;base64,")),
        cardName: card?.querySelector('[data-testid="composer-expert-card-name"]')?.textContent?.trim() || "",
        plugin: card?.querySelector(".composer-expert-card-plugin")?.textContent,
        description: card?.querySelector('[data-testid="composer-expert-card-desc"]')?.textContent,
        cardModes: [...(card?.querySelectorAll(".composer-expert-card-mode-pill") ?? [])].map((e) => e.textContent.trim()),
      };
    });
    check(
      "6b. The English Expert picker and card use localized text and monograms alongside image avatars",
      Boolean(
        avatarSubmenuAudit.hasImageInMenu &&
          avatarSubmenuAudit.imgKind === "image" &&
          avatarSubmenuAudit.fallbackKind === "fallback" &&
          avatarSubmenuAudit.fallbackText === "C" &&
          chipImage &&
          chipImage.src.startsWith("data:image/svg+xml;base64,") &&
          chipImage.complete &&
          cardImgAudit.cardOpen &&
          cardImgAudit.hasCardImg &&
          cardImgAudit.cardName === "Security Auditor" &&
          cardImgAudit.plugin?.includes("Chinese Expert Studio") &&
          cardImgAudit.description?.includes("authentication") &&
          cardImgAudit.cardModes.length === 2,
      ),
      JSON.stringify({ avatarSubmenuAudit, chipImgOk: Boolean(chipImage?.complete), cardImgAudit }),
    );
    await moveMouseTo(renderer, 15, 15);
    await sleep(220);

    // =========================================================================
    // SECTION 7 — Redesigned `/` Trigger Menu & Builtin Commands
    // =========================================================================
    await clearComposerInput(renderer);
    await renderer.click(".composer-input");
    await typeIntoComposer(renderer, "/");
    const slashAudit = await renderer.until(
      () => {
        const panel = document.querySelector(".composer-autocomplete.is-open");
        if (!panel) return null;
        const groups = [...panel.querySelectorAll("[data-ac-group]")].map((g) => ({
          group: g.getAttribute("data-ac-group"),
          label: g.textContent?.trim() || "",
        }));
        const commands = [...panel.querySelectorAll('[role="option"][data-command-name]')].map((btn) => ({
          name: btn.getAttribute("data-command-name"),
          id: btn.getAttribute("data-command-id"),
          label: btn.querySelector(".composer-ac-label")?.textContent?.trim() || "",
          desc: btn.querySelector(".composer-ac-desc")?.textContent?.trim() || "",
        }));
        return commands.length >= 5 ? { groups, commands } : null;
      },
      null,
      "redesigned / autocomplete menu",
      5_000,
    );
    const names = slashAudit.commands.map((c) => c.name);
    const ids = slashAudit.commands.map((c) => c.id);
    const firstFiveNames = names.slice(0, 5);
    const hasRemovedModeCmds =
      names.some((n) => ["agent-mode", "ptc-mode", "plan-mode", "goal-mode"].includes(n)) ||
      ids.some((id) => typeof id === "string" && id.startsWith("builtin.mode."));
    const firstFiveHaveRealDesc = slashAudit.commands
      .slice(0, 5)
      .every((c) => c.desc.length > 6 && c.desc !== "Session" && c.label.length > 0);
    check(
      "7a. Typing `/` renders Tasks group (`/plan`, `/goal`) FIRST, Commands group (`/new`, `/compact`, `/fast`) next, with localized labels+descriptions and ZERO mode-switching commands",
      Boolean(
        slashAudit.groups[0]?.group === "task" &&
          slashAudit.groups[1]?.group === "builtin" &&
          JSON.stringify(firstFiveNames) === JSON.stringify(["plan", "goal", "new", "compact", "fast"]) &&
          !hasRemovedModeCmds &&
          firstFiveHaveRealDesc,
      ),
      JSON.stringify({ groups: slashAudit.groups, firstFive: slashAudit.commands.slice(0, 5), hasRemovedModeCmds }),
    );
    await dispatchKey(renderer, "Escape", "Escape", 27);
    await clearComposerInput(renderer);

    const { failed } = summary("Suite G — Composer `+` Menu, Expert Chip/Avatar/Card, `/plan`/`/goal` & `/` Menu E2E");
    if (failed > 0) process.exitCode = 1;
  } finally {
    if (app) await app.shutdown().catch(() => {});
    await stub.close().catch(() => {});
    harness.cleanup();
  }
}

main().catch((err) => {
  console.error("[Suite G fatal]", err);
  process.exit(1);
});
