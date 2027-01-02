import assert from "node:assert/strict";
import { waitFor } from "./wait.mjs";

export async function verifyScheduledModule({ task, invoke, evaluate, click, fill, key, send }) {
  const tasks = await invoke("scheduledList");
  const history = await invoke("scheduledListRuns");
  const toggleModule = async (visible) => {
    await evaluate(`document.querySelector('[data-nav="settings"]').click()`);
    await click("Appearance", ".settings-nav-label");
    await click("Scheduled", '[role="switch"]', true);
    await waitFor(async () => (await invoke("settingsGet")).sidebarModules?.scheduled === visible,
      5000, "scheduled module visibility saved");
    await evaluate(`document.querySelector('[data-nav="close-settings"]').click()`);
    await waitFor(() => evaluate(`!!document.querySelector('[data-nav="scheduled"]') === ${visible} && !document.querySelector('.settings-nav-item')`),
      5000, "scheduled navigation follows the module switch");
  };
  await toggleModule(false);
  await evaluate(`document.querySelector('[data-nav="home"]').click()`);
  await click("Search", "button", true);
  await fill(".search-input", "Scheduled");
  await waitFor(() => evaluate(`document.querySelector('.search-dialog')?.innerText.includes('Appearance')`),
    5000, "module setting remains discoverable");
  assert.equal(await evaluate(`[...document.querySelectorAll('.search-item')].some(item =>
    item.querySelector('.search-item-title')?.textContent.trim() === 'Scheduled' && !item.querySelector('.search-item-meta'))`), false);
  await key("Escape", 27);
  const recent = '[data-action="toggle-recent-sessions-collapse"]';
  const recentExpanded = () => evaluate(`document.querySelector('${recent}')?.getAttribute('aria-expanded')`);
  assert.equal(await recentExpanded(), "true");
  await evaluate(`document.querySelector('${recent}').click()`);
  await waitFor(async () => (await recentExpanded()) === "false", 5000, "fold recent sessions");
  assert.equal(await evaluate(`!!document.querySelector('.sidebar-standalone-sessions .sidebar-session-group-body')`), false);
  const previousDocument = await evaluate("performance.timeOrigin");
  await send("Page.reload");
  await waitFor(() => evaluate(`performance.timeOrigin !== ${previousDocument} &&
    !!document.querySelector('[data-nav="settings"]') && !!document.querySelector('${recent}') &&
    !document.querySelector('.startup-splash')`), 30_000, "renderer reload with saved settings");
  await evaluate("window.__PI_DESKTOP__.skipStartupOverlays()");
  assert.equal(await recentExpanded(), "false", "recent sessions stay folded after a reload");
  assert.equal(await evaluate(`!!document.querySelector('[data-nav="scheduled"]')`), false);
  assert.deepEqual(await invoke("scheduledList"), tasks);
  assert.deepEqual(await invoke("scheduledListRuns"), history);
  await toggleModule(true);
  await evaluate(`document.querySelector('[data-nav="scheduled"]').click()`);
  await waitFor(() => evaluate(`!!document.querySelector('.page-title') && document.body.innerText.includes(${JSON.stringify(task.title)})`), 10_000, "same scheduled task restored");
  console.log("PASS scheduled module: hide navigation and search, reload, show unchanged tasks and history");
}
