const counters = ["ScriptDuration", "RecalcStyleDuration", "LayoutDuration", "TaskDuration"];

async function metrics(cdp) {
  const { metrics } = await cdp.send("Performance.getMetrics");
  return Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
}

async function profile(cdp, steps, run) {
  let elements = 0;
  const { promise: completed, resolve: finish } = Promise.withResolvers();
  const collect = event => {
    const { method, params } = JSON.parse(event.data);
    if (method === "Tracing.tracingComplete") finish();
    if (method !== "Tracing.dataCollected") return;
    for (const entry of params.value) {
      if (entry.name === "UpdateLayoutTree" && entry.args?.elementCount > 0) {
        elements += entry.args.elementCount;
      }
    }
  };
  cdp.ws.addEventListener("message", collect);
  try {
    await cdp.send("Tracing.start", { categories: "devtools.timeline", transferMode: "ReportEvents" });
    const before = await metrics(cdp);
    let after;
    try {
      await run();
      after = await metrics(cdp);
    } finally {
      await cdp.send("Tracing.end");
    }
    await completed;
    return {
      styleElementsPerStep: Math.round(elements / steps),
      ...Object.fromEntries(counters.map(key => [key, Math.round((after[key] - before[key]) * 1000)])),
    };
  } finally {
    cdp.ws.removeEventListener("message", collect);
  }
}

export async function checkSidebarResize({ cdp, check, waitFor, rig, measure, clickSidebarToggle }) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1160, height: 800, deviceScaleFactor: 0, mobile: false,
  });
  await rig("window.__PI_DESKTOP__.setWorkPanelWidth(300); window.__PI_DESKTOP__.openWorkPanel()");
  await waitFor(async () => (await measure()).panel === 300, "work panel ready");
  await cdp.send("Performance.enable");
  const sidebar = ".sidebar-resize-handle";
  const panel = ".work-panel-resize";
  const stored = () => cdp.evaluate('localStorage.getItem("pi.desktop.sidebarWidth")');
  const press = async key => {
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key });
  };
  const drag = async (selector, gesture) => {
    const { startX, startY, width } = await cdp.evaluate(`(() => {
      const handle = document.querySelector('${selector}');
      const box = handle.getBoundingClientRect();
      const startX = box.x + (document.querySelector('.work-panel.is-maximized') ? 1 : box.width / 2);
      const startY = box.y + box.height / 2;
      const target = document.elementFromPoint(startX, startY);
      if (target !== handle) throw Error('Blocked by ' + target?.className);
      return { startX, startY, width: Number(handle.getAttribute('aria-valuenow')) };
    })()`);
    const mouse = (type, delta) => cdp.send("Input.dispatchMouseEvent", {
      type, x: startX + delta, y: startY, button: "left",
      buttons: type === "mouseReleased" ? 0 : 1, clickCount: type === "mouseMoved" ? 0 : 1,
    });
    let delta = 0;
    await mouse("mousePressed", delta);
    try {
      await gesture(async (change, expected = width + change) => {
        delta = selector === sidebar ? change : -change;
        await mouse("mouseMoved", delta);
        if (expected === null) return;
        await cdp.evaluate(`(async () => {
          const handle = document.querySelector('${selector}');
          const dock = handle.closest('aside');
          for (let attempt = 0; attempt < 60; attempt++) {
            await new Promise(requestAnimationFrame);
            if (Number(handle.getAttribute('aria-valuenow')) === ${expected} &&
              Math.round(dock.getBoundingClientRect().width) === ${expected}) return;
          }
          throw Error('Expected ${selector} width ${expected}, got ' + dock.getBoundingClientRect().width);
        })()`);
      });
    } finally {
      await mouse("mouseReleased", delta);
    }
  };
  const initial = await measure();
  const steps = 32;
  const rows = await cdp.evaluate('document.querySelectorAll(".sidebar .thread-item").length');
  check(rows > 0 && initial.sidebar === 275, "populated sidebar starts at default width", `rows=${rows}`);
  for (const selector of [sidebar, panel]) {
    await drag(selector, async move => {
      await move(3);
      await move(0);
      const result = await profile(cdp, steps, async () => {
        for (let step = 1; step <= steps; step++) {
          await move(3 * Math.min(step, steps - step));
        }
      });
      console.log(`Resize metrics (ms): ${JSON.stringify({ selector, steps, ...result })}`);
      if (selector === sidebar) {
        const size = await cdp.evaluate('document.querySelector(".app-shell").querySelectorAll("*").length');
        check(result.styleElementsPerStep > 0 && result.styleElementsPerStep < size / 2,
          "steady sidebar drag avoids shell-wide style recalculation", `shell elements=${size}`);
        check(await stored() === null, "preview never persists in-flight widths");
      }
    });
  }
  await drag(sidebar, async move => {
    await move(30);
    const live = await measure();
    check(live.main === initial.main - 30 && live.panel === initial.panel, "chat follows the drag without moving the panel");
  });
  check(await stored() === "305", "release commits the selected width");
  await drag(sidebar, async move => {
    await move(-90, 240);
    check(await cdp.evaluate('document.querySelector(".sidebar-body").offsetWidth === 240'),
      "the content shrinks with the preview instead of retaining the committed minimum");
    await press("Escape");
    await waitFor(async () => (await measure()).sidebar === 305, "Escape restores the starting width");
  });
  check(await stored() === "305", "cancel leaves the preferred width intact");
  await drag(sidebar, async move => {
    await move(-50);
    await move(-160, null);
    await waitFor(async () => (await measure()).sidebar === null, "drag below threshold collapses sidebar");
  });
  await clickSidebarToggle();
  check((await measure()).sidebar === 305 && await stored() === "305", "collapse and reopen restore the last commit");
  await drag(sidebar, async move => {
    await move(160, 409);
    check((await measure()).main === 451, "the live cap preserves chat and keeps the sidebar open");
    await press("Escape");
    await waitFor(async () => (await measure()).sidebar === 305, "cancel at the live cap");
  });
  await press("ArrowLeft");
  await waitFor(async () => (await measure()).sidebar === 289, "keyboard resize after cancellation");
  check(await stored() === "289", "keyboard changes commit immediately");
  await cdp.evaluate(`document.querySelector('${sidebar}').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  await waitFor(async () => (await measure()).sidebar === 275, "double-click reset");
  check(await stored() === "275", "double-click restores the default width");

  await rig("window.__PI_DESKTOP__.setWorkPanelWidth(500)");
  await waitFor(async () => (await measure()).sidebar === null, "automatic collapse");
  await clickSidebarToggle();
  const reopened = await measure();
  await drag(sidebar, async move => {
    await move(-18);
    const live = await measure();
    check(live.main === 460 && live.panel === reopened.panel + 18, "narrowing the sidebar repays borrowed panel width live");
    await press("Escape");
    await waitFor(async () => (await measure()).sidebar === reopened.sidebar, "cancel restores the starting width", 3000);
    check((await measure()).panel === reopened.panel, "cancel restores the original loan");
  });
  await cdp.evaluate('document.querySelector(".work-panel-maximize").click()');
  await waitFor(async () => (await measure()).main === null, "maximized panel");
  await drag(sidebar, async move => {
    await move(24);
    const live = await measure();
    check(live.sidebar + live.panel === live.windowWidth, "maximized panel tracks the sidebar without a gap");
  });
  check(await stored() === "299", "maximized preview commits the final width");
}
