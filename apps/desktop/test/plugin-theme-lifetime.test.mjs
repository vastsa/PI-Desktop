import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { forkPluginProcess } from './helpers/plugin-projects.mjs';

const partitions = new Map();
const session = { fromPartition(key) {
  if (!partitions.has(key)) {
    const handlers = new Map();
    partitions.set(key, { handlers, protocol: {
      handle(name, fn) { assert.ok(!handlers.has(name)); handlers.set(name, fn); },
      unhandle(name) { assert.ok(handlers.delete(name)); },
    }});
  }
  return partitions.get(key);
}};
let prompt;
class Guard extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });
  loaded = Promise.withResolvers();
  constructor() { super(); prompt.resolve(this); }
  loadURL() { return this.loaded.promise; }
  show() { this.visible = true; }
  isDestroyed() { return !!this.closed; }
  destroy() { this.closed = true; this.emit('closed'); }
  keep() { this.webContents.emit('will-navigate', { url: 'https://theme-trial.invalid/keep', preventDefault() {} }); }
}
globalThis.trialElectron = { session, BrowserWindow: Guard, app: { getLocale: () => 'en' }, net: {} };
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'electron') return { shortCircuit: true,
    url: 'data:text/javascript,export const {session, BrowserWindow, app, net} = globalThis.trialElectron' };
  return next(specifier, context);
}});
const { wirePluginThemeRuntimeServices } = await import('../electron/main/plugin-theme-services.ts');
hook.deregister();
delete globalThis.trialElectron;
const { PluginRuntime } = await import('../electron/main/plugin-runtime.ts');

async function setup(t, write = async () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'pi-theme-guard-'));
  const id = 'fixture.author';
  const runtime = new PluginRuntime({
    hostEntry: fileURLToPath(new URL('../electron/main/plugin-host-process.mjs', import.meta.url)),
    spawnProcess: forkPluginProcess,
  });
  t.after(async () => { await runtime.unload(id); rmSync(root, { recursive: true, force: true }); });
  const appearance = { appThemePreference: 'dark', updaterLocale: 'en' };
  const host = { call: write };
  wirePluginThemeRuntimeServices({ plugins: runtime, appearance, getHost: () => host,
    sendToRenderer() {}, applyAppThemePreference(theme) { appearance.appThemePreference = theme; }, broadcastAppearance() {} });
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({ schemaVersion: 1, id,
    name: 'Author', version: '1.0.0', main: 'main.js', permissions: ['ui.theme'] }));
  writeFileSync(join(root, 'main.js'), `module.exports = {
    async onPanelInvoke(channel) {
      if (channel === 'preview') return pi.themes.preview({ action: 'capabilities' });
      if (channel === 'dispose') return pi.themes.preview({ action: 'dispose' });
      if (channel === 'stall') return new Promise(() => {});
      await pi.themes.upsert({ id: 'local', label: 'Sample', base: 'light', css: ':root{color:red}' });
      return pi.themes.trial('local');
    }
  };`);
  const load = grants => runtime.loadFromPath(root, grants);
  await load(['ui.theme']);
  return { appearance, load, unload: () => runtime.unload(id), invoke: channel => runtime.invokePanelBridge(id, channel, {}) };
}

test('unloading revokes both canvas protocols even with no headless surface; re-grant reinstalls once', async t => {
  const { load, unload, invoke } = await setup(t);
  const names = () => [...session.fromPartition('persist:pi-plugin-fixture.author').handlers.keys()].sort();
  const installed = ['pi-theme-canvas', 'plugin-asset'];
  await invoke('preview');
  await invoke('preview');
  assert.deepEqual(names(), installed);
  await invoke('dispose'); // headless preview disposal does not close an interactive editor
  assert.deepEqual(names(), installed);
  await unload();
  assert.deepEqual(names(), []);
  await load([]);
  await assert.rejects(invoke('preview'), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(names(), []);
  await unload();
  await load(['ui.theme']);
  await invoke('preview');
  assert.deepEqual(names(), installed);
  await unload();
  assert.deepEqual(names(), []);
});

test('only the requesting panel waits for a slow guard and a confirmed write', async t => {
  const writes = [];
  const saved = Promise.withResolvers();
  const { appearance, invoke } = await setup(t, (method, payload) => {
    writes.push([method, payload]);
    return saved.promise;
  });
  prompt = Promise.withResolvers();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  try {
    const stalled = assert.rejects(invoke('stall'), { code: 'TIMEOUT' });
    const outcome = invoke('trial').then(value => value, error => error.code);
    const guard = await prompt.promise;
    t.mock.timers.tick(14_000);
    guard.loaded.resolve();
    await guard.loaded.promise;
    assert.equal(guard.visible, true);
    t.mock.timers.tick(14_000);
    guard.keep();
    t.mock.timers.tick(3_000);
    await stalled;
    saved.resolve();
    assert.deepEqual(await outcome, { confirmed: true });
    assert.deepEqual(writes, [['settings.set', { theme: 'plugin:fixture.author:local' }]]);
    assert.equal(appearance.appThemePreference, 'plugin:fixture.author:local');
  } finally { saved.resolve(); t.mock.timers.reset(); }
});
