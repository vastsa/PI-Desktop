import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const run = promisify(execFile);

test("read-only text fits the Work panel even for lines without spaces", {
  skip: process.platform === "linux" && !process.env.DISPLAY && "Electron requires a display",
}, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "pi-file-preview-wrap-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const css = await readFile(new URL("../src/styles/work-panel.css", import.meta.url), "utf8");
  await writeFile(join(temp, "index.html"), `<!doctype html><style>${css}</style>
    <div class="file-viewer-body" style="width: 264px; --font-mono: monospace">
      <pre class="file-viewer-code"><div class="file-viewer-line">${"  Sample text".repeat(40)}</div><div class="file-viewer-line"><span>${"A".repeat(480)}</span></div><div class="file-viewer-line">End</div></pre>
    </div>`);
  await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const { join } = require("node:path");
app.setPath("userData", join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadFile(join(__dirname, "index.html"));
  const result = await win.webContents.executeJavaScript(\`(() => {
    const body = document.querySelector(".file-viewer-body");
    const rows = Array.from(body.querySelectorAll(".file-viewer-line"), (row) => {
      const range = document.createRange();
      range.selectNodeContents(row);
      return range.getClientRects().length;
    });
    return { horizontalOverflow: body.scrollWidth - body.clientWidth, rows };
  })()\`);
  console.log(JSON.stringify(result));
  app.exit(0);
}).catch((error) => { console.error(error); app.exit(1); });
`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { stdout } = await run(resolveElectronBinary().electronBinary, [join(temp, "main.cjs")], {
    env, timeout: 20_000,
  });
  const { horizontalOverflow, rows } = JSON.parse(stdout);
  assert.ok(horizontalOverflow <= 1, `Preview overflows horizontally by ${horizontalOverflow}px`);
  assert.ok(rows[0] > 1, "Long text wraps across multiple visual rows");
  assert.ok(rows[1] > 1, "A long token wraps across multiple visual rows");
  assert.equal(rows[2], 1, "A short line stays on one visual row");
});
