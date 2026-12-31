const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { setTimeout: sampleFor } = require("node:timers/promises");
const { app, BrowserWindow, contentTracing, screen } = require("electron");

const dir = process.argv.at(-1);
const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
const round = (n) => Number(n.toFixed(2));

// This is device utilization, NOT the CPU time charged to Electron's GPU helper.
function deviceGpu() {
  const stats = execFileSync("ioreg", ["-r", "-c", "IOAccelerator", "-d", "1"], { encoding: "utf8" });
  const match = stats.match(/"Device Utilization %"\s*=\s*(\d+)/);
  assert.ok(match, "This Mac does not expose IOAccelerator device utilization");
  return Number(match[1]);
}

function cpuSeconds(win) {
  const metrics = app.getAppMetrics();
  const renderer = metrics.find((m) => m.pid === win.webContents.getOSProcessId());
  const gpu = metrics.find((m) => m.type === "GPU");
  return [renderer, gpu].map((m) => {
    assert.ok(Number.isFinite(m?.cpu.cumulativeCPUUsage), "Missing cumulative process CPU time");
    return m.cpu.cumulativeCPUUsage;
  });
}

async function measure(win, label) {
  // A fixed warmup lets window transitions and IOAccelerator's previous period expire.
  await sampleFor(1500);
  const evaluate = (code) => win.webContents.executeJavaScript(code);
  const state = () => evaluate(`({ focused: document.hasFocus(), hidden: document.hidden,
    running: document.getAnimations().filter(a => a.playState === 'running' && a.playbackRate !== 0).length })`);
  const initial = await state();
  assert.equal(initial.focused, label !== "inactive", `Unexpected focus for ${label}: native=${win.isFocused()}, visible=${!initial.hidden}`);
  assert.equal(initial.hidden, false);
  const samples = [];
  const start = performance.now();
  const before = cpuSeconds(win);
  for (let i = 0; i < 4; i++) {
    await sampleFor(1000);
    samples.push(deviceGpu());
  }
  const after = cpuSeconds(win);
  const seconds = (performance.now() - start) / 1000;
  const [rendererCpu, gpuProcessCpu] = after.map((value, i) => round(100 * (value - before[i]) / seconds));

  // Measure actual compositor submissions in a separate interval. A continuous
  // requestAnimationFrame counter would itself keep a static surface awake.
  await contentTracing.startRecording({ included_categories: ["viz"] });
  const traceStart = performance.now();
  await sampleFor(2000);
  const traceSeconds = (performance.now() - traceStart) / 1000;
  const path = await contentTracing.stopRecording(join(dir, "trace.json"));
  const { traceEvents } = JSON.parse(readFileSync(path, "utf8"));
  const draws = traceEvents.filter(e => e.name === "Display::DrawAndSwap" && e.ph === "X").length;
  assert.deepEqual(await state(), initial, `Focus or animations changed during ${label}`);
  const row = { label, ...initial, samples, deviceGpu: round(samples.reduce((a, b) => a + b) / samples.length),
    rendererCpu, gpuProcessCpu, draws, traceSeconds: round(traceSeconds), fps: round(draws / traceSeconds) };
  console.log(row);
  return row;
}

