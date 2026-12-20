#!/usr/bin/env node
/**
 * Typography axes acceptance (D343): interface, reply, and code typography are
 * three independent settings, verified in the production Desktop.
 *
 * A custom property resolves its `var()` references where it is declared, so
 * the reply ramp has to be re-declared inside the reply scope for
 * `--font-scale-reply` to reach it. Source-contract tests cannot see that, so
 * this suite seeds an isolated Host with a conversation that shows an AI reply
 * plus a fenced code block, boots the built Desktop against it, drives the real
 * Appearance settings, measures the computed family and size of the chrome,
 * the reply prose, the code inside that reply, and the prompt bubble, and
 * relaunches once to prove the stored interface scale does not re-couple the
 * reply after a restart. A second, pre-split Host profile (only `fontScale`,
 * no `typographyAxesVersion`) proves the one-time legacy pin keeps the
 * transcript size it rendered at and lets go once a reply size is chosen.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { assertDesktopBuild, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { waitFor } from "./e2e/wait.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "pi-typography-axes-"));
const project = join(directory, "Typography workspace");
const data = join(directory, "data");
const home = join(directory, "home");
const binary = resolveHostBinary();
assertDesktopBuild(root);
await mkdir(home);
const isolation = {
  HOME: home,
  USERPROFILE: home,
  PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
  PI_DESKTOP_AGENTS_DIR: join(home, ".agents"),
  APPDATA: join(home, "AppData", "Roaming"),
  LOCALAPPDATA: join(home, "AppData", "Local"),
};
const REPLY_MARKDOWN = [
  "## Reply typography",
  "",
  "This paragraph is the reply body: it must follow the reply font and the reply type scale, not the interface ones.",
  "",
  "```typescript",
  "const reply = { font: \"code\", size: \"reply\" };",
  "```",
].join("\n");
let sessionId;

/** Seed an isolated Host profile with one typography conversation. */
async function seedProfile({ project: projectDir, dataDir, settings }) {
  await mkdir(projectDir, { recursive: true });
  const host = new Host(binary, dataDir, { env: isolation });
  try {
    await host.start();
    await host.call("workspace.set", { path: projectDir });
    await host.call("settings.set", {
      language: "en",
      theme: "dark",
      autoGenerateTitle: false,
      ...settings,
    });
    const { session } = await host.call("session.create", {
      title: "Typography axes",
      mode: "agent",
      projectPath: projectDir,
    });
    for (const [index, message] of [
      { role: "user", content: "Which font renders this prompt?" },
      { role: "assistant", content: REPLY_MARKDOWN },
    ].entries()) {
      await host.call("session.appendMessage", {
        sessionId: session.id,
        message: {
          id: randomUUID(),
          role: message.role,
          content: message.content,
          createdAt: new Date(1700000000000 + index * 1000).toISOString(),
          status: "complete",
        },
      });
    }
    return session.id;
  } finally {
    await host.stop();
  }
}

const { appDir, electronBinary } = resolveElectronBinary(root);
let output = "";
const report = { steps: [], ok: false };
let diagnose = null;

/**
 * Boot the built Desktop against one seeded profile on a fresh debug port and
 * attach to its window. `close` waits for the process to exit, so the restart
 * and legacy-profile phases can bring another launch up.
 */
