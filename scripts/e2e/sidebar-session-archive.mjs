import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function checkSessionAutoArchive({ cdp, check, waitFor, sidebarSeed, closedArchive = false, artifactDir }) {
  const capture = async name => {
    if (!artifactDir) return;
    await mkdir(artifactDir, { recursive: true });
    const image = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await writeFile(join(artifactDir, `${name}.png`), Buffer.from(image.data, "base64"));
  };
  const archiveToggle = '[data-action="toggle-archive-visibility"]';
  const row = '.thread-item[data-sidebar-session-row="e2e-fold-alpha-4"]';
  const trigger = '.settings-menu-select-trigger[aria-label="Auto-archive after"]';
  const element = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const until = (expression, label) => waitFor(() => cdp.evaluate(expression), label, 12_000);
  const click = async selector => {
    await until(`!!${element(selector)}`, selector);
    await cdp.evaluate(`${element(selector)}.click()`);
  };
  const clickArchiveToggle = async () => {
    let point;
    await waitFor(async () => {
      point = await cdp.evaluate(`(() => {
        const button = ${element(archiveToggle)};
        if (!button) return null;
        button.scrollIntoView({ block: "nearest" });
        const box = button.getBoundingClientRect();
        const x = Math.round(box.left + box.width / 2);
        const y = Math.round(box.top + box.height / 2);
        const hit = document.elementFromPoint(x, y);
        return hit === button || button.contains(hit) ? { x, y } : null;
      })()`);
      return point !== null;
    }, "the archive toggle is reachable by pointer", 12_000);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.send("Input.dispatchMouseEvent", {
        type, ...point, button: "left", clickCount: 1, buttons: type === "mousePressed" ? 1 : 0,
      });
    }
  };
  const enter = async (selector, text) => {
    await until(`!!${element(selector)}`, selector);
    await cdp.evaluate(`${element(selector)}.focus(); ${element(selector)}.select()`);
    await cdp.send("Input.insertText", { text });
  };
  const openSettings = async () => {
    await click('[data-nav="settings"]');
    await enter(".settings-search", "Auto-archive after");
    const behavior = `[...document.querySelectorAll('.settings-nav-item')].find(item => item.textContent.trim() === 'Behavior')`;
    await until(`!!${behavior}`, "search finds Behavior");
    await cdp.evaluate(`${behavior}.click()`);
    await until(`!!${element(trigger)}`, "auto-archive setting in Behavior");
  };
  const choose = async label => {
    await click(trigger);
    const option = `[...document.querySelectorAll('.settings-menu-select-option')].find(item => item.textContent.trim() === ${JSON.stringify(label)})`;
    await until(`!!${option}`, `archive option ${label}`);
    await cdp.evaluate(`${option}.click()`);
    await until(`${element(trigger)}?.textContent.trim() === ${JSON.stringify(label)}`, `saved ${label}`);
  };
  const press = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ["keyDown", "keyUp"]) {
      await cdp.send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode, modifiers });
    }
  };

  // The focused run includes archived history from a non-retained project.
  // It remains searchable but cannot be revealed by the sidebar filter.
  await until(`!!${element(row)}`, "sidebar history loaded");
  await capture("no-revealable-archive");
  check(await cdp.evaluate(`!${element(archiveToggle)}`),
    closedArchive ? "closed project history alone does not show an archive toggle" : "no archived items means no archive toggle");
  if (closedArchive) {
    await press("k", "KeyK", 75, process.platform === "darwin" ? 4 : 2);
    await enter(".search-input", "closed project archive probe");
    await until(`[...document.querySelectorAll('.search-item[title="closed project archive probe"] .search-item-badge')].some(badge => badge.textContent === 'Archived')`, "closed project history remains searchable");
    check(true, "archived history in a closed project is still available through search");
    await press("Escape", "Escape", 27);
    await until(`!${element(".search-input")}`, "closed history search dismissed");
  }

  await openSettings();
  check(await cdp.evaluate(`${element(trigger)}.textContent.trim() === 'Off' && !!${element(row)}`),
    "auto-archive defaults to Off and the older session is visible");
  await choose("30 days");
  check(await cdp.evaluate(`!!${element(row)}`), "a 20-day-old conversation stays visible at 30 days");
  await choose("7 days");
  await click(".settings-dialog-close");
  await until(`!${element(row)} && !!${element('.thread-item[data-sidebar-session-row="e2e-fold-alpha-0"]')}`, "only the old row disappears");
  check(true, "shortening the deadline archives the old conversation immediately");
  await capture("archived-hidden");
  await until(`(() => { const button = ${element(archiveToggle)}; if (!button) return false; const rect = button.getBoundingClientRect(); const style = getComputedStyle(button); return rect.width > 0 && rect.height > 0 && style.visibility === "visible" && Number(style.opacity) > 0 && button.getAttribute("aria-pressed") === "false"; })()`, "archive toggle visible without opening sort");
  check(true, "archived conversations have a visible direct entry");

  await press("k", "KeyK", 75, process.platform === "darwin" ? 4 : 2);
  await enter(".search-input", "alpha older");
  await until(`[...document.querySelectorAll('.search-item[title="alpha older"] .search-item-badge')].some(badge => badge.textContent === 'Archived')`, "archived search hit");
  check(true, "a typed search still finds the archived conversation");
  await press("Escape", "Escape", 27);
  await clickArchiveToggle();
  await until(`${element(archiveToggle)}?.getAttribute("aria-pressed") === "true" && !!${element(`${row}.archived`)}`, "direct archive entry reveals the archived row");
  check(true, "the direct entry reveals archived conversations");
  await capture("archived-visible");
  await click(`${row}.archived [data-action="session-menu"]`);
  await click('[data-action="toggle-session-archive"]');
  await clickArchiveToggle();
  await until(`!${element(archiveToggle)} || ${element(archiveToggle)}?.getAttribute("aria-pressed") === "false"`, "archive view hidden again");
  await until(`!!${element(`${row}:not(.archived)`)}`, "restored row visible without Show archived");
  const reload = async () => {
    const before = await cdp.evaluate("performance.timeOrigin");
    await cdp.send("Page.reload", {});
    await until(`performance.timeOrigin !== ${before} && !!${element(`${row}:not(.archived)`)}`, "restored row after reload");
    await cdp.evaluate(`window.__PI_DESKTOP__?.skipStartupOverlays?.()`);
  };
  await reload();
  await openSettings();
  check(await cdp.evaluate(`${element(trigger)}.textContent.trim() === '7 days'`),
    "manual restoration survives a startup scan with the saved deadline");
  await choose("Off");
  await reload();
  await openSettings();
  check(await cdp.evaluate(`${element(trigger)}.textContent.trim() === 'Off'`), "Off clears the saved deadline across reloads");
  await click(".settings-dialog-close");

  if (sidebarSeed) {
    // Gamma is retained and empty: archiving it cannot create an archived
    // session, so this exercises the retained-project branch independently.
    const project = `[data-sidebar-project-group=${JSON.stringify(sidebarSeed.paths.gamma)}]`;
    await click(`${project} .project-more`);
    await click('[data-action="toggle-project-archive"]');
    await until(`!${element(project)} && !!${element(archiveToggle)}`, "only the retained project is archived");
    check(true, "a retained archived project alone shows the direct toggle");
    await clickArchiveToggle();
    await until(`!!${element(`${project}.archived`)} && ${element(archiveToggle)}?.getAttribute("aria-pressed") === "true"`, "archived project revealed");
    check(true, "the direct toggle reveals a retained archived project");
    await cdp.evaluate(`${element(project)}.scrollIntoView({ block: "nearest" })`);
    await capture("archived-project-visible");
    await click(`${project} .project-more`);
    await click('[data-action="toggle-project-archive"]');
    await until(`!!${element(`${project}:not(.archived)`)} && ${element(archiveToggle)}?.getAttribute("aria-pressed") === "true"`, "restored project with filter still on");
    check(true, "the active filter remains available after restoring the last visible archive");
    await clickArchiveToggle();
    await until(`!${element(archiveToggle)}`, "empty archive filter hidden again");
    check(true, "the entry disappears once the filter is off and nothing is revealable");
  }
}
