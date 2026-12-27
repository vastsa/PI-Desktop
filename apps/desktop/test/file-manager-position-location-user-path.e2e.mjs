import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { fileManagerLocation } = await import("../src/lib/file-manager-location.ts");
const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const bundle = join(root, "apps/desktop/resources/plugins/pi.file-manager");

// Like the directory journey, this uses the shipped IIFE and actual plugin main.
// Only the external host bridge is supplied by the fixture. Requests are produced
// by Desktop's real encoder; no alternate receiver/editor implementation is used.
const mainFixture = String.raw`
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
app.setPath('userData', path.join(__dirname, 'profile'));
app.on('window-all-closed', () => {});
const locations = JSON.parse(process.env.PI_LOCATIONS);
let win;
const run = expression => win.webContents.executeJavaScript(expression);
const state = () => run('window.__fixtureState()');
async function until(expression, label) {
  const deadline = Date.now() + 12000;
  while (!(await run(expression))) {
    if (Date.now() > deadline) throw new Error(label + ': ' + JSON.stringify(await state()) + ' body=' + await run('document.body.innerText.slice(0,1500)'));
    await new Promise(resolve => setTimeout(resolve, 30));
  }
}
async function open(location, noWorkspace = false) {
  win = new BrowserWindow({ show: false, width: 1000, height: 700, webPreferences: {
    sandbox: false, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    preload: path.join(__dirname, 'preload.cjs'), additionalArguments: noWorkspace ? ['--no-workspace'] : [],
  } });
  const url = pathToFileURL(path.join(__dirname, 'plugin/views/index.html'));
  if (location) url.searchParams.set('piViewOpen', location);
  await win.loadURL(url.href);
}
const emit = location => run('window.__fixtureControl(' + JSON.stringify({ action: 'open', location }) + ')');
const control = value => run('window.__fixtureControl(' + JSON.stringify(value) + ')');
const frame = () => run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
async function located(line, column, text) {
  await until('window.__fixtureState().gutter === ' + line + ' && window.__fixtureState().column === ' + column +
    ' && window.__fixtureState().visible && window.__fixtureState().line.includes(' + JSON.stringify(text) + ')', 'position ' + line + ':' + column);
}
const report = {};
async function regression(name) {
  if (name === 'draft-race') {
    await open(locations.raceText);
    await located(1, 1, 'race text');
    await control({ action: 'hold', path: process.env.PI_RACE_TEXT });
    await emit(locations.raceMime);
    await until('window.__fixtureState().held', 'MIME reclassification pending');
    await win.webContents.insertText('fresh_draft');
    await until('window.__fixtureState().dirty === 1', 'draft typed during MIME read');
    await control({ action: 'release' });
    await until('!window.__fixtureState().held', 'MIME response settled');
    await frame();
    assert.ok((await state()).line.includes('fresh_draft'), 'MIME response must preserve newly typed text');
    assert.equal((await state()).dirty, 1);
    assert.equal(await fs.readFile(process.env.PI_RACE_TEXT, 'utf8'), 'race text');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'z', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'z', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] });
    await until('window.__fixtureState().line === "race text"', 'draft undo history retained');
    report.draftRace = await state();
    win.destroy();
  } else if (name === 'no-workspace') {
    for (const cold of [true, false]) {
      for (const kind of ['source', 'mime']) {
        const location = kind === 'source' ? locations.externalText : locations.mime;
        await open(cold ? location : undefined, true);
        if (!cold) {
          await until('window.__fixtureState().hello', 'no-project handshake');
          await until('window.__fixtureState().noWorkspaceVisible', 'initial no-project message');
          await emit(location);
        }
        if (kind === 'source') await located(1, 1, 'external text');
        else await until('window.__fixtureState().imageVisible', 'no-project visible MIME image');
        assert.equal((await state()).noWorkspaceVisible, false, 'loaded external document cannot be covered');
        assert.ok((await state()).reads.every(read => read.external === true));
        report['noWorkspace-' + kind + '-' + (cold ? 'cold' : 'warm')] = await state();
        win.destroy();
      }
    }
    await open('pi-file-open:v2:bad', true);
    await until('window.__fixtureState().hello && window.__fixtureState().alertVisible', 'no-project invalid request remains accessible');
    assert.equal((await state()).reads.length, 0);
    report.noWorkspaceInvalid = await state();
    win.destroy();
  } else if (name === 'session-race') {
    await open(locations.cold);
    await located(180, 4, 'target_180');
    await control({ action: 'enableSession' });
    await control({ action: 'holdPrefs' });
    await emit(locations.rootB);
    await until('window.__fixtureState().prefsHeld', 'sibling preference reply held');
    await emit(locations.sessionFile);
    await located(1, 1, 'session target');
    assert.equal((await state()).prefsHeld, true, 'a session read does not depend on a project preference reply');
    await control({ action: 'releasePrefs' });
    await until('window.__fixtureState().runtimeRoot === ' + JSON.stringify(process.env.PI_PROJECT), 'restore project, not session, as persisted root');
    await emit(locations.rootSame);
    await located(120, 3, 'target_120');
    assert.ok(!(await state()).reads.some(read => read.path === 'b.ts'));
    report.sessionRace = await state();
    win.destroy();
  } else if (name === 'root-race') {
    for (const latest of ['rootSame', 'rootOther', 'rootThird']) {
      await open(locations.cold);
      await located(180, 4, 'target_180');
      await control({ action: 'holdPrefs' });
      await emit(locations.rootB);
      await until('window.__fixtureState().prefsHeld', 'B root preferences response held after persistence');
      await emit(locations[latest]);
      await control({ action: 'releasePrefs' });
      await until('!window.__fixtureState().prefsHeld', 'root preferences released');
      if (latest === 'rootSame') await located(120, 3, 'target_120');
      else if (latest === 'rootOther') await located(90, 1, 'other_90');
      else await located(1, 1, 'third root');
      await until('window.__fixtureState().runtimeRoot === ' + JSON.stringify(latest === 'rootThird' ? process.env.PI_THIRD_ROOT : process.env.PI_PROJECT), 'runtime root agrees with latest request');
      await frame();
      assert.equal((await state()).tabs, latest === 'rootOther' ? 2 : 1, 'obsolete B must not clear newer tabs');
      assert.ok(!(await state()).reads.some(read => read.path === 'b.ts'), 'obsolete B must not read its file');
      report[latest] = await state();
      win.destroy();
    }
  }
}
app.whenReady().then(async () => {
  try {
    const scenarios = process.env.PI_POSITION_SCENARIO ? [process.env.PI_POSITION_SCENARIO] : ['draft-race', 'no-workspace', 'root-race', 'session-race'];
    for (const name of scenarios) await regression(name);
    if (process.env.PI_POSITION_SCENARIO) {
      console.log('POSITION_PROBE ' + JSON.stringify({ ok: true, report }));
      app.exit(0);
      return;
    }
    await open(locations.cold);
    await located(180, 4, 'target_180');
    report.cold = await state();
    await emit(locations.warm);
    await located(70, 7, 'target_70');
    await win.webContents.insertText('draft_one');
    await until('document.querySelectorAll(".fm-dirty-dot").length === 1', 'first dirty draft');
    const reads = (await state()).reads.length;
    await emit(locations.repeat);
    await located(180, 2, 'target_180');
    assert.equal((await state()).reads.length, reads, 'same file must not reload a dirty draft');
    await run('document.querySelector(".cm-scroller").scrollTop = 0');
    await until('!window.__fixtureState().visible', 'manual scroll away');
    await emit(locations.sameCoordinates);
    await located(180, 2, 'target_180');
    assert.equal((await state()).reads.length, reads, 'same coordinates relocalize without reload');
    await emit(locations.other);
    await located(90, 1, 'other_90');
    await win.webContents.insertText('draft_two');
    await emit(locations.back);
    await located(70, 7, 'draft_one');
    assert.equal((await state()).dirty, 2, 'both drafts retained');
    assert.equal((await state()).tabs, 2, 'same file reuses its tab');
    report.drafts = await state();
    assert.equal(await fs.readFile(path.join(process.env.PI_PROJECT, 'long.ts'), 'utf8'), process.env.PI_LONG_TEXT);
    assert.equal(await fs.readFile(path.join(process.env.PI_PROJECT, 'other.ts'), 'utf8'), process.env.PI_OTHER_TEXT);

    await emit(locations.markdown);
    await located(150, 1, 'markdown_150');
    report.markdown = await state();
    assert.equal((await state()).markdownPreferenceWrites, 0, 'position must not persist Markdown source preference');
    await emit(locations.ordinaryMarkdown);
    await until('Boolean(document.querySelector(".md-body"))', 'ordinary Markdown keeps preview preference');
    report.ordinaryMarkdown = await state();
    await emit(locations.empty);
    await located(1, 1, '');
    await emit(locations.overflow);
    await located(240, 28, 'target_240');
    report.clamped = await state();

    // A held real read is superseded by an already cached document.
    await control({ action: 'hold', path: 'slow.ts' });
    await emit(locations.slow);
    await until('window.__fixtureState().held', 'held A read');
    await emit(locations.latest);
    await located(120, 3, 'target_120');
    await control({ action: 'release' });
    await until('!window.__fixtureState().held', 'A settled');
    await frame();
    await located(120, 3, 'target_120');
    report.latest = await state();

    const beforeInvalid = (await state()).reads.length;
    for (const location of ['pi-file-open:v7:bad', 'pi-file-open:v1:%broken', 'pi-file-open:v1:' + 'x'.repeat(8192)]) {
      await emit(location);
      await until('document.querySelector("[role=alert]")?.textContent.includes("file location")', 'visible invalid location');
    }
    assert.equal((await state()).reads.length, beforeInvalid, 'invalid envelopes cannot reach fm.read');
    report.invalid = await state();
    await emit(locations.ordinaryMime);
    await until('window.__fixtureState().reads.some(read => read.path.endsWith("attachment"))', 'untyped external attachment');
    await frame();
    const beforeMime = (await state()).reads.length;
    await emit(locations.mime);
    await until('Boolean([...document.images].find(image => image.naturalWidth === 1))', 'extensionless image attachment');
    assert.ok((await state()).reads.some(read => read.mimeType === 'image/png' && read.external === true));
    assert.equal((await state()).reads.length, beforeMime + 1, 'new MIME reclassifies the same cached attachment');
    report.externalMime = await state();
    await emit(locations.externalText);
    await located(1, 1, 'external text');
    await win.webContents.insertText('external_draft');
    await until('window.__fixtureState().dirty === 3', 'external draft');
    const beforeDirtyMime = (await state()).reads.length;
    await emit(locations.dirtyMime);
    await frame();
    assert.equal((await state()).reads.length, beforeDirtyMime, 'MIME must preserve a dirty text draft');
    assert.ok((await state()).line.includes('external_draft'));
    await emit(locations.denied);
    await until('Boolean(document.querySelector("[role=alert]"))', 'credential denylist');
    assert.ok((await state()).denied, 'MIME cannot bypass credential denylist');
    report.denied = await state();
    win.destroy();

    // Workspace changes invalidate a read already in flight, even for the same relative path.
    await open();
    await until('window.__fixtureState().ready', 'workspace ready');
    await control({ action: 'hold', path: 'slow.ts' });
    await emit(locations.slowWorkspace);
    await until('window.__fixtureState().held', 'held workspace read');
    await control({ action: 'workspace' });
    await until('window.__fixtureState().newWorkspaceListed', 'new workspace applied');
    await control({ action: 'release' });
    await until('!window.__fixtureState().held', 'workspace read settled');
    await frame();
    assert.equal((await state()).tabs, 0, 'stale read must not open in a different workspace');
    report.workspace = await state();
    win.destroy();
    await open('pi-file-open:v2:bad');
    await until('document.querySelector("[role=alert]")?.textContent.includes("file location")', 'cold invalid location');
    await until('window.__fixtureState().ready', 'cold invalid stays visible after initialization');
    await frame();
    assert.ok((await state()).alerts.some(text => text.includes('file location')));
    assert.equal((await state()).reads.length, 0);
    report.coldInvalid = await state();
    console.log('POSITION_PROBE ' + JSON.stringify({ ok: true, report }));
    app.exit(0);
  } catch (error) {
    console.log('POSITION_PROBE ' + JSON.stringify({ ok: false, error: String(error.stack || error), report }));
    app.exit(1);
  }
});
`;