async function launchDesktop({ dataDir, profileDir }) {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const env = {
    ...process.env,
    ...isolation,
    PI_DESKTOP_DATA_DIR: dataDir,
    PI_DESKTOP_HOST_BIN: binary,
    ELECTRON_RENDERER_URL: "",
    PI_DESKTOP_START_MAXIMIZED: "0",
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(
    electronBinary,
    [`--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`, "."],
    { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      output += chunk;
    });
  }
  let target;
  await waitFor(
    async () => {
      try {
        target = (
          await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
        ).find(
          (entry) =>
            entry.type === "page" &&
            entry.url.includes("index.html") &&
            !entry.url.includes("plugin-launcher"),
        );
        return Boolean(target);
      } catch {
        return false;
      }
    },
    60_000,
    "production Desktop page",
  );
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await once(socket, "open");
  let sequence = 0;
  const pending = new Map();
  socket.onmessage = ({ data: message }) => {
    const response = JSON.parse(message);
    const entry = pending.get(response.id);
    if (!entry) return;
    pending.delete(response.id);
    clearTimeout(entry.timer);
    if (response.error) entry.reject(new Error(JSON.stringify(response.error)));
    else entry.resolve(response.result);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(
        () => {
          pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        },
        30_000,
      );
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const response = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (response.exceptionDetails) {
      throw new Error(JSON.stringify(response.exceptionDetails));
    }
    return response.result.value;
  };
  return {
    evaluate,
    async close() {
      socket.close();
      if (child.exitCode !== null) return;
      const closed = once(child, "close");
      child.kill("SIGKILL");
      await Promise.race([closed, delay(5_000)]);
    },
  };
}

