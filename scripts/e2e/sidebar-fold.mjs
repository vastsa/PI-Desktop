import { setTimeout as delay } from "node:timers/promises";

export async function checkSidebarFold({ cdp, check, waitFor, sidebarSeed, clickSidebarToggle }) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1360, height: 1100, deviceScaleFactor: 1, mobile: false,
  });
  const groupSelector = (key) =>
    `[data-sidebar-project-group=${JSON.stringify(key)}]`;

  const FOLD_PROBE = (key) => `(() => {
    const section = document.querySelector(${JSON.stringify(groupSelector(key))});
    const body = section?.querySelector(".sidebar-session-group-body.project") ?? null;
    if (!body) return null;
    const clip = section.querySelector(".sidebar-session-group-clip");
    const list = section.querySelector(".sidebar-session-group-list");
    const next = section.nextElementSibling;
    const rows = body.querySelectorAll("[data-sidebar-session-row]");
    const lastRow = rows.length > 0
      ? rows[rows.length - 1]
      : body.querySelector(".sidebar-session-empty");
    const style = getComputedStyle(body);
    const box = body.getBoundingClientRect();
    return {
      now: performance.now(),
      key: section.getAttribute("data-sidebar-project-group"),
      nextKey: next?.getAttribute("data-sidebar-project-group") ?? null,
      collapsed: body.classList.contains("collapsed"),
      inert: body.hasAttribute("inert"),
      ariaHidden: body.getAttribute("aria-hidden"),
      display: style.display,
      gridRows: style.gridTemplateRows,
      transitionProperty: style.transitionProperty,
      transitionDuration: style.transitionDuration,
      height: box.height,
      bottom: box.bottom,
      opacity: Number(style.opacity),
      rows: rows.length,
      timeHeaders: body.querySelectorAll(".sidebar-time-group-header").length,
      dateLabels: body.querySelectorAll(".thread-item-last-reply").length,
      emptyState: !!body.querySelector(".sidebar-session-empty"),
      clipMinHeight: clip ? getComputedStyle(clip).minHeight : null,
      clipOverflowY: clip ? getComputedStyle(clip).overflowY : null,
      listGap: list ? getComputedStyle(list).rowGap : null,
      listPadTop: list ? getComputedStyle(list).paddingTop : null,
      listPadBottom: list ? getComputedStyle(list).paddingBottom : null,
      // The scroller's own gap between two groups.
      gapToNext: next
        ? Math.round((next.getBoundingClientRect().top - box.bottom) * 100) / 100
        : null,
      // The 8px tail the rhythm promises: the last row (or the empty state) to
      // the next group's header, which is the group's own 7px inset plus that
      // 1px scroller gap.
      lastRowBottom: lastRow ? lastRow.getBoundingClientRect().bottom : null,
      contentTail:
        next && lastRow
          ? Math.round(
              (next.getBoundingClientRect().top -
                lastRow.getBoundingClientRect().bottom) * 100) / 100
          : null,
    };
  })()`;

  // A trusted pointer click, so the app's own hit testing and the row's click
  // path both run. The button is scrolled into view and the point is confirmed
  // to hit it before the press.
  const toggleProjectGroup = async (key) => {
    const deadline = Date.now() + 3_000;
    let target = null;
    while (Date.now() < deadline) {
      target = await cdp.evaluate(`(() => {
        const control = document.querySelector(${JSON.stringify(groupSelector(key) + " .sidebar-session-group-title")});
        if (!control) return null;
        control.scrollIntoView({ block: "nearest" });
        const box = control.getBoundingClientRect();
        const x = Math.round(box.left + box.width / 2);
        const y = Math.round(box.top + box.height / 2);
        const hit = document.elementFromPoint(x, y);
        return { x, y, hit: !!hit && (hit === control || control.contains(hit)), target: hit?.className };
      })()`);
      if (target?.hit) break;
      await delay(100);
    }
    if (!target) throw new Error(`sidebar group ${key} has no title control`);
    if (!target.hit) {
      throw new Error(`sidebar group ${key} title is not hittable at ${target.x},${target.y}: ${target.target}`);
    }
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: target.x,
      y: target.y,
      button: "left",
      clickCount: 1,
      buttons: 1,
    });
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: target.x,
      y: target.y,
      button: "left",
      clickCount: 1,
      buttons: 0,
    });
  };

  // The fold's own transition events are the duration evidence; wall clock
  // sampled from this side measures the polling loop, not the animation.
  const startFoldTrace = (key) =>
    cdp.evaluate(`(() => {
      const section = document.querySelector(${JSON.stringify(groupSelector(key))});
      const body = section.querySelector(".sidebar-session-group-body.project");
      if (window.__piFoldTrace) {
        body.removeEventListener("transitionrun", window.__piFoldTrace.onRun);
        body.removeEventListener("transitionend", window.__piFoldTrace.onEnd);
      }
      const trace = { start: performance.now(), runs: [], ends: [] };
      const isFold = (event) => event.propertyName === "grid-template-rows";
      trace.onRun = (event) => {
        if (isFold(event)) trace.runs.push(Math.round(performance.now() - trace.start));
      };
      trace.onEnd = (event) => {
        if (!isFold(event)) return;
        trace.ends.push({
          // Transition events report seconds.
          ranMs: Math.round(event.elapsedTime * 1000),
          atMs: Math.round(performance.now() - trace.start),
        });
      };
      body.addEventListener("transitionrun", trace.onRun);
      body.addEventListener("transitionend", trace.onEnd);
      window.__piFoldTrace = trace;
      return true;
    })()`);

  // Projected to plain values: the trace holds listeners, which do not survive
  // the return-by-value boundary.
  const readFoldTrace = () =>
    cdp.evaluate(`({ runs: window.__piFoldTrace.runs, ends: window.__piFoldTrace.ends })`);

  // Read from the outside rather than from a page timer: an occluded Electron
  // window throttles requestAnimationFrame, while `Runtime.evaluate` keeps
  // resolving the interpolated value for as long as the transition runs.
  const sampleFold = async (key, steps, togglesAt) => {
    await startFoldTrace(key);
    const frames = [];
    for (let step = 0; step < steps; step += 1) {
      if (togglesAt.includes(step)) await toggleProjectGroup(key);
      const frame = await cdp.evaluate(FOLD_PROBE(key));
      if (!frame) throw new Error(`sidebar group ${key} is not rendered`);
      frames.push(frame);
      await delay(8);
    }
    return { frames, trace: await readFoldTrace() };
  };

  await cdp.send("Page.enable");
  const previousDocument = await cdp.evaluate("performance.timeOrigin");
  await cdp.send("Page.reload", {});
  const reloadDeadline = Date.now() + 90_000;
  let reloadState = null;
  while (Date.now() < reloadDeadline) {
    reloadState = await cdp
      .evaluate(`(() => ({
        reloaded: performance.timeOrigin !== ${previousDocument},
        splash: !!document.querySelector(".startup-splash"),
        sidebar: !!document.querySelector(".sidebar"),
        keys: [...document.querySelectorAll("[data-sidebar-project-group]")].map((el) => el.getAttribute("data-sidebar-project-group")),
      }))()`)
      .catch((error) => ({ error: String(error.message).slice(0, 160) }));
    const keys = reloadState.keys ?? [];
    if (
      reloadState.reloaded && sidebarSeed.keys.every((key) => keys.includes(key)) &&
      reloadState.splash === false
    ) {
      break;
    }
    await delay(200);
  }
  // The assertion is that the seeded groups are back, not that the sidebar
  // holds exactly those: the flow above this point can leave a project of its
  // own, and the fold checks address the seeded groups by key.
  const reloadedKeys = reloadState?.keys ?? [];
  check(
    reloadState?.reloaded && reloadState.splash === false &&
      sidebarSeed.keys.every((key) => reloadedKeys.includes(key)),
    "the seeded project groups are back after a renderer reload",
    JSON.stringify(reloadState),
  );
  if (reloadState?.sidebar === false) {
    await clickSidebarToggle();
  }
  await cdp.evaluate("window.__PI_DESKTOP__.skipStartupOverlays()");

  const [alpha, beta, gamma] = await Promise.all(
    [sidebarSeed.paths.alpha, sidebarSeed.paths.beta, sidebarSeed.paths.gamma].map(
      (key) => cdp.evaluate(FOLD_PROBE(key)),
    ),
  );
  const betaKey = sidebarSeed.paths.beta;

  check(
    alpha?.display === "grid" &&
      alpha.gridRows !== "0px" &&
      alpha.clipMinHeight === "0px" &&
      alpha.clipOverflowY === "hidden" &&
      alpha.listGap === "1px" &&
      alpha.listPadTop === "2px" &&
      alpha.listPadBottom === "7px",
    "a project group folds as a three-layer grid, not a max-height box",
    JSON.stringify({ alpha, beta, gamma }),
  );
  check(
    alpha?.rows === 5 && alpha.timeHeaders === 0 && alpha.dateLabels === 5 && alpha.height > 0,
    "the seeded multi-row group stays flat and shows a date for every session",
    JSON.stringify(alpha),
  );
  check(
    beta?.rows === 1 && beta.height > 0 && beta.timeHeaders === 0 && beta.dateLabels === 1,
    "a one-row group folds the same way",
    JSON.stringify(beta),
  );
  check(
    gamma?.rows === 0 && gamma.emptyState === true && gamma.height > 0,
    "an empty group folds its empty state like any other content",
    JSON.stringify(gamma),
  );
  check(
    alpha?.opacity === 1 &&
      alpha.transitionProperty === "grid-template-rows" &&
      alpha.transitionDuration === "0.2s" &&
      alpha.inert === false &&
      alpha.ariaHidden === "false",
    "the grid transition is the only motion and opacity never animates",
    JSON.stringify(alpha),
  );
  // The 8px tail is measurable only against a following group. The last group
  // in the list has no neighbour, so it is proven from the group's own geometry
  // instead — either layout is valid, and neither assertion depends on how many
  // other projects the run happens to leave behind.
  const seededTails = [alpha, beta, gamma].map((group) =>
    group.nextKey
      ? Math.abs(group.contentTail - 8) < 0.6
      : group.contentTail === null &&
        group.listPadBottom === "7px" &&
        group.clipMinHeight === "0px" &&
        group.clipOverflowY === "hidden",
  );
  check(
    alpha.nextKey === betaKey &&
      beta.nextKey === sidebarSeed.paths.gamma &&
      seededTails.every(Boolean),
    "the group's 7px inset plus the 1px scroller gap read as an 8px tail, empty state included",
    JSON.stringify({
      next: [alpha.nextKey, beta.nextKey, gamma.nextKey],
      tails: [alpha.contentTail, beta.contentTail, gamma.contentTail],
      tailsOk: seededTails,
    }),
  );

  const listBudgets = await cdp.evaluate(`(() => {
    const measure = (body) => {
      if (!body) return null;
      const rows = [...body.querySelectorAll("[data-sidebar-session-row]")];
      const box = body.getBoundingClientRect();
      return {
        display: getComputedStyle(body).display,
        maxHeight: parseFloat(getComputedStyle(body).maxHeight),
        clientHeight: body.clientHeight,
        scrollHeight: body.scrollHeight,
        rows: rows.length,
        rowsInside:
          rows.filter((row) => row.getBoundingClientRect().bottom <= box.bottom + 0.5)
            .length,
      };
    };
    const pinned = measure(document.querySelector(".sidebar-session-group-body.pinned"));
    return {
      standalone: measure(document.querySelector(".sidebar-session-group-body.standalone")),
      pinned,
      pinnedBudget: Math.min(233, window.innerHeight * 0.3),
    };
  })()`);
  check(
    listBudgets.standalone?.display === "flex" &&
      listBudgets.standalone?.maxHeight === 146 &&
      listBudgets.standalone.rowsInside === 5,
    "the standalone list keeps its flex column and five-row default",
    JSON.stringify(listBudgets.standalone),
  );
  check(
    listBudgets.pinned?.display === "flex" &&
      listBudgets.pinned.rows === sidebarSeed.pinnedSessionIds.length &&
      Math.abs(listBudgets.pinned.clientHeight - listBudgets.pinnedBudget) <= 1 &&
      listBudgets.pinned.scrollHeight > listBudgets.pinned.clientHeight &&
      listBudgets.pinned.rowsInside === 8,
    "the seeded pinned list holds eight rows inside its 233px budget and scrolls the rest",
    JSON.stringify({ pinned: listBudgets.pinned, budget: listBudgets.pinnedBudget }),
  );
  const pinnedScrolled = await cdp.evaluate(`(() => {
    const body = document.querySelector(".sidebar-session-group-body.pinned");
    if (!body) return null;
    body.scrollTop = body.scrollHeight;
    const rows = [...body.querySelectorAll("[data-sidebar-session-row]")];
    const box = body.getBoundingClientRect();
    const last = rows[rows.length - 1];
    return {
      scrollTop: body.scrollTop,
      lastRowFullyInside:
        last.getBoundingClientRect().bottom <= box.bottom + 0.5 &&
        last.getBoundingClientRect().top >= box.top - 0.5,
    };
  })()`);
  check(
    pinnedScrolled !== null &&
      pinnedScrolled.scrollTop > 0 &&
      pinnedScrolled.lastRowFullyInside === true,
    "the pinned list scrolls to its last row inside the budget",
    JSON.stringify(pinnedScrolled),
  );

  const { frames: collapsedFrames, trace: collapseTrace } = await sampleFold(
    sidebarSeed.paths.alpha,
    40,
    [3],
  );
  const restHeight = collapsedFrames[2].height;
  const settled = collapsedFrames[collapsedFrames.length - 1];
  const midFrames = collapsedFrames.filter(
    (frame) => frame.height > 0.5 && frame.height < restHeight - 0.5,
  );
  let reversed = false;
  for (let index = 1; index < collapsedFrames.length; index += 1) {
    if (collapsedFrames[index].height > collapsedFrames[index - 1].height + 0.75) {
      reversed = true;
    }
  }
  check(
    midFrames.length >= 4 && !reversed,
    "the collapse paints a continuous multi-frame height ramp with no plateau",
    `mid-frames=${midFrames.length} heights=${collapsedFrames.map((f) => Math.round(f.height)).join(",")}`,
  );
  check(
    Math.abs(restHeight - alpha.height) < 0.6 &&
      settled.height <= 0.5 &&
      settled.gridRows === "0px",
    "the fold reaches its full height and closes completely",
    `rest=${restHeight} settled=${settled.height}`,
  );
  check(
    collapseTrace.runs.length === 1 &&
      collapseTrace.ends.length === 1 &&
      Math.abs(collapseTrace.ends[0].ranMs - 200) <= 10,
    "the fold is one transition that runs for the declared 200ms",
    JSON.stringify(collapseTrace),
  );
  check(
    collapsedFrames.every((frame) => frame.opacity === 1),
    "opacity stays 1 for every frame of the fold — the rows are clipped, not faded",
    JSON.stringify([...new Set(collapsedFrames.map((f) => f.opacity))]),
  );
  check(
    settled.gapToNext !== null &&
      Math.abs(settled.gapToNext - 1) < 0.6 &&
      settled.rows === 0 && settled.lastRowBottom === null,
    "the folded section unmounts its rows and leaves only the 1px scroller gap",
    JSON.stringify(settled),
  );
  check(
    midFrames.every(frame => frame.inert && frame.ariaHidden === "true" && frame.rows === alpha.rows) &&
      settled.collapsed === true &&
      settled.inert === true &&
      settled.ariaHidden === "true",
    "the folded group leaves the tab order as the transition starts",
    JSON.stringify(settled),
  );

  const { frames: reopenFrames, trace: reopenTrace } = await sampleFold(
    sidebarSeed.paths.alpha,
    40,
    [3],
  );
  const reopenedFold = reopenFrames[reopenFrames.length - 1];
  check(
    Math.abs(reopenedFold.height - restHeight) < 0.6 &&
      reopenedFold.collapsed === false &&
      reopenedFold.inert === false &&
      Math.abs(reopenedFold.contentTail - 8) < 0.6 &&
      reopenTrace.ends.length === 1 &&
      Math.abs(reopenTrace.ends[0].ranMs - 200) <= 10,
    "expanding restores the same height and the 8px tail in one 200ms transition",
    JSON.stringify({ reopenedFold, trace: reopenTrace }),
  );

  // A reversal mid-flight must continue from the frame it is on rather than
  // restarting or settling on a stale endpoint.
  const { frames: reversalFrames } = await sampleFold(sidebarSeed.paths.alpha, 46, [3, 9]);
  const reversalEnd = reversalFrames[reversalFrames.length - 1];
  const reversalDipped = Math.min(...reversalFrames.map((frame) => frame.height));
  check(
    Math.abs(reversalEnd.height - restHeight) < 0.6 && reversalEnd.rows === alpha.rows && !reversalEnd.inert,
    "a collapse reversed mid-flight settles back on the open height",
    `end=${reversalEnd.height} rest=${restHeight} dip=${Math.round(reversalDipped)}`,
  );
  check(
    reversalDipped < restHeight - 0.5 &&
      !reversalFrames.some((frame) => frame.height > restHeight + 0.75),
    "the reversed fold turns on the frame it reached and never overshoots",
    `dip=${Math.round(reversalDipped)} max=${Math.round(Math.max(...reversalFrames.map((f) => f.height)))}`,
  );

  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  const { frames: reducedFrames, trace: reducedTrace } = await sampleFold(
    sidebarSeed.paths.alpha,
    24,
    [3],
  );
  const reducedSettled = reducedFrames[reducedFrames.length - 1];
  const reducedMids = reducedFrames.filter(
    (frame) => frame.height > 0.5 && frame.height < restHeight - 0.5,
  );
  check(
    reducedSettled.height <= 0.5 &&
      reducedSettled.rows === 0 &&
      reducedSettled.collapsed === true &&
      reducedMids.length <= 1 &&
      reducedTrace.ends.length >= 1 &&
      reducedTrace.ends[0].ranMs <= 5,
    "reduced motion keeps the endpoints and drops the travel",
    JSON.stringify({ mids: reducedMids.length, settled: reducedSettled.height, trace: reducedTrace }),
  );
  await cdp.send("Emulation.setEmulatedMedia", { features: [] });
  await toggleProjectGroup(sidebarSeed.paths.alpha);
  await waitFor(
    () => cdp.evaluate(`${FOLD_PROBE(sidebarSeed.paths.alpha)}.collapsed === false`),
    "the folded group reopens after the reduced-motion probe",
  );
  await cdp.send("Emulation.clearDeviceMetricsOverride");
}
