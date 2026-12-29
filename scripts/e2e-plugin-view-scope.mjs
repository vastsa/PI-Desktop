#!/usr/bin/env node
/**
 * Plugin view placement and scope E2E (issue #2472):
 * E2E-PLUGIN-view-scope-follows-project-and-session and
 * E2E-PLUGIN-sidebar-page-is-a-center-route.
 *
 * Launches the production Desktop bundle with a real host-core and the
 * `examples/plugins/view-scope` plugin in an isolated data dir and home. No
 * model is called. Checks read what the user sees: the renderer DOM and the
 * native plugin pages Main actually attaches to the window.
 *
 * Prerequisites: built JS packages, the desktop bundle, Electron, a host-core
 * binary (PI_DESKTOP_HOST_BIN overrides the lookup), and Playwright
 * (PI_TEST_PLAYWRIGHT names it when it is not resolvable from apps/desktop).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { assertDesktopBuild, repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const require = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const { _electron } = require(process.env.PI_TEST_PLAYWRIGHT ?? "playwright");

const root = repositoryRoot();
const configuredRoot = process.env.E2E_ROOT?.trim();
const runRoot = realpathSync(
  configuredRoot ? (mkdirSync(resolve(configuredRoot), { recursive: true }), resolve(configuredRoot))
    : mkdtempSync(join(tmpdir(), "pi-view-scope-e2e-")),
);
const dataDir = join(runRoot, "data");
const homeDir = join(runRoot, "home");
// Project paths in view URLs use forward slashes, including on Windows.
const P = join(runRoot, "alpha").split(sep).join("/");
const Q = join(runRoot, "beta").split(sep).join("/");
const PLUGIN = "demo.view-scope";
const BOARD = `${PLUGIN}/board`;
const PROJECT_BOARD = `${PLUGIN}/project-board`;
const MOD = process.platform === "darwin" ? "Meta" : "Control";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(probe, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    assert(Date.now() < deadline, `timed out waiting for ${label}`);
    await sleep(100);
  }
}

function isolatedEnv(extra = {}) {
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_CACHE_HOME: join(homeDir, ".cache"),
    PI_DESKTOP_DATA_DIR: dataDir,
    PI_DESKTOP_AGENTS_DIR: join(runRoot, "agents"),
    PI_CODING_AGENT_DIR: join(homeDir, ".pi", "agent"),
    ...extra,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

async function seed(hostBin) {
  for (const dir of [P, Q, homeDir]) mkdirSync(dir, { recursive: true });
  const host = new Host(hostBin, dataDir, { quiet: true, env: isolatedEnv() });
  await host.start();
  try {
    await host.call("settings.set", { language: "en" });
    await host.call("plugins.installFromPath", {
      path: join(root, "examples", "plugins", "view-scope"),
      enable: true,
      grantedPermissions: ["ui.view"],
    });
    const ids = {};
    for (const [key, projectPath, title] of [["A", P, "Alpha one"], ["B", P, "Alpha two"], ["C", Q, "Beta one"]]) {
      ids[key] = (await host.call("session.create", { title, mode: "agent", projectPath })).session.id;
      await host.call("session.appendMessage", { sessionId: ids[key], message: {
        id: `scope-message-${key}`, role: "user", content: title, createdAt: new Date().toISOString(),
      } });
    }
    return ids;
  } finally {
    await host.stop();
  }
}

async function drive(app, ids) {
  const shell = await until(async () => {
    for (const page of app.windows()) {
      const ready = await page.evaluate(() => typeof window.__PI_DESKTOP__?.selectSession === "function").catch(() => false);
      if (ready) return page;
    }
    return null;
  }, "desktop shell", 60_000);
  shell.setDefaultTimeout(20_000);
  await shell.locator(".app-shell:not(.app-shell-boot):not(.is-booting)").waitFor();
  await shell.evaluate(() => window.__PI_DESKTOP__.skipStartupOverlays?.());
  for (let i = 0; i < 3; i += 1) {
    await shell.keyboard.press("Escape");
    await sleep(100);
  }

  const sessionRow = (key) => shell.locator(`[data-sidebar-session-row="${ids[key]}"]:not(.recent-project-session)`).first();
  const select = async (key) => {
    if (await shell.locator('.app-shell.sidebar-collapsed').count()) {
      await shell.locator('.sidebar-collapsed .ct-lead button, .sidebar-collapsed [data-nav="toggle-sidebar"]').first().click();
      await shell.locator('.app-shell:not(.sidebar-collapsed)').waitFor();
    }
    // New projects can initially show recent rows while their full group is collapsed.
    if (!(await sessionRow(key).count())) {
      const collapsed = shell.locator('[data-action="toggle-project-collapse"][aria-expanded="false"]');
      for (const button of await collapsed.all()) await button.click();
    }
    const row = sessionRow(key);
    await row.scrollIntoViewIfNeeded();
    await row.click();
    await row.locator('[aria-current="page"]').waitFor();
    await sleep(600);
  };
  const notesPages = (filter) => app.windows().filter((page) => {
    try {
      const url = new URL(page.url());
      return url.pathname.endsWith("/views/notes.html") && filter(url.searchParams);
    } catch {
      return false;
    }
  });
  const waitNotesPage = async (filter, label) => {
    const [page] = await until(() => {
      const pages = notesPages(filter);
      return pages.length ? pages : null;
    }, `${label} page`);
    await page.waitForLoadState("domcontentloaded");
    return page;
  };
  const isProject = (path) => (query) => query.get("piViewScope") === "project" && query.get("piProjectPath") === path;
  const activeTabLabel = () => shell.evaluate(() =>
    document.querySelector('[data-work-panel-tab-id][aria-selected="true"], [data-work-panel-tab-id] [aria-selected="true"]')
      ?.textContent?.trim() ?? null);
  const launch = async (item) => {
    const panelOpen = await shell.evaluate(() => Boolean(document.querySelector(".work-panel-launcher, [data-work-panel-tab-id]")));
    if (!panelOpen) await shell.locator(".app-work-panel-toggle").click();
    const row = shell.locator(`[data-work-panel-launcher-item="${item}"]`);
    if (!(await row.isVisible().catch(() => false))) await shell.locator(".work-panel-new-tab").click();
    await row.click();
  };
  // The plugin pages Main has composited into the window: what is on screen.
  const attached = async () => {
    await sleep(400);
    return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
      .flatMap((window) => window.contentView.children.map((child) => child.webContents?.getURL?.() ?? ""))
      .filter((url) => url.includes("/views/notes.html") || url.includes("/views/board.html")));
  };
  const marker = (page) => page.evaluate(() => window.__scopeMarker).catch(() => null);
  const entry = (ref) => shell.locator(`[data-nav="plugin-view"][data-ref="${ref}"]`);
  const pluginPageRef = () => shell.evaluate(() => document.querySelector("[data-plugin-page]")?.getAttribute("data-plugin-page") ?? null);
  const boardPages = () => app.windows().filter((page) => page.url().includes("/views/board.html"));
  const composerText = () => shell.evaluate(() => {
    const input = document.querySelector(".app-shell .composer-input");
    return input ? (input.value ?? input.textContent) : null;
  });
  const sessionRowCount = () => shell.locator("[data-sidebar-session-row]:not(.recent-project-session)").count();

  // ── E2E-PLUGIN-view-scope-follows-project-and-session ──
  // 1. Project view in A.
  await select("A");
  await launch(`${PLUGIN}/project-notes`);
  const alpha = await waitNotesPage(isProject(P), "alpha project");
  await alpha.locator("#text").fill("unsaved draft");
  await alpha.evaluate(() => { window.__scopeMarker = "alpha-page"; });
  const loadedAt = await alpha.locator("#session").textContent();
  check("project page URL names the project, not the conversation", new URL(alpha.url()).searchParams.get("piSessionId") === null);

  // 2. Same project, other conversation: same page, not reloaded, still on screen.
  await select("B");
  check("switching to B of the same project keeps the project page (no reload)",
    (await marker(alpha)) === "alpha-page" &&
      (await alpha.locator("#text").inputValue().catch(() => null)) === "unsaved draft" &&
      (await alpha.locator("#session").textContent()) === loadedAt);
  {
    const urls = await attached();
    check("B's panel opens on the project view", /Project notes/.test((await activeTabLabel()) ?? "") &&
      urls.length === 1 && urls[0].includes("piViewScope=project") && urls[0].includes(encodeURIComponent(P)), String(await activeTabLabel()));
  }
  check("one page serves the project", notesPages(isProject(P)).length === 1);

  // 3. Another project keeps its own panel, then gets its own page.
  await select("C");
  {
    const urls = await attached();
    check("the alpha page leaves the screen in another project", urls.length === 0, urls.join(","));
  }
  check("another project does not inherit the project tab", !/Project notes/.test((await activeTabLabel()) ?? ""));
  await launch(`${PLUGIN}/project-notes`);
  const beta = await waitNotesPage(isProject(Q), "beta project");
  check("the other project opens its own project page", beta !== alpha);
  check("the alpha page stays alive meanwhile", (await marker(alpha)) === "alpha-page");

  // 4. Session view: one page per conversation.
  await select("A");
  check("back in A, the project view is the same alpha page",
    (await marker(alpha)) === "alpha-page" && (await alpha.locator("#text").inputValue()) === "unsaved draft");
  await launch(`${PLUGIN}/notes`);
  const sessionA = await waitNotesPage((query) => query.get("piViewScope") === "session" && query.get("piSessionId") === ids.A, "session A");
  await select("B");
  await launch(`${PLUGIN}/notes`);
  const sessionB = await waitNotesPage((query) => query.get("piViewScope") === "session" && query.get("piSessionId") === ids.B, "session B");
  check("a session view has one page per conversation",
    sessionA !== sessionB && new URL(sessionB.url()).searchParams.get("piProjectPath") === P);
  await select("A");
  check("A shows its own session tab", /Conversation notes/.test((await activeTabLabel()) ?? ""));
  {
    const urls = await attached();
    check("A's session page is the one on screen", urls.length === 1 && urls[0].includes(`piSessionId=${ids.A}`), urls.join(","));
  }

  // 5. Deleting B releases B's session page only.
  const closed = new Promise((done) => sessionB.once("close", () => done(true)));
  await shell.evaluate(async (id) => {
    const result = await window.piDesktop.invoke(window.piDesktop.channels.invoke.sessionDelete, id);
    if (!result.ok) throw new Error(result.error.message);
  }, ids.B);
  check("deleting B releases B's session page", (await Promise.race([closed, sleep(8_000).then(() => false)])) === true);
  check("deleting B keeps A's session page and the project page", !sessionA.isClosed() && !alpha.isClosed());

  // ── E2E-PLUGIN-sidebar-page-is-a-center-route ──
  // 6. Entries follow the built-in destinations and are not work panel tools.
  const layout = await shell.evaluate(() => {
    const nav = document.querySelector(".sidebar-primary-nav");
    const market = nav?.querySelector('[data-nav="plugins"]');
    const entries = [...(nav?.querySelectorAll('[data-nav="plugin-view"]') ?? [])];
    return {
      refs: entries.map((node) => node.getAttribute("data-ref")),
      afterMarket: Boolean(market) && entries.every((node) => market.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING),
      title: entries[0]?.getAttribute("title") ?? null,
      group: nav?.querySelector(".sidebar-plugin-entries")?.getAttribute("aria-label") ?? null,
    };
  });
  check("sidebar entries follow the built-in destinations in view order",
    layout.afterMarket && layout.refs.join(",") === `${BOARD},${PROJECT_BOARD}` && layout.group === "Plugin pages", JSON.stringify(layout));
  check("an entry's tooltip names the owning plugin", layout.title === "Board · View Scope Demo", String(layout.title));
  await shell.locator(".work-panel-new-tab").click();
  await shell.locator(`[data-work-panel-launcher-item="${PLUGIN}/notes"]`).waitFor();
  const offered = await shell.evaluate(() =>
    [...document.querySelectorAll("[data-work-panel-launcher-item]")].map((node) => node.getAttribute("data-work-panel-launcher-item")));
  await shell.locator(`[data-work-panel-launcher-item="${PLUGIN}/notes"]`).click();
  check("sidebar views are not offered as work panel tabs",
    offered.includes(`${PLUGIN}/notes`) && !offered.includes(BOARD) && !offered.includes(PROJECT_BOARD), offered.join(","));
  await select("A");
  const panelBefore = await attached();

  // 7. Opening a page keeps the conversation behind it.
  const composer = shell.locator(".app-shell .composer-input").first();
  await composer.click();
  await composer.fill("draft kept behind the page");
  const rowsBefore = await sessionRowCount();
  await entry(BOARD).click();
  await until(async () => (await pluginPageRef()) === BOARD, "board page");
  await until(() => boardPages().length > 0, "board page contents");
  check("the entry shows as the current page", (await entry(BOARD).getAttribute("aria-current")) === "page");
  {
    const urls = await attached();
    check("the plugin page fills the center and the work panel steps aside",
      urls.length === 1 && urls[0].includes("/views/board.html"), urls.join(","));
  }
  const header = await shell.evaluate(() => {
    const page = document.querySelector("[data-plugin-page]");
    return [page?.querySelector(".plugin-page-title")?.textContent, page?.querySelector(".plugin-page-owner")?.textContent].join(" / ");
  });
  check("the host draws the page header", header === "Board / View Scope Demo", header);

  // 8. Host overlays are not covered by the native page.
  await shell.evaluate(() => window.__PI_DESKTOP__.setPage("settings"));
  {
    const urls = await attached();
    check("Settings hides the plugin page", urls.length === 0, urls.join(","));
  }
  await shell.keyboard.press("Escape");
  {
    const urls = await until(async () => {
      const current = await attached();
      return current.length ? current : null;
    }, "plugin page after Settings", 5_000).catch(() => []);
    check("closing Settings restores the plugin page", urls.length === 1 && urls[0].includes("/views/board.html"), urls.join(","));
  }

  // 9. A second click returns to the conversation as it was.
  await entry(BOARD).click();
  await until(async () => (await pluginPageRef()) === null, "conversation");
  await sessionRow("A").locator('[aria-current="page"]').waitFor();
  check("a second click returns to the same conversation with its draft",
    (await composerText()) === "draft kept behind the page" && (await sessionRowCount()) === rowsBefore);
  {
    const urls = await attached();
    check("the work panel comes back unchanged", urls.join(",") === panelBefore.join(","), urls.join(","));
  }
  check("the project page survived the round trip", (await marker(alpha)) === "alpha-page");

  // 10. Back / forward restore which page was open.
  await shell.evaluate(() => document.activeElement?.blur());
  await shell.keyboard.press(`${MOD}+BracketRight`);
  await until(async () => (await pluginPageRef()) === BOARD, "forward to board", 5_000).catch(() => {});
  check("forward reopens the plugin page", (await pluginPageRef()) === BOARD);
  await shell.keyboard.press(`${MOD}+BracketLeft`);
  await until(async () => (await pluginPageRef()) === null, "back to chat", 5_000).catch(() => {});
  check("back returns to the conversation", (await pluginPageRef()) === null && (await composerText()) === "draft kept behind the page");

  // 11. A project-scoped sidebar page follows the current project.
  await entry(PROJECT_BOARD).click();
  await until(async () => (await pluginPageRef()) === PROJECT_BOARD, "project board");
  // Live pages share a small LRU budget, so the project overview may replace
  // an older page; what matters is the page on screen.
  const attachedWith = (needle, label) => until(async () => {
    const urls = await attached();
    return urls.length === 1 && urls[0].includes(needle) ? urls : null;
  }, label).catch(async () => attached());
  {
    const urls = await attachedWith(`piViewScope=project&piProjectPath=${encodeURIComponent(P)}`, "alpha project overview");
    check("a project sidebar page shows the current project's page",
      urls.length === 1 && urls[0].includes(`piViewScope=project&piProjectPath=${encodeURIComponent(P)}`), urls.join(","));
  }
  await select("C");
  await entry(PROJECT_BOARD).click();
  await until(async () => (await pluginPageRef()) === PROJECT_BOARD, "project board in beta");
  {
    const urls = await attachedWith(`piProjectPath=${encodeURIComponent(Q)}`, "beta project overview");
    check("in another project it shows that project's page",
      urls.length === 1 && urls[0].includes(`piViewScope=project&piProjectPath=${encodeURIComponent(Q)}`), urls.join(","));
  }
  await select("A");

  // 12. Fast switching leaves no stale page on screen.
  await entry(BOARD).click();
  await entry(PROJECT_BOARD).click();
  await entry(BOARD).click();
  await shell.locator('[data-nav="plugins"]').click();
  await sleep(800);
  {
    const urls = await attached();
    check("fast switching ends on the last destination with no stale plugin page",
      (await pluginPageRef()) === null && (await shell.locator('[data-nav="plugins"].active, [data-nav="plugins"][aria-current="page"]').count()) === 1 && urls.length === 0,
      urls.join(","));
  }
  await select("A");

  // 13. A page whose plugin is disabled leaves the screen and the history.
  await entry(BOARD).click();
  await until(async () => (await pluginPageRef()) === BOARD, "board before disabling");
  await shell.evaluate(async (id) => {
    const result = await window.piDesktop.invoke(window.piDesktop.channels.invoke.pluginDisable, id);
    if (result && result.ok === false) throw new Error(result.error.message);
  }, PLUGIN);
  await until(async () => (await pluginPageRef()) === null && (await entry(BOARD).count()) === 0, "disabled plugin page gone");
  {
    const urls = await attached();
    check("disabling the plugin returns to the conversation and removes its entries",
      urls.length === 0 && (await sessionRow("A").locator('[aria-current="page"]').count()) === 1, urls.join(","));
  }
  await shell.keyboard.press(`${MOD}+BracketLeft`);
  await sleep(400);
  await shell.keyboard.press(`${MOD}+BracketRight`);
  await sleep(400);
  check("back / forward cannot reopen the disabled page", (await pluginPageRef()) === null && boardPages().length === 0);
}

async function main() {
  const hostBin = resolveHostBinary();
  const { electronBinary } = resolveElectronBinary(root);
  assertDesktopBuild(root);
  const ids = await seed(hostBin);
  const app = await _electron.launch({
    executablePath: electronBinary,
    args: [`--user-data-dir=${join(runRoot, "profile")}`, "."],
    cwd: join(root, "apps", "desktop"),
    env: isolatedEnv({ PI_DESKTOP_HOST_BIN: hostBin, ELECTRON_RENDERER_URL: "", PI_DESKTOP_START_MAXIMIZED: "0" }),
    timeout: 60_000,
  });
  const configuredTimeout = Number(process.env.E2E_TIMEOUT_MS || 240_000);
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 240_000;
  let timer;
  try {
    await Promise.race([
      drive(app, ids),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`drive exceeded ${timeoutMs}ms`)), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    // A hung close must not keep the runner alive.
    const kill = setTimeout(() => app.process().kill("SIGKILL"), 5_000);
    await app.close().catch(() => {});
    clearTimeout(kill);
  }
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`FAIL plugin view scope E2E runner — ${error?.stack || error}`);
}
const passed = results.filter((result) => result.ok).length;
console.log(`SUMMARY ${passed}/${results.length} passed`);
if (failed || passed !== results.length || results.length === 0) {
  process.exitCode = 1;
  console.error(`E2E artifacts retained at ${runRoot}`);
} else if (process.env.E2E_KEEP_ARTIFACTS !== "1" && !configuredRoot) {
  rmSync(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
} else {
  console.error(`E2E artifacts retained at ${runRoot}`);
}