const preload = String.raw`
const { contextBridge } = require('electron');
const path = require('node:path');
const plugin = require(path.join(__dirname, 'plugin/main.js'));
let workspace = process.argv.includes('--no-workspace') ? null : {
  path: process.env.PI_PROJECT, name: 'project', projectId: 'position-fixture',
  roots: [{ path: process.env.PI_PROJECT, name: 'project', primary: true },
    { path: process.env.PI_SECOND_ROOT, name: 'sibling' }, { path: process.env.PI_THIRD_ROOT, name: 'third' }],
};
const log = [], listeners = new Map();
let holdPath, release, held = false, delivery = 0, holdPrefs = false, releasePrefs, prefsHeld = false, runtimeRoot = process.env.PI_PROJECT;
globalThis.pi = {
  workspace: { get: async () => workspace },
  plugin: { getDataPath: async () => path.join(__dirname, 'data'), getSettings: async () => ({ fmPrefs: { mdPreview: true, watchFiles: false } }), setSettings: async () => ({}) },
  fs: {},
};
const loaded = plugin.onLoad();
contextBridge.exposeInMainWorld('pluginBridge', {
  async invoke(channel, payload = {}) {
    await loaded;
    if (channel === 'workspace.get') return workspace;
    if (channel === 'app.getAppearance') return { base: 'dark', locale: 'en' };
    if (channel === 'ui.showToast') return {};
    if (channel === 'fm.read' && payload.path === holdPath) {
      held = true;
      await new Promise(resolve => { release = resolve; });
    }
    const result = await plugin.onPanelInvoke(channel, payload);
    if (result.prefs?.projectRoots) runtimeRoot = result.prefs.projectRoots['p:position-fixture'] ?? process.env.PI_PROJECT;
    if (channel === 'fm.prefs.set' && payload.partial?.projectRoots && holdPrefs) {
      holdPrefs = false;
      prefsHeld = true;
      await new Promise(resolve => { releasePrefs = resolve; });
      prefsHeld = false;
    }
    log.push({ channel, payload, ok: result.ok, code: result.code, workspace: workspace?.path });
    if (channel === 'fm.read') held = false;
    return result;
  },
  on(event, listener) { listeners.set(event, listener); return () => listeners.delete(event); },
});
contextBridge.exposeInMainWorld('__fixtureControl', value => {
  if (value.action === 'open') listeners.get('view:open')?.({ path: value.location, requestId: 'legacy-wrapper-' + ++delivery });
  if (value.action === 'enableSession') {
    globalThis.pi.session = { getActiveDirectory: async () => ({
      path: path.join(__dirname, 'scratch'), projectPath: process.env.PI_PROJECT, sessionId: 'folder-race',
    }) };
  }
  if (value.action === 'holdPrefs') holdPrefs = true;
  if (value.action === 'releasePrefs') releasePrefs?.();
  if (value.action === 'hold') holdPath = value.path;
  if (value.action === 'release') { holdPath = null; release?.(); }
  if (value.action === 'workspace') workspace = { path: process.env.PI_SECOND_PROJECT, name: 'second', projectId: 'second-fixture' };
});
contextBridge.exposeInMainWorld('__fixtureState', () => {
  const line = document.querySelector('.cm-activeLine');
  const scroller = document.querySelector('.cm-scroller');
  const lineRect = line?.getBoundingClientRect(), viewport = scroller?.getBoundingClientRect();
  let column = null;
  const selection = window.getSelection();
  if (line && selection?.anchorNode && line.contains(selection.anchorNode)) {
    const range = document.createRange(); range.selectNodeContents(line); range.setEnd(selection.anchorNode, selection.anchorOffset);
    column = range.toString().length + 1;
  }
  const exposed = element => {
    if (!element) return false;
    const bounds = element.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return false;
    const hit = document.elementFromPoint(Math.max(0, bounds.left) + Math.min(bounds.width / 2, 50), Math.max(0, bounds.top) + Math.min(bounds.height / 2, 10));
    return Boolean(hit && (element.contains(hit) || hit.contains(element)));
  };
  const noWorkspace = [...document.querySelectorAll('div')].find(element => element.textContent === 'No project open');
  return {
    prefsHeld, runtimeRoot, hello: log.some(row => row.channel === 'fm.hello'),
    noWorkspaceVisible: exposed(noWorkspace), imageVisible: [...document.images].some(image => image.naturalWidth === 1 && exposed(image)),
    alertVisible: exposed(document.querySelector('[role=alert]')),
    gutter: Number(document.querySelector('.cm-lineNumbers .cm-activeLineGutter')?.textContent), column,
    line: line?.textContent ?? '', visible: Boolean(lineRect && viewport && lineRect.top >= viewport.top && lineRect.bottom <= viewport.bottom && viewport.height > 0 && exposed(line)),
    tabs: document.querySelectorAll('.fm-file-tab').length, dirty: document.querySelectorAll('.fm-dirty-dot').length,
    reads: log.filter(row => row.channel === 'fm.read').map(row => row.payload), held,
    denied: log.some(row => row.channel === 'fm.read' && row.ok === false),
    ready: log.some(row => row.channel === 'fm.list'),
    newWorkspaceListed: log.some(row => row.channel === 'fm.list' && row.workspace === process.env.PI_SECOND_PROJECT),
    markdownPreferenceWrites: log.filter(row => row.channel === 'fm.prefs.set' && JSON.stringify(row.payload).includes('mdPreview')).length,
    alerts: [...document.querySelectorAll('[role=alert]')].map(element => element.textContent),
  };
});
`;

