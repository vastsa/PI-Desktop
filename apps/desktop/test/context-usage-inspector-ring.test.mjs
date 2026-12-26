/**
 * Component and theme test for ContextUsageInspector's four-tier capacity ring
 * (#3114 AC §13). Runs the real React component, store, i18n catalog, and
 * stylesheets (tokens.css + messages.css) inside Electron so computed colors
 * across dark, light, and custom themes are verified directly.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { ContextUsageInspector } from "../../apps/desktop/src/components/ContextUsageInspector";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

api.getSessionUsageCost = async () => ({
  sessionId: "s1",
  pricedRequests: 1,
  reportedRequests: 1,
  unpricedRequests: 0,
  cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
  providers: [],
});
api.getSession = async () => ({
  session: { id: "s1", title: "s1", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
  messages: [],
  compactions: [],
  hasMoreBefore: false,
  messageStart: 0,
  messageEnd: 0,
});

await i18n.use(initReactI18next).init({
  lng: "en",
  keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false },
});

const now = new Date().toISOString();
useAppStore.setState({
  activeSessionId: "s1",
  sessions: [{ id: "s1", title: "s1", createdAt: now, updatedAt: now }],
  messages: [],
  settings: { contextUsageDisplay: "remaining" },
});

const rootNode = createRoot(document.getElementById("root"));
function check(condition, message) {
  if (!condition) throw new Error(message);
}

function renderWithRemaining(remainingPercent, compactedContextTokens, capped = false) {
  const contextWindow = capped ? 200_000 : 100_000;
  const usedTokens = Math.round(((100 - remainingPercent) / 100) * contextWindow);
  const cacheReadTokens = Math.min(1_000, usedTokens);
  const usage = {
    inputTokens: usedTokens - cacheReadTokens,
    outputTokens: 0,
    cacheReadTokens,
    totalTokens: usedTokens,
  };
  flushSync(() => {
    rootNode.render(
      <ContextUsageInspector
        usage={usage}
        turnUsage={{ inputTokens: 100, outputTokens: 20, totalTokens: 120 }}
        contextWindow={contextWindow}
        ceilingContextWindow={capped ? 1_000_000 : undefined}
        contextWindowPercent={capped ? 20 : undefined}
        tools={[]}
        compactedContextTokens={compactedContextTokens}
      />,
    );
  });
  const el = document.querySelector(".context-inspector");
  const progress = document.querySelector(".context-inspector-ring-progress");
  const value = document.querySelector(".context-inspector-ring-value");
  const trigger = document.querySelector(".context-inspector-trigger");
  return {
    level: el?.getAttribute("data-level"),
    color: el ? getComputedStyle(el).color : "",
    stroke: progress ? getComputedStyle(progress).stroke : "",
    strokeDashoffset: progress?.getAttribute("stroke-dashoffset"),
    label: value?.textContent,
    ariaLabel: trigger?.getAttribute("aria-label"),
  };
}

window.ringProbe = async () => {
  // 1. Exact remaining-percentage boundaries in dark theme (default :root)
  const expected = [
    [31, "comfortable"],
    [30, "caution"],
    [16, "caution"],
    [15, "warning"],
    [11, "warning"],
    [10, "critical"],
    [0, "critical"],
  ];

  for (const [remaining, level] of [[30.4, "comfortable"], [15.4, "caution"], [10.4, "warning"]]) {
    const snap = renderWithRemaining(remaining);
    check(snap.level === level, "rounded severity at " + remaining + ": " + snap.level);
    check(snap.label === Math.round(remaining) + "%", "unexpected label " + snap.label);
  }
  const darkColors = {};
  for (const [remaining, expectedLevel] of expected) {
    const snap = renderWithRemaining(remaining);
    check(snap.level === expectedLevel, "dark remaining=" + remaining + " got " + snap.level + " expected " + expectedLevel);
    check(!Number.isNaN(Number(snap.strokeDashoffset)), "invalid strokeDashoffset at remaining=" + remaining);
    check(snap.label === remaining + "%", "unexpected label " + snap.label);
    darkColors[expectedLevel] = snap.color;
  }
  // All four severity levels resolve to four distinct visible colors in dark theme.
  const darkSet = new Set(Object.values(darkColors));
  check(darkSet.size === 4, "expected 4 distinct dark colors, got " + JSON.stringify(darkColors));

  // 2. Switching between "remaining" and "used" display modes never inverts severity color
  flushSync(() => useAppStore.setState({ settings: { contextUsageDisplay: "used" } }));
  for (const [remaining, expectedLevel] of expected) {
    const snap = renderWithRemaining(remaining);
    check(snap.level === expectedLevel, "used mode remaining=" + remaining + " got " + snap.level + " expected " + expectedLevel);
    check(snap.label === (100 - remaining) + "%", "used mode label mismatch: " + snap.label);
  }
  flushSync(() => useAppStore.setState({ settings: { contextUsageDisplay: "remaining" } }));

  // 3. Compaction releasing context immediately restores ring color
  const afterCompaction = renderWithRemaining(8, 20_000); // 20k / 100k => 80% remaining
  check(afterCompaction.level === "comfortable", "post-compaction ring should recover to comfortable, got " + afterCompaction.level);
  check(afterCompaction.label === "80%", "post-compaction label expected 80%, got " + afterCompaction.label);

  // 4. Light theme (:root[data-theme="light"]) resolves 4 distinct visible semantic colors
  document.documentElement.setAttribute("data-theme", "light");
  const lightColors = {};
  for (const [remaining, expectedLevel] of [[50, "comfortable"], [25, "caution"], [12, "warning"], [5, "critical"]]) {
    const snap = renderWithRemaining(remaining);
    check(snap.level === expectedLevel, "light level mismatch");
    lightColors[expectedLevel] = snap.color;
  }
  check(new Set(Object.values(lightColors)).size === 4, "expected 4 distinct light colors, got " + JSON.stringify(lightColors));

  // 5. Custom theme overriding --ds-caution / --ds-warning / --ds-error / --ds-accent takes effect
  document.documentElement.style.setProperty("--ds-caution", "rgb(180, 150, 10)");
  const customCaution = renderWithRemaining(20);
  check(customCaution.color === "rgb(180, 150, 10)", "custom theme --ds-caution override not respected: " + customCaution.color);
  document.documentElement.style.removeProperty("--ds-caution");
  document.documentElement.removeAttribute("data-theme");

  // 6. Popover opens on click, shows existing window/turn/cost/stats, and adds NO threshold/tick UI
  renderWithRemaining(25);
  document.querySelector(".context-inspector-trigger").click();
  await new Promise((resolve) => setTimeout(resolve, 40));
  const popover = document.querySelector(".context-inspector-popover");
  check(Boolean(popover), "popover did not open on click");
  const popoverText = popover.textContent ?? "";
  check(popoverText.includes("100K") && popoverText.includes("75K"), "popover missing context window ratio");
  check(!/auto[- ]?compact|threshold|until compaction|压缩阈值|距离压缩/i.test(popoverText),
    "popover must not display compaction threshold or remaining-until-compaction: " + popoverText);
  check(!document.querySelector(".context-capacity-track [data-threshold]"), "must not render threshold tick marks");
  renderWithRemaining(13, undefined, true);
  check(popover.textContent.includes("200K (20%)") && popover.textContent.includes("Model ceiling"), "cap and ceiling missing");
  check(popover.querySelector("[data-threshold='170000']") && popover.querySelector("[data-compaction-due]"), "missing PI warning");
  flushSync(() => useAppStore.setState({ settings: { contextStrategy: "codex" } }));
  check(popover.querySelector("[data-threshold='180000']") && !popover.querySelector("[data-compaction-due]"), "Codex threshold did not update");
  renderWithRemaining(25);
  check(!popover.querySelector("[data-threshold]"), "reset kept the capped marker");
  // Escape closes popover
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  check(!document.querySelector(".context-inspector-popover"), "Escape did not close popover");

  flushSync(() => rootNode.unmount());
  return { passed: true, darkColors, lightColors };
};
`;

test("ContextUsageInspector renders 4-tier ring colors across boundaries, display modes, and themes (#3114)", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-context-ring-ui-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    const tokensCss = await readFile(join(root, "apps/desktop/src/styles/tokens.css"), "utf8");
    const messagesCss = await readFile(join(root, "apps/desktop/src/styles/messages.css"), "utf8");
    await writeFile(join(temp, "styles.css"), `${tokensCss}\n${messagesCss}`);
    await writeFile(
      join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="styles.css"><div class="main-pane"><div id="root"></div></div><script type="module" src="renderer.js"></script>',
    );
    await writeFile(
      join(temp, "main.cjs"),
      `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      offscreen: process.platform === "win32" } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("RING_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.ringProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`,
    );
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("RING_PROBE "));
    assert.ok(line, output.slice(-6000));
    const payload = JSON.parse(line.slice("RING_PROBE ".length));
    assert.equal(payload.passed, true);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