sessionId = await seedProfile({ project, dataDir: data, settings: {} });
let desktop = await launchDesktop({
  dataDir: data,
  profileDir: join(directory, "profile"),
});
let evaluate = desktop.evaluate;
try {

  /** Failure diagnostics: what the app actually showed when a step timed out. */
  diagnose = () =>
    evaluate(`(() => ({
      settingsNavItems: document.querySelectorAll(".settings-nav-item").length,
      settingsButton: document.querySelector('[data-nav="settings"]')?.className ?? null,
      dialogs: [...document.querySelectorAll('[role="dialog"], .overlay, .dialog')].map((entry) => entry.className).slice(0, 8),
      bodyText: document.body.innerText.slice(0, 300),
    }))()`);

  const rowSelector = (title) =>
    `[...document.querySelectorAll(".settings-row")].find((row) => row.querySelector(".settings-row-title")?.textContent.trim() === ${JSON.stringify(title)})`;

  /**
   * Computed typography of the four surfaces this feature splits. `chrome` is
   * an interface label, `reply` the AI answer body, `code` the fenced block
   * inside that answer, and `user` the prompt bubble.
   */
  const measure = () =>
    evaluate(`(() => {
      const read = (selector) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const style = getComputedStyle(element);
        return { family: style.fontFamily.replace(/["']/g, "").toLowerCase(), size: parseFloat(style.fontSize) };
      };
      return {
        chrome: read(".settings-nav-item .settings-nav-label"),
        reply: read(".message-row.assistant .prose-chat p"),
        code: read(".message-row.assistant .prose-chat .code-block pre code"),
        user: read(".message-row.user .message-bubble"),
      };
    })()`);

  const near = (actual, expected, tolerance = 0.05) =>
    Math.abs(actual - expected) <= tolerance;

  /** Wait for a measurement to match, then record it as a step boundary. */
  const expectTypography = async (name, check) => {
    let last;
    await waitFor(
      async () => {
        last = await measure();
        try {
          check(last);
          return true;
        } catch {
          return false;
        }
      },
      10_000,
      name,
    ).catch((error) => {
      throw new Error(
        `${name}: ${error.message}\nmeasured ${JSON.stringify(last)}`,
      );
    });
    report.steps.push({ name, measured: last });
  };

  const clickSidebarSession = async () => {
    const selector = `[data-sidebar-session-row="${sessionId}"]`;
    await waitFor(
      () => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`),
      60_000,
      "seeded sidebar session",
    );
    await evaluate(
      `document.querySelector(${JSON.stringify(selector)}).click(), true`,
    );
    await waitFor(
      () =>
        evaluate(
          `Boolean(document.querySelector(".message-row.assistant .prose-chat pre code") && document.querySelector(".message-row.user .message-bubble"))`,
        ),
      45_000,
      "assistant reply with a code block and a prompt bubble",
    );
  };

  // A fresh profile has no usable model, so the first-run guide opens and
  // holds the settings overlay pending. Skip it the way a reader would, then
  // let the settings request land.
  const openAppearance = async () => {
    let guideSkipped = false;
    await evaluate(`document.querySelector('[data-nav="settings"]').click(), true`);
    await waitFor(
      async () => {
        if (await evaluate(`Boolean(document.querySelector(".startup-guide-dialog"))`)) {
          if (!guideSkipped) {
            guideSkipped = true;
            await evaluate(
              `document.querySelector(".startup-guide-header button")?.click(), true`,
            );
          }
          return false;
        }
        return evaluate(`Boolean(document.querySelector(".settings-nav-item"))`);
      },
      45_000,
      "settings destinations",
    );
    await evaluate(`(() => {
      const item = [...document.querySelectorAll(".settings-nav-item")].find((entry) => entry.querySelector(".settings-nav-label")?.textContent.trim() === "Appearance");
      if (!item) throw new Error("Appearance destination missing");
      item.click();
      return true;
    })()`);
    await waitFor(
      () =>
        evaluate(
          `document.querySelectorAll(".settings-row .settings-segment").length >= 2 && document.querySelectorAll(".settings-font-trigger").length >= 3`,
        ),
      30_000,
      "Appearance font rows",
    );
  };

  const chooseSizePreset = async (title, label) => {
    await evaluate(`(() => {
      const row = ${rowSelector(title)};
      if (!row) throw new Error("settings row missing: " + ${JSON.stringify(title)});
      const item = [...row.querySelectorAll(".settings-segment-item")].find((entry) => entry.textContent.trim() === ${JSON.stringify(label)});
      if (!item) throw new Error("size preset missing: " + ${JSON.stringify(label)});
      item.click();
      return true;
    })()`);
    await waitFor(
      () =>
        evaluate(`(() => {
          const row = ${rowSelector(title)};
          const item = row && [...row.querySelectorAll(".settings-segment-item")].find((entry) => entry.textContent.trim() === ${JSON.stringify(label)});
          return Boolean(item && item.getAttribute("aria-checked") === "true");
        })()`),
      10_000,
      `${title} → ${label}`,
    );
  };

  /**
   * Pick an installed family through the real picker. Returns the family name,
   * so the caller can assert which surface moved.
   */
  const pickFontFamily = async (title, familyIndex) => {
    await evaluate(`(() => {
      const row = ${rowSelector(title)};
      if (!row) throw new Error("settings row missing: " + ${JSON.stringify(title)});
      row.querySelector(".settings-font-trigger").click();
      return true;
    })()`);
    await waitFor(
      () =>
        evaluate(
          `document.querySelectorAll(".settings-font-menu .settings-font-item").length > 1`,
        ),
      20_000,
      `installed families in the ${title} picker`,
    );
    const families = await evaluate(
      `[...document.querySelectorAll(".settings-font-menu .settings-font-item .settings-font-item-label")].map((entry) => entry.textContent.trim()).filter((label) => label !== "System default")`,
    );
    const family = families[familyIndex % families.length];
    assert.ok(family, `no installed family available for ${title}`);
    await evaluate(`(() => {
      const item = [...document.querySelectorAll(".settings-font-menu .settings-font-item")].find((entry) => entry.querySelector(".settings-font-item-label").textContent.trim() === ${JSON.stringify(family)});
      if (!item) throw new Error("family option missing: " + ${JSON.stringify(family)});
      item.click();
      return true;
    })()`);
    await waitFor(
      () =>
        evaluate(
          `!document.querySelector(".settings-font-menu")`,
        ),
      10_000,
      `${title} picker closing`,
    );
    return family;
  };

  await clickSidebarSession();
  await openAppearance();

  // Every axis starts at the built-in stack and 100%.
  const baseline = await measure();
  for (const [surface, value] of Object.entries(baseline)) {
    assert.ok(value, `baseline surface missing: ${surface}`);
  }
  report.baseline = baseline;
  /** The measurement the previous step settled on. */
  const previous = () => report.steps.at(-1)?.measured ?? baseline;

  // 1. Interface text size moves chrome only. This runs before the reply scale
  //    is ever touched, so it proves the default too: on a profile that never
  //    stored a reply scale, the reply does not follow the interface slider.
  await chooseSizePreset("Interface text size", "Trenta");
  await expectTypography("interface scale leaves the reply surface alone", (now) => {
    assert.ok(near(now.chrome.size, baseline.chrome.size * 1.25), "interface text must follow the interface scale");
    assert.ok(near(now.reply.size, baseline.reply.size), "interface scale must not rescale the reply body");
    assert.ok(near(now.code.size, baseline.code.size), "interface scale must not rescale code inside the reply");
    assert.ok(near(now.user.size, baseline.user.size), "interface scale must not rescale the prompt bubble");
  });
  const interfaceOnly = report.steps.at(-1).measured;

  // 2. Reply text size moves the reply body, the code inside it, and the
  //    prompt bubble — and nothing in the interface.
  await chooseSizePreset("Reply text size", "Venti");
  await expectTypography("reply scale enlarges the reply surface only", (now) => {
    assert.ok(near(now.reply.size, baseline.reply.size * 1.15), "reply body must follow the reply scale");
    assert.ok(near(now.code.size, baseline.code.size * 1.15), "code inside the reply must follow the reply scale");
    assert.ok(near(now.user.size, baseline.user.size * 1.15), "the prompt bubble must follow the reply scale");
    assert.ok(near(now.chrome.size, interfaceOnly.chrome.size), "interface text must not follow the reply scale");
  });

  // 3. Reply back to the default: the reply returns to its baseline size while
  //    the interface keeps the scale chosen above.
  await chooseSizePreset("Reply text size", "Grande");
  await expectTypography("reply scale returns to 100% independently", (now) => {
    assert.ok(near(now.reply.size, baseline.reply.size), "reply body must return to 100%");
    assert.ok(near(now.code.size, baseline.code.size), "code inside the reply must return to 100%");
    assert.ok(near(now.chrome.size, interfaceOnly.chrome.size), "the interface scale must stay where it was set");
  });

  // 4. Three independent families: each picker must reach only its own surface.
  const interfaceFamily = await pickFontFamily("Font", 0);
  await expectTypography("interface font reaches chrome only", (now) => {
    assert.ok(now.chrome.family.includes(interfaceFamily.toLowerCase()), "chrome must use the interface family");
    assert.equal(now.reply.family, baseline.reply.family, "the reply body must keep its own family");
    assert.equal(now.code.family, baseline.code.family, "code must keep the code family");
    assert.equal(now.user.family, baseline.user.family, "the prompt bubble must keep its own family");
  });

  const replyFamily = await pickFontFamily("Reply font", 1);
  assert.notEqual(replyFamily, interfaceFamily, "the reply pick must differ from the interface pick");
  await expectTypography("reply font reaches the reply surface only", (now) => {
    assert.ok(now.reply.family.includes(replyFamily.toLowerCase()), "the reply body must use the reply family");
    assert.ok(now.user.family.includes(replyFamily.toLowerCase()), "the prompt bubble must use the reply family");
    assert.equal(now.chrome.family, previous().chrome.family, "chrome must keep the interface family");
    assert.ok(!now.code.family.includes(replyFamily.toLowerCase()), "code must not follow the reply family");
  });

  const codeFamily = await pickFontFamily("Code font", 2);
  assert.ok(
    codeFamily !== interfaceFamily && codeFamily !== replyFamily,
    "the code pick must differ from the other two",
  );
  await expectTypography("code font reaches code only", (now) => {
    assert.ok(now.code.family.includes(codeFamily.toLowerCase()), "code must use the code family");
    assert.ok(now.reply.family.includes(replyFamily.toLowerCase()), "the reply body must keep the reply family");
    assert.equal(now.chrome.family, previous().chrome.family, "chrome must keep the interface family");
  });

  // 5. Restart the app on the same profile: the reply scale this build wrote
  //    explicitly (100%) stays in charge, so the stored interface scale (125%)
  //    does not drag the reply with it one launch later.
  await desktop.close();
  desktop = await launchDesktop({
    dataDir: data,
    profileDir: join(directory, "profile"),
  });
  evaluate = desktop.evaluate;
  await clickSidebarSession();
  await openAppearance();
  await expectTypography("after a restart the reply stays detached from the interface scale", (now) => {
    assert.ok(near(now.chrome.size, interfaceOnly.chrome.size), "the interface scale must persist across a restart");
    assert.ok(near(now.reply.size, baseline.reply.size), "the reply body must keep its own scale after a restart");
    assert.ok(near(now.code.size, baseline.code.size), "code inside the reply must keep its own scale after a restart");
    assert.ok(near(now.user.size, baseline.user.size), "the prompt bubble must keep its own scale after a restart");
  });

  // 6. A document written before the reply axis existed (only `fontScale`, no
  //    `typographyAxesVersion`) keeps the transcript size it rendered at: the
  //    reply scale is pinned to that stored interface scale once, and a later
  //    interface change no longer moves it.
  await desktop.close();
  const legacyData = join(directory, "legacy-data");
  sessionId = await seedProfile({
    project: join(directory, "Legacy workspace"),
    dataDir: legacyData,
    settings: { fontScale: 1.25 },
  });
  desktop = await launchDesktop({
    dataDir: legacyData,
    profileDir: join(directory, "legacy-profile"),
  });
  evaluate = desktop.evaluate;
  await clickSidebarSession();
  await openAppearance();
  await expectTypography("a pre-split document pins the transcript to its stored interface scale", (now) => {
    assert.ok(near(now.chrome.size, baseline.chrome.size * 1.25), "the legacy interface scale applies to chrome");
    assert.ok(near(now.reply.size, baseline.reply.size * 1.25), "the legacy reply keeps the scale it rendered at");
    assert.ok(near(now.code.size, baseline.code.size * 1.25), "code inside a legacy reply keeps that scale");
    assert.ok(near(now.user.size, baseline.user.size * 1.25), "the legacy prompt bubble keeps that scale");
  });
  await chooseSizePreset("Interface text size", "Venti");
  await expectTypography("a pinned legacy reply stays put when the interface scale moves", (now) => {
    assert.ok(near(now.chrome.size, baseline.chrome.size * 1.15), "the interface scale follows its new value");
    assert.ok(near(now.reply.size, baseline.reply.size * 1.25), "the pinned reply stays at the legacy scale");
    assert.ok(near(now.code.size, baseline.code.size * 1.25), "pinned code stays at the legacy scale");
    assert.ok(near(now.user.size, baseline.user.size * 1.25), "the pinned prompt bubble stays at the legacy scale");
  });
  await chooseSizePreset("Reply text size", "Grande");
  await expectTypography("choosing a reply size replaces the legacy pin", (now) => {
    assert.ok(near(now.reply.size, baseline.reply.size), "reply returns to 100%");
    assert.ok(near(now.code.size, baseline.code.size), "code returns to 100%");
    assert.ok(near(now.user.size, baseline.user.size), "the prompt bubble returns to 100%");
    assert.ok(near(now.chrome.size, baseline.chrome.size * 1.15), "the interface keeps 115%");
  });

  report.ok = true;
  console.log("TYPOGRAPHY_AXES " + JSON.stringify(report));
} catch (error) {
  if (diagnose) report.diagnostics = await diagnose().catch(() => null);
  console.error("TYPOGRAPHY_AXES " + JSON.stringify({ ...report, ok: false, error: String(error && error.stack ? error.stack : error) }));
  console.error(output.slice(-4000));
  process.exitCode = 1;
} finally {
  await desktop?.close();
  // Windows keeps a killed Electron profile locked for a moment; retry rather
  // than fail a suite whose assertions already settled.
  await rm(directory, {
    recursive: true,
    force: true,
    maxRetries: 20,
    retryDelay: 250,
  }).catch((error) => {
    console.error("temporary profile could not be removed: " + error.message);
  });
}