test("shipped File Manager receives Desktop positions through cold and warm locations", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "pi-fm-position-"));
  try {
    const project = join(temp, "project"), second = join(temp, "second"), external = join(temp, "attachment");
    await mkdir(project); await mkdir(second);
    await mkdir(join(temp, "scratch"));
    await writeFile(join(temp, "scratch", "long.ts"), "session target");
    const sibling = join(temp, "sibling-root"), third = join(temp, "third-root");
    await mkdir(sibling); await mkdir(third);
    await writeFile(join(sibling, "b.ts"), "stale B root");
    await writeFile(join(third, "c.ts"), "third root");
    await writeFile(join(temp, "racetext"), "race text");
    const longText = Array.from({ length: 240 }, (_, i) => `const target_${i + 1} = 'value';`).join("\n");
    const otherText = Array.from({ length: 180 }, (_, i) => `const other_${i + 1} = 'value';`).join("\n");
    for (const [file, text] of Object.entries({ "long.ts": longText, "other.ts": otherText, "slow.ts": "old slow read", "empty.ts": "", "notes.md": Array.from({ length: 200 }, (_, i) => `markdown_${i + 1}`).join("\n"), "ordinary.md": "# Ordinary preview" })) {
      await writeFile(join(project, file), text);
    }
    await writeFile(join(second, "new.ts"), "new workspace");
    await writeFile(join(temp, "textattachment"), "external text");
    await writeFile(external, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64"));
    await writeFile(join(temp, ".npmrc"), "synthetic denied fixture");
    const location = (path, options, id) => fileManagerLocation(path, options, id);
    const locations = {
      raceText: location(join(temp, "racetext"), { line: 1 }, "race-text"),
      raceMime: location(join(temp, "racetext"), { mimeType: "image/png" }, "race-mime"),
      sessionFile: location(join(temp, "scratch", "long.ts"), { line: 1 }, "session-file"),
      rootB: location(join(sibling, "b.ts"), { line: 1 }, "root-b"),
      rootSame: location("long.ts", { line: 120, column: 3 }, "root-same"),
      rootOther: location("other.ts", { line: 90 }, "root-other"),
      rootThird: location(join(third, "c.ts"), { line: 1 }, "root-third"),
      sameCoordinates: location("long.ts", { line: 180, column: 2 }, "same-coordinates"),
      ordinaryMime: location(external, {}, "untyped"),
      externalText: location(join(temp, "textattachment"), { line: 1 }, "external-text"),
      dirtyMime: location(join(temp, "textattachment"), { mimeType: "image/png" }, "dirty-mime"),
      cold: location("long.ts", { line: 180, column: 4 }, "cold"), warm: location("long.ts", { line: 70, column: 7 }, "warm"),
      repeat: location("long.ts", { line: 180, column: 2 }, "repeat"), other: location("other.ts", { line: 90 }, "other"),
      back: location("long.ts", { line: 70, column: 7 }, "back"), markdown: location("notes.md", { line: 150 }, "markdown"),
      ordinaryMarkdown: location("ordinary.md", {}, "ordinary"), empty: location("empty.ts", { line: 100, column: 100 }, "empty"),
      overflow: location("long.ts", { line: Number.MAX_SAFE_INTEGER, column: Number.MAX_SAFE_INTEGER }, "overflow"),
      slow: location("slow.ts", { line: 1 }, "slow"), latest: location("long.ts", { line: 120, column: 3 }, "latest"),
      mime: location(external, { mimeType: "image/png" }, "mime"), denied: location(join(temp, ".npmrc"), { mimeType: "image/png" }, "denied"),
      slowWorkspace: location("slow.ts", { line: 1 }, "slow-workspace"),
    };
    await cp(bundle, join(temp, "plugin"), { recursive: true });
    await writeFile(join(temp, "main.cjs"), mainFixture); await writeFile(join(temp, "preload.cjs"), preload);
    const env = { ...process.env, PI_PROJECT: project, PI_SECOND_PROJECT: second, PI_SECOND_ROOT: sibling, PI_THIRD_ROOT: third, PI_RACE_TEXT: join(temp, "racetext"), PI_LOCATIONS: JSON.stringify(locations), PI_LONG_TEXT: longText, PI_OTHER_TEXT: otherText };
    delete env.ELECTRON_RUN_AS_NODE;
    const binary = process.env.PI_DESKTOP_ELECTRON_BIN ?? resolveElectronBinary(root).electronBinary;
    const child = spawn(binary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 150_000);
    let code;
    try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timeout); }
    const line = output.split(/\r?\n/).find(value => value.startsWith("POSITION_PROBE "));
    assert.ok(line, output.slice(-16000));
    const result = JSON.parse(line.slice("POSITION_PROBE ".length));
    assert.equal(result.ok, true, JSON.stringify(result, null, 2));
    assert.equal(code, 0, output.slice(-16000));
    console.log("Position journey passed: " + Object.keys(result.report).join(", "));
  } finally { await rm(temp, { recursive: true, force: true }); }
});
