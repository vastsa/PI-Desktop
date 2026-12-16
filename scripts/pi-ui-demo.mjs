import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import paths from "./pi-ui-paths.cjs";

function matches(frames, key) {
  return frames.flatMap((items, index) => items.filter(item => item.key === key).map(item => ({ item, index })));
}

function correspondingFrame(frames, source, focus) {
  const rows = source[focus.index];
  const position = rows.indexOf(focus.item);
  const nearby = rows.filter((row, index) => row.visible && Math.abs(index - position) <= 2 && row !== focus.item);
  let best;
  for (const [index, items] of frames.entries()) {
    for (const row of items) {
      if (!row.visible) continue;
      const neighbor = nearby.find(candidate => candidate.label === row.label);
      if (!neighbor) continue;
      const distance = Math.abs(neighbor.center - row.center);
      if (distance < (best?.distance ?? 0.25)) best = { index, distance };
    }
  }
  return best?.index;
}

function closest(entries) {
  return entries.filter(entry => entry.item.visible).sort((left, right) =>
    Math.abs(left.item.center - 0.5) - Math.abs(right.item.center - 0.5))[0];
}

function pairForKey(before, after, key) {
  const oldRows = matches(before, key);
  const newRows = matches(after, key);
  for (const rows of [oldRows, newRows]) {
    if (new Set(rows.map(row => row.index)).size !== rows.length) return;
  }
  const previous = closest(oldRows);
  const next = closest(newRows);
  if (previous && next) {
    if (previous.item.state === next.item.state) return;
    return { before: previous.index, after: next.index, change: "Changed", label: next.item.label, boxes: [previous.item.box, next.item.box] };
  }
  if (next && !oldRows.length && !before.flat().some(row => row.label === next.item.label)) {
    const index = correspondingFrame(before, after, next);
    if (index !== undefined) return { before: index, after: next.index, change: "New in this view", label: next.item.label, boxes: [null, next.item.box] };
  }
  if (previous && !newRows.length && !after.flat().some(row => row.label === previous.item.label)) {
    const index = correspondingFrame(after, before, previous);
    if (index !== undefined) return { before: previous.index, after: index, change: "No longer shown", label: previous.item.label, boxes: [previous.item.box, null] };
  }
}

export function selectPair(before, after, keys) {
  if (!before.length || !after.length) return;
  const pairs = keys.map(key => pairForKey(before, after, key)).filter(Boolean);
  const first = pairs[0];
  if (!first) return;
  const aligned = pairs.filter(pair => pair.before === first.before && pair.after === first.after && pair.change === first.change);
  return { ...first, label: aligned.map(pair => pair.label).join(" · "),
    boxes: [0, 1].map(index => aligned.map(pair => pair.boxes[index]).filter(Boolean)) };
}

function readBounded(path, limit) {
  const file = statSync(path);
  if (!file.isFile() || file.size > limit) throw new Error("Invalid capture size");
  return readFileSync(path);
}

function validItem(item) {
  if (!item || typeof item.label !== "string" || !item.label || item.label.length > 160 ||
      typeof item.state !== "string" || typeof item.visible !== "boolean" || !Number.isFinite(item.center)) return false;
  if (!item.visible) return true;
  const box = item.box;
  return Array.isArray(box) && box.length === 4 && box.every(value => Number.isFinite(value) && value >= 0 && value <= 1) &&
    box[2] > 0 && box[3] > 0 && box[0] + box[2] <= 1.0001 && box[1] + box[3] <= 1.0001;
}

function readFrames(folder, sha, surface) {
  const data = JSON.parse(readBounded(join(folder, "manifest.json"), 2_000_000));
  if (!/^[a-f0-9]{40}$/.test(sha) || data.sha !== sha) throw new Error("Unexpected capture revision");
  const frames = data.frames[surface] ?? [];
  if (!Array.isArray(frames) || frames.length > 12 || frames.some(items =>
    !Array.isArray(items) || items.length > 500 || !items.every(validItem))) {
    throw new Error("Invalid capture metadata");
  }
  return frames;
}

function readPng(folder, surface, index) {
  const bytes = readBounded(join(folder, `${surface}-${index}.png`), 8_000_000);
  if (bytes.length < 33 || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" || bytes.toString("ascii", 12, 16) !== "IHDR" ||
      [16, 20].some(offset => bytes.readUInt32BE(offset) < 100 || bytes.readUInt32BE(offset) > 5000) ||
      bytes.readUInt32BE(20) > bytes.readUInt32BE(16) * 2) throw new Error("Invalid capture PNG");
  return bytes;
}

