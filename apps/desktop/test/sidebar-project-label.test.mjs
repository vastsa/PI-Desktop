import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const desktop = join(root, "apps/desktop");
const run = promisify(execFile);

test("sidebar project and temporary labels share the trailing meta slot with session actions", {
  skip: process.platform === "linux" && !process.env.DISPLAY && "Electron requires a display",
}, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-sidebar-project-label-"));
  try {
    await build({
      configFile: false,
      root: desktop,
      base: "./",
      logLevel: "error",
      plugins: [tailwindcss()],
      esbuild: { jsx: "automatic" },
      resolve: {
        alias: [
          { find: /^@pi-desktop\/shared$/, replacement: join(root, "packages/shared/src/index.ts") },
          { find: /^@pi-desktop\/i18n$/, replacement: join(root, "packages/i18n/src/index.ts") },
        ],
      },
      build: {
        outDir: temp,
        target: "esnext",
        cssCodeSplit: false,
        rollupOptions: {
          input: join(desktop, "test/fixtures/sidebar-project-label.tsx"),
          output: {
            format: "iife",
            inlineDynamicImports: true,
            entryFileNames: "sidebar.js",
            assetFileNames: "assets/[name][extname]",
          },
        },
      },
    });
    await writeFile(join(temp, "index.html"), `<!doctype html>
      <html lang="en" data-platform="${process.platform}"><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:">
      <link rel="stylesheet" href="assets/style.css"><div id="root"></div><script defer src="sidebar.js"></script>`);
    await writeFile(join(temp, "main.cjs"), `
const assert = require("node:assert/strict");
const { app, BrowserWindow } = require("electron");
const { join } = require("node:path");
app.setPath("userData", join(__dirname, "profile"));

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false, width: 1040, height: 720, useContentSize: true,
    webPreferences: { sandbox: true, backgroundThrottling: false, offscreen: true, spellcheck: false },
  });
  const wc = win.webContents;
  const evaluate = (code) => wc.executeJavaScript(code);
  const raf = () => evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
  const waitFor = async (expr, label, timeoutMs = 3000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await evaluate(expr)) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("Timed out waiting for: " + label);
  };
  const inspectRow = (selector) => evaluate(\`(() => {
    const row = document.querySelector(\${JSON.stringify(selector)});
    if (!row) throw new Error("Missing row: " + \${JSON.stringify(selector)});
    const title = row.querySelector(".thread-item-title");
    const meta = row.querySelector(".thread-item-meta");
    const project = row.querySelector(".thread-item-project");
    const date = row.querySelector(".thread-item-last-reply");
    const more = row.querySelector('[data-action="session-menu"]');
    const rowRect = row.getBoundingClientRect();
    const titleRect = title.getBoundingClientRect();
    const metaRect = meta.getBoundingClientRect();
    const moreRect = more.getBoundingClientRect();
    const labelEl = project ?? date;
    const labelRect = labelEl ? labelEl.getBoundingClientRect() : null;
    const labelStyle = labelEl ? getComputedStyle(labelEl) : null;
    const moreStyle = getComputedStyle(more);
    return {
      rowWidth: rowRect.width,
      rowRight: rowRect.right,
      hasDataProjectLabel: row.hasAttribute("data-project-label"),
      titleLeft: titleRect.left,
      titleWidth: titleRect.width,
      titleScrollWidth: title.scrollWidth,
      titleClientWidth: title.clientWidth,
      metaWidth: metaRect.width,
      metaMenuOpen: meta.classList.contains("is-menu-open"),
      labelInMeta: Boolean(labelEl && labelEl.parentElement === meta),
      moreInMeta: Boolean(more && more.parentElement === meta),
      labelText: labelEl?.textContent?.trim() ?? "",
      labelRight: labelRect?.right ?? -1,
      labelTrailingInset: labelRect ? rowRect.right - labelRect.right : -1,
      labelScrollWidth: labelEl?.scrollWidth ?? 0,
      labelClientWidth: labelEl?.clientWidth ?? 0,
      labelOpacity: labelStyle?.opacity ?? "missing",
      labelVisibility: labelStyle?.visibility ?? "missing",
      moreRight: moreRect.right,
      moreCenterX: Math.round(moreRect.left + moreRect.width / 2),
      moreCenterY: Math.round(moreRect.top + moreRect.height / 2),
      moreOpacity: moreStyle.opacity,
      morePointerEvents: moreStyle.pointerEvents,
      mainCenterX: Math.round(titleRect.left + Math.min(titleRect.width, 40) / 2),
      mainCenterY: Math.round(titleRect.top + titleRect.height / 2),
    };
  })()\`);
  const moveTo = async (x, y) => {
    wc.sendInputEvent({ type: "mouseMove", x, y });
    await raf();
  };
  const clickAt = async (x, y) => {
    wc.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
    wc.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    await raf();
  };
  const parkPointer = () => moveTo(900, 100);
  const waitForLabelState = async (selector, opacity, visibility, moreOpacity, morePointerEvents, label) => {
    try {
      await waitFor(\`(() => {
        const row = document.querySelector(\${JSON.stringify(selector)});
        const label = row?.querySelector(".thread-item-project");
        const more = row?.querySelector('[data-action="session-menu"]');
        if (!label || !more) return false;
        const ls = getComputedStyle(label);
        const ms = getComputedStyle(more);
        return ls.opacity === \${JSON.stringify(opacity)}
          && ls.visibility === \${JSON.stringify(visibility)}
          && ms.opacity === \${JSON.stringify(moreOpacity)}
          && ms.pointerEvents === \${JSON.stringify(morePointerEvents)};
      })()\`, label);
    } catch (error) {
      const diag = await evaluate(\`(() => {
        const sidebar = document.querySelector(".sidebar");
        const row = document.querySelector(\${JSON.stringify(selector)});
        const label = row?.querySelector(".thread-item-project");
        const more = row?.querySelector('[data-action="session-menu"]');
        const title = row?.querySelector(".thread-item-title");
        const tr = title?.getBoundingClientRect();
        const hit = tr ? document.elementFromPoint(tr.left + Math.min(tr.width, 40) / 2, tr.top + tr.height / 2) : null;
        return {
          blur: sidebar?.getAttribute("data-window-blur"),
          hover: row?.matches(":hover"),
          focusWithin: row?.matches(":focus-within"),
          hitTag: hit?.tagName,
          hitClass: hit?.className,
          labelOpacity: label ? getComputedStyle(label).opacity : "missing",
          labelVisibility: label ? getComputedStyle(label).visibility : "missing",
          moreOpacity: more ? getComputedStyle(more).opacity : "missing",
          morePointerEvents: more ? getComputedStyle(more).pointerEvents : "missing",
        };
      })()\`);
      throw new Error(error.message + " diag=" + JSON.stringify(diag));
    }
  };

  await win.loadFile(join(__dirname, "index.html"));
  await evaluate("window.sidebarProbe.then(() => true)");
  wc.focus();
  await evaluate("void Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => true })");
  await evaluate("window.dispatchEvent(new Event('focus'))");
  await parkPointer();

  const datedSelector = '.sidebar-session-groups [data-sidebar-session-row="project-dated"]';
  const datedRest = await inspectRow(datedSelector);
  assert.ok(datedRest.labelInMeta && datedRest.moreInMeta, "dated row uses meta slot");

  const labelRows = [
    '.sidebar-pinned-sessions [data-sidebar-session-row="pinned-project"]',
    '.sidebar-pinned-sessions [data-sidebar-session-row="pinned-temp"]',
    '.sidebar-standalone-sessions [data-sidebar-session-row="recent-long-title"]',
    '.sidebar-standalone-sessions [data-sidebar-session-row="recent-temp"]',
  ];

  // 1. At rest: label shares the meta slot flush at the trailing edge, matching dated rows.
  for (const selector of labelRows) {
    const rest = await inspectRow(selector);
    assert.equal(rest.hasDataProjectLabel, false, selector + " must not use data-project-label");
    assert.ok(rest.labelInMeta && rest.moreInMeta, selector + " label and more share meta");
    assert.equal(rest.labelOpacity, "1", selector + " label visible at rest");
    assert.equal(rest.labelVisibility, "visible", selector + " label visibility at rest");
    assert.equal(rest.moreOpacity, "0", selector + " more hidden at rest");
    assert.equal(rest.morePointerEvents, "none", selector + " more inert at rest");
    assert.ok(
      Math.abs(rest.labelRight - rest.moreRight) <= 1,
      selector + " label flush with trailing more slot: " + JSON.stringify(rest),
    );
    assert.ok(
      Math.abs(rest.labelTrailingInset - datedRest.labelTrailingInset) <= 1,
      selector + " trailing inset matches dated row: " + JSON.stringify({ rest, datedRest }),
    );
  }

  // 2. Hover hides both project names and temporary labels without shifting the title.
  for (const selector of [
    '.sidebar-pinned-sessions [data-sidebar-session-row="pinned-project"]',
    '.sidebar-standalone-sessions [data-sidebar-session-row="recent-long-title"]',
    '.sidebar-standalone-sessions [data-sidebar-session-row="recent-temp"]',
  ]) {
    await parkPointer();
    await waitForLabelState(selector, "1", "visible", "0", "none", selector + " rest");
    const before = await inspectRow(selector);
    await moveTo(before.mainCenterX, before.mainCenterY);
    await waitForLabelState(selector, "0", "hidden", "1", "auto", selector + " hover");
    const after = await inspectRow(selector);
    assert.ok(
      Math.abs(after.titleLeft - before.titleLeft) <= 0.5 &&
      Math.abs(after.titleWidth - before.titleWidth) <= 0.5,
      selector + " title must not shift on hover: " + JSON.stringify({ before, after }),
    );
  }

  // 3. Window blur restores hovered label when menu is closed; open menu keeps label hidden.
  const tempSelector = '.sidebar-standalone-sessions [data-sidebar-session-row="recent-temp"]';
  const tempRow = await inspectRow(tempSelector);
  await moveTo(tempRow.mainCenterX, tempRow.mainCenterY);
  await waitForLabelState(tempSelector, "0", "hidden", "1", "auto", "temp hover before blur");
  await evaluate("window.dispatchEvent(new Event('blur'))");
  await waitForLabelState(tempSelector, "1", "visible", "0", "none", "temp restored on window blur");

  await evaluate("window.dispatchEvent(new Event('focus'))");
  await moveTo(tempRow.mainCenterX, tempRow.mainCenterY);
  await waitForLabelState(tempSelector, "0", "hidden", "1", "auto", "temp hover after focus");
  await clickAt(tempRow.moreCenterX, tempRow.moreCenterY);
  await waitFor(
    "Boolean(document.querySelector('.sidebar-row-menu[role=menu]'))",
    "session menu opens",
  );
  await parkPointer();
  const menuOpenState = await inspectRow(tempSelector);
  assert.equal(menuOpenState.metaMenuOpen, true, "meta marks menu open");
  await waitForLabelState(tempSelector, "0", "hidden", "1", "auto", "temp stays hidden with menu open");

  wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
  wc.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
  await waitFor(
    "!document.querySelector('.sidebar-row-menu[role=menu]')",
    "session menu closes on Escape",
  );
  // Escape restores focus to the More trigger, so focus-within keeps actions visible until blur.
  await waitForLabelState(tempSelector, "0", "hidden", "1", "auto", "temp stays hidden while focus returns to More");
  await evaluate("document.activeElement instanceof HTMLElement && document.activeElement.blur()");
  await waitForLabelState(tempSelector, "1", "visible", "0", "none", "temp returns after menu closes and blurs");

  // 4. Keyboard focus hides project label and reveals actions; blur restores it.
  const longTitleSelector = '.sidebar-standalone-sessions [data-sidebar-session-row="recent-long-title"]';
  await evaluate(\`document.querySelector(\${JSON.stringify(longTitleSelector + " .thread-item-main")}).focus()\`);
  await waitForLabelState(longTitleSelector, "0", "hidden", "1", "auto", "long-title focus");
  await evaluate("document.activeElement instanceof HTMLElement && document.activeElement.blur()");
  await waitForLabelState(longTitleSelector, "1", "visible", "0", "none", "long-title blur");

  // 5. Width priority & 40% cap.
  const longTitleRow = await inspectRow(longTitleSelector);
  assert.ok(
    longTitleRow.labelScrollWidth <= longTitleRow.labelClientWidth + 1,
    "short project label stays untruncated: " + JSON.stringify(longTitleRow),
  );
  assert.ok(
    longTitleRow.titleScrollWidth > longTitleRow.titleClientWidth,
    "long session title ellipsizes: " + JSON.stringify(longTitleRow),
  );

  const longProjectSelector = '.sidebar-standalone-sessions [data-sidebar-session-row="recent-long-project"]';
  const longProjectRow = await inspectRow(longProjectSelector);
  assert.ok(
    longProjectRow.metaWidth <= longProjectRow.rowWidth * 0.4 + 1,
    "meta slot capped at 40% of row width: " + JSON.stringify(longProjectRow),
  );
  assert.ok(
    longProjectRow.labelScrollWidth > longProjectRow.labelClientWidth,
    "overlong project label ellipsizes: " + JSON.stringify(longProjectRow),
  );
  assert.ok(
    longProjectRow.titleWidth > 40,
    "session title stays visible next to capped project label: " + JSON.stringify(longProjectRow),
  );

  // 6. Selecting a temporary session row still works.
  await parkPointer();
  await clickAt(tempRow.mainCenterX, tempRow.mainCenterY);
  const calls = await evaluate("window.sidebarProbe.then((probe) => probe.calls)");
  assert.deepEqual(calls, ["recent-temp"]);

  // 7. Refresh mounted session rows across local midnight without a session update.
  const times = await evaluate("window.sidebarProbe.then((probe) => probe.checkSessionTimes())");
  assert.deepEqual(times.before, ["Just now", "5 minutes ago", "2 hours ago", "yesterday", "7 days ago", "Oct 8"]);
  assert.deepEqual(times.after, ["1 minute ago", "6 minutes ago", "2 hours ago", "2 days ago", "Oct 9", "Oct 8"]);
  assert.deepEqual(times.hidden, [], "disabling Session time removes the labels");
  assert.equal(times.activeTimers, 0, "disabling Session time stops the minute clock");

  console.log(JSON.stringify({
    verified: true,
    datedTrailingInset: datedRest.labelTrailingInset,
    longProjectMetaRatio: Number((longProjectRow.metaWidth / longProjectRow.rowWidth).toFixed(3)),
    longProjectTitleWidth: Math.round(longProjectRow.titleWidth),
  }));
}).then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const { stdout } = await run(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env, timeout: 30_000,
    });
    const metrics = JSON.parse(stdout.trim());
    assert.equal(metrics.verified, true);
    t.diagnostic(stdout.trim());
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