// Keep the user path deterministic: wait for rendering opportunities, not a
// fixed delay. Include a pseudo-element and staggered mounts across commits.
async function checkMotion(win, sink) {
  const evaluate = (code) => win.webContents.executeJavaScript(code);
  const paint = () => evaluate(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
  const loops = () => evaluate(`document.getAnimations()
    .filter(a => a.effect.getTiming().iterations === Infinity)
    .map(a => ({ name: a.animationName, rate: a.playbackRate, start: a.startTime,
      delay: a.effect.getTiming().delay, easing: a.effect.getTiming().easing }))`);
  await evaluate("window.scene(1, false)");
  await paint();
  await evaluate("window.scene(8, false)");
  await paint();
  const active = await loops();
  assert.equal(active.length, 8, "badges and pseudo-element pips");
  assert.ok(active.every(a => a.start === 0 && a.easing.startsWith("steps(")), "one stepped timeline");
  sink.show();
  sink.focus();
  await paint();
  assert.ok((await loops()).every(a => a.rate === 0), "blur freezes existing loops");
  await evaluate("window.scene(8, true)");
  await paint();
  const inactive = await loops();
  assert.ok(inactive.some(a => a.name === "subagent-avatar-spin"));
  assert.deepEqual(inactive.filter(a => a.rate !== 0), [], "new activity while inactive stays still");
  await evaluate(`document.body.animate([{opacity: 0.99}, {opacity: 1}], 50).finished.then(() => true)`);
  sink.hide();
  win.focus();
  await paint();
  const resumed = await loops();
  assert.equal(resumed.length, inactive.length);
  assert.ok(resumed.every(a => a.rate === 1 && a.start === 0 && a.delay % 100 === 0), "refocus realigns all loops");
  const labels = await evaluate(`document.getAnimations().filter(a => a.animationName === 'status-text-pulse')
    .map(a => a.effect.getKeyframes().map(frame => ({ opacity: Number(frame.opacity),
      paintsBackground: Object.keys(frame).some(key => key.startsWith('background')) })))`);
  assert.equal(labels.length, 2);
  assert.ok(labels.every(frames => frames.every(frame => frame.opacity >= 0.7 && !frame.paintsBackground)));
  const debuggerApi = win.webContents.debugger;
  debuggerApi.attach();
  try {
    await debuggerApi.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await paint();
    assert.ok((await loops()).every(a => a.rate === 0), "reduced motion stops remaining status loops");
    assert.equal(await evaluate(`['.text-shimmer','.todo-dock-shimmer'].every(selector =>
      getComputedStyle(document.querySelector(selector)).opacity === '1')`), true);
  } finally {
    debuggerApi.detach();
  }
  await paint();
  assert.equal((await loops()).length, resumed.length, "CSS restores motion when the preference clears");
  await evaluate("window.scene(0, false)");
  await paint();
  assert.deepEqual(await loops(), [], "settled tasks leave no animations");
  console.log("PASS: staggered mount, inactive, refocus and settle");
}

async function run() {
  const { scaleFactor, displayFrequency } = screen.getPrimaryDisplay();
  const report = { ...config, output: undefined, date: new Date().toISOString(),
    electron: process.versions.electron, os: process.getSystemVersion(), arch: process.arch,
    scaleFactor, displayFrequency, results: {} };
  const sink = new BrowserWindow({ width: 100, height: 60, show: false, x: 0, y: 40 });
  await sink.loadURL("about:blank");
  for (const mode of ["glass", "opaque"]) {
    const win = new BrowserWindow({ width: 1200, height: 800, titleBarStyle: "hiddenInset",
      show: false, ...config[mode], webPreferences: { sandbox: true } });
    await win.loadFile(join(dir, "index.html"));
    app.focus();
    win.show();
    win.focus();
    win.webContents.focus();
    const evaluate = (code) => win.webContents.executeJavaScript(code);
    assert.equal(await evaluate("typeof window.scene"), "function");
    console.log(mode, config[mode]);
    if (!config.output) {
      await checkMotion(win, sink);
      win.destroy();
      continue;
    }
    const rows = report.results[mode] = [];
    rows.push(await measure(win, "idle"));
    await evaluate("window.scene(8, false)");
    rows.push(await measure(win, "projects"));
    await evaluate("window.scene(8, true)");
    rows.push(await measure(win, "tools"));
    sink.show();
    sink.focus();
    rows.push(await measure(win, "inactive"));
    assert.ok(rows[1].draws > 0 && rows[2].draws > 0, "No active frames recorded; check tracing and reduced motion");
    sink.hide();
    win.destroy();
  }
  sink.destroy();
  if (config.output) writeFileSync(config.output, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
}

app.whenReady().then(run).then(() => app.quit(), (error) => {
  console.error(error);
  app.exit(1);
});