function escapeText(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function highlight(box) {
  const [left, top, width, height] = box.map(value => (100 * value).toFixed(3) + "%");
  return `<span aria-hidden="true" style="left:${left};top:${top};width:${width};height:${height}"></span>`;
}

function comparisonHtml(title, pair, revisions, images) {
  const figures = ["Before", "After"].map((side, index) => `<figure>
    <figcaption>${side} <code>${revisions[index].slice(0, 12)}</code></figcaption>
    <div class="capture"><img alt="${side} · PI-Desktop" src="data:image/png;base64,${images[index].toString("base64")}">${pair.boxes[index].map(highlight).join("")}</div>
  </figure>`).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · PI-Desktop</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f6f7f8;color:#1d2024;font:15px system-ui,sans-serif}
main{max-width:2600px;margin:auto;padding:clamp(14px,2vw,32px)}header,fieldset,figcaption{display:flex;align-items:center;gap:12px}
header{justify-content:space-between;flex-wrap:wrap}h1{font-size:20px;letter-spacing:-.02em;margin:0 0 6px}p{margin:0;overflow-wrap:anywhere}
fieldset{margin:0;border:1px solid #d6d9dd;border-radius:10px;gap:0;padding:3px;background:white;min-width:0}
label{font-size:14px;cursor:pointer;padding:7px 12px;border-radius:7px}input[type=radio]{position:absolute;opacity:0;width:1px;height:1px}
fieldset label:has(:checked){color:white;background:#24272b}label:has(:focus-visible){outline:3px solid #0a84ff}
.controls{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.capture{position:relative}.capture span{position:absolute;outline:2px solid #0a84ff;border-radius:7px;pointer-events:none}
main:not(:has(#highlight:checked)) .capture span{display:none}
section{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-top:20px}figure{margin:0;min-width:0}
figcaption{font-weight:600;margin-bottom:9px}code,footer{font-size:13px;font-weight:400;color:#626970}footer{margin-top:14px}
img{display:block;width:100%;height:auto;border-radius:8px;outline:1px solid #0001}
main:has(#before:checked) figure:last-child,main:has(#after:checked) figure:first-child{display:none}
main:not(:has(#both:checked)) section{grid-template-columns:minmax(0,1440px);justify-content:center}
@media(max-width:850px){section{grid-template-columns:minmax(0,1fr)}}
@media(prefers-color-scheme:dark){body{background:#1c1e21;color:#f5f6f7}code,footer{color:#b6bbc1}fieldset{background:#292c31;border-color:#555}label:has(:checked){background:#f4f4f4;color:#16181b}}
</style></head><body><main>
<header><div><h1>${title}</h1><p>${pair.change} · <strong>${escapeText(pair.label)}</strong></p></div>
<div class="controls"><label><input type="checkbox" id="highlight" checked> Highlight</label>
<fieldset aria-label="View"><label><input type="radio" name="view" id="both" checked>Compare</label>
<label><input type="radio" name="view" id="before">Before</label><label><input type="radio" name="view" id="after">After</label></fieldset></div></header>
<section>${figures}</section><footer>PI-Desktop · Electron captures with synthetic data. Only the pictured state is shown.</footer>
</main></body></html>`;
}

export function findBrowser() {
  return [process.env.PI_UI_DEMO_BROWSER, process.env.CHROME_PATH, process.env.CHROMIUM_PATH,
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium"].find(path => path && existsSync(path));
}

function preview(browser, directory, height) {
  const profile = mkdtempSync(join(tmpdir(), "pi-comparison-"));
  try {
    execFileSync(browser, ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--disable-extensions",
      "--disable-background-networking", "--disable-component-update", "--disable-sync", "--host-resolver-rules=MAP * ~NOTFOUND",
      `--user-data-dir=${profile}`, `--window-size=2048,${height}`, "--force-device-scale-factor=1", "--virtual-time-budget=2000",
      `--screenshot=${join(directory, "comparison.png")}`, pathToFileURL(join(directory, "demo.html")).href],
    { timeout: 60000, stdio: "pipe" });
    if (!statSync(join(directory, "comparison.png")).size) throw new Error("Empty comparison preview");
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

export function generateUiDemo(root, surface, base, head, targets, browser = findBrowser()) {
  if (!Object.hasOwn(paths.surfaces, surface) || !Object.hasOwn(targets, surface)) throw new Error("Unknown capture target");
  const before = join(root, "before");
  const after = join(root, "after");
  const pair = selectPair(readFrames(before, base, surface), readFrames(after, head, surface), targets[surface]);
  if (!pair) return false;
  const original = readPng(before, surface, pair.before);
  const updated = readPng(after, surface, pair.after);
  if (original.equals(updated) || !original.subarray(16, 24).equals(updated.subarray(16, 24))) return false;
  const directory = join(root, "preview");
  mkdirSync(directory);
  writeFileSync(join(directory, "before.png"), original);
  writeFileSync(join(directory, "after.png"), updated);
  writeFileSync(join(directory, "revisions.txt"), `Before: ${base}\nAfter: ${head}\n`);
  writeFileSync(join(directory, "demo.html"), comparisonHtml(paths.surfaces[surface][0], pair, [base, head], [original, updated]));
  if (browser) preview(browser, directory, Math.ceil(982 * original.readUInt32BE(20) / original.readUInt32BE(16)) + 220);
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [directory, surface, base, head] = process.argv.slice(2);
  const matched = generateUiDemo(resolve(directory), surface, base, head, JSON.parse(process.env.PI_UI_TARGETS));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `matched=${matched}\n`);
  console.log(matched ? "Matched Electron comparison written." : "No matching visible difference; skipping comparison.");
}
