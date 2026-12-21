const { app, BrowserWindow } = require("electron");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const temp = process.argv.at(-1);
const info = JSON.parse(readFileSync(join(temp, "info.json"), "utf8"));
app.setPath("userData", join(temp, "profile"));
app.on("window-all-closed", () => {});

function createWindow(show = false) {
  const window = new BrowserWindow({
    width: 1180, height: 800, useContentSize: true, autoHideMenuBar: true, show,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  window.webContents.on("console-message", (event) => {
    if (event.level === "error" || event.level === "warning") console.error(event.message);
  });
  return window;
}

async function capture(window, name) {
  const image = await window.webContents.capturePage();
  if (image.isEmpty()) throw new Error(`Empty ${name} screenshot`);
  writeFileSync(join(temp, `${name}.png`), image.toPNG());
}

async function measure(side) {
  const window = createWindow(true);
  try {
    await window.loadFile(join(temp, `${side}.html`));
    const run = (expression) => window.webContents.executeJavaScript(expression, true);
    const point = await run("globalThis.beginBenchmark()");
    if (Boolean(point) !== (side === "candidate")) throw new Error("Unexpected example wheel stage");
    if (point) {
      window.focus();
      window.webContents.sendInputEvent({ type: "mouseMove", ...point });
      window.webContents.sendInputEvent({ type: "mouseWheel", ...point, deltaX: 0, deltaY: 1450, canScroll: true });
      if (!await run("globalThis.waitForCapture()")) throw new Error("Missing example capture stage");
      await capture(window, "example");
    }
    const result = await run("globalThis.finishBenchmark()");
    console.log(side, JSON.stringify(result));
    return result;
  } finally {
    window.destroy();
  }
}

const format = (value) => value.toLocaleString("en-US");
function median(samples) {
  const sorted = [...samples].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function report({ base, head, dirty, histories, baseline, candidate, environment }) {
  const { example } = candidate;
  const cells = (item) => item ? `<td>${item.listeners}</td><td>${item.notificationsPerPair}</td><td>${median(item.samplesMs).toFixed(2)}</td>` : "";
  const rows = histories.map((item, index) => `<tr><th>${item.id}</th><td>${format(item.count)}</td><td>${format(item.tokens)}</td>
    ${cells(baseline?.empty[index])}${cells(candidate.empty[index])}</tr>`).join("");
  const labels = "<th>Listeners</th><th>Callbacks</th><th>Median ms</th>";
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'"><style>
    *{box-sizing:border-box}body{font:16px system-ui;color:#182b42;margin:44px 52px;font-variant-numeric:tabular-nums}
    h1{font-size:31px;letter-spacing:-.8px;margin:8px 0}h2{font-size:21px;margin:30px 0 10px}
    p{margin:6px 0;color:#50627a;line-height:1.5}small{color:#135da3;font-weight:650;letter-spacing:1.2px}
    table{border-collapse:collapse;width:100%;margin:16px 0}th,td{padding:12px;text-align:right;border-bottom:1px solid #dbe3ea}
    thead{background:#f1f5f9;font-size:14px}th:first-child{text-align:left}tr>*:nth-last-child(-n+3){background:#e8f4ff;color:#075a9a}
    thead tr:first-child th{background:#f1f5f9;color:#334b66}thead tr:first-child th:last-child{background:#e8f4ff;color:#075a9a}
    section{display:flex;justify-content:space-between;padding:16px 0;border-block:1px solid #dbe3ea}
    b{display:block;font-size:25px;color:#075a9a}footer{font-size:14px;margin-top:22px;color:#50627a}
  </style><small>PI-DESKTOP &nbsp; / &nbsp; ELECTRON BENCHMARK</small>
  <h1>UI slots in long conversations</h1>
  <p>Three running sessions · message bodies counted with o200k_base · no model calls</p>
  <h2>Empty slots · identical workload</h2>
  <table><thead><tr><th colspan="3">Loaded history</th>${base ? `<th colspan="3">Before · ${base.slice(0, 10)}</th>` : ""}
  <th colspan="3">Candidate · ${head.slice(0, 10)}${dirty ? " + local changes" : ""}</th></tr>
  <tr><th>Session</th><th>Rows</th><th>Tokens</th>${base ? labels : ""}${labels}</tr></thead><tbody>${rows}</tbody></table>
  <p>Listeners: live subscriptions. Callbacks: notifications per unrelated tool-card register/remove pair.<br>
  Median: ${candidate.empty[0].samplesMs.length} samples of ${candidate.empty[0].pairs} pairs, including synchronous React work. Timing is diagnostic.</p>
  <h2>Code Review enabled · candidate only</h2>
  <section><div><b>${example.samples.length}</b>Session switches</div><div><b>${example.imports} / ${example.loads}</b>Renderer / lazy loads</div>
  <div><b>${example.created} / ${example.released}</b>Scopes opened / closed</div><div><b>${example.peak}</b>Peak scopes</div>
  <div><b>${candidate.listenersAfterUnmount}</b>Listeners after unmount</div></section>
  <p>Warmed streaming: ${Math.max(...example.samples.map((item) => item.oldBodyReads))} unchanged body reads. Scroll, background deltas, disable and re-enable verified.<br>
  Mounted rows: ${Math.min(...example.samples.map((item) => item.mountedRows))}–${Math.max(...example.samples.map((item) => item.mountedRows))} · median switch: ${median(example.samples.map((item) => item.switchMs)).toFixed(1)} ms.</p>
  <footer>${environment} · 1180 × 800 viewport · raw samples in results.json</footer>`;
}

app.whenReady().then(async () => {
  const environment = `${process.platform} ${process.arch} · Electron ${process.versions.electron} · Chromium ${process.versions.chrome}`;
  const baseline = info.base ? await measure("baseline") : null;
  const candidate = await measure("candidate");
  const result = { ...info, environment, baseline, candidate };
  writeFileSync(join(temp, "results.json"), JSON.stringify(result, null, 2));
  writeFileSync(join(temp, "report.html"), report(result));
  const window = createWindow();
  await window.loadFile(join(temp, "report.html"));
  await capture(window, "comparison");
  window.destroy();
  app.exit(0);
}).catch((error) => { console.error(error); app.exit(1); });
