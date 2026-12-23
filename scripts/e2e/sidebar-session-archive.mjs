export async function checkSessionAutoArchive({ cdp, check, waitFor }) {
  const row = '.thread-item[data-sidebar-session-row="e2e-fold-alpha-4"]';
  const trigger = '.settings-menu-select-trigger[aria-label="Auto-archive after"]';
  const element = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const until = (expression, label) => waitFor(() => cdp.evaluate(expression), label, 12_000);
  const click = async selector => {
    await until(`!!${element(selector)}`, selector);
    await cdp.evaluate(`${element(selector)}.click()`);
  };
  const enter = async (selector, text) => {
    await until(`!!${element(selector)}`, selector);
    await cdp.evaluate(`${element(selector)}.focus()`);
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

  await openSettings();
  check(await cdp.evaluate(`${element(trigger)}.textContent.trim() === 'Off' && !!${element(row)}`),
    "auto-archive defaults to Off and the older session is visible");
  await choose("30 days");
  check(await cdp.evaluate(`!!${element(row)}`), "a 20-day-old conversation stays visible at 30 days");
  await choose("7 days");
  await click(".settings-dialog-close");
  await until(`!${element(row)} && !!${element('.thread-item[data-sidebar-session-row="e2e-fold-alpha-0"]')}`, "only the old row disappears");
  check(true, "shortening the deadline archives the old conversation immediately");

  await press("k", "KeyK", 75, process.platform === "darwin" ? 4 : 2);
  await enter(".search-input", "alpha older");
  await until(`[...document.querySelectorAll('.search-item[title="alpha older"] .search-item-badge')].some(badge => badge.textContent === 'Archived')`, "archived search hit");
  check(true, "a typed search still finds the archived conversation");
  await press("Escape", "Escape", 27);
  await click('[data-action="session-sort"]');
  await click('[data-action="toggle-show-archived"]');
  await click(`${row}.archived [data-action="session-menu"]`);
  await click('[data-action="toggle-session-archive"]');
  await click('[data-action="session-sort"]');
  await click('[data-action="toggle-show-archived"]');
  await until(`!!${element(`${row}:not(.archived)`)}`, "restored row visible without Show archived");
  const reload = async () => {
    const before = await cdp.evaluate("performance.timeOrigin");
    await cdp.send("Page.reload", {});
    await until(`performance.timeOrigin !== ${before} && !!${element(`${row}:not(.archived)`)}`, "restored row after reload");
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
}
