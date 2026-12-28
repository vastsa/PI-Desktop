import test from 'node:test';
import assert from 'node:assert/strict';
import { runtimeThemes } from '../electron/main/plugin-runtime-themes.ts';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { themeAssetUrl } from '@pi-desktop/plugin-sdk';
import { forkPluginProcess } from './helpers/plugin-projects.mjs';

const { PluginRuntime } = await import('../electron/main/plugin-runtime.ts');

test('theme authoring: permission, ownership, resource allowlist and non-mutating preview', async () => {
  let grant = false;
  const themes = new Map();
  const calls = [];
  const api = runtimeThemes({ pluginId: 'test.studio', themes, localId: /^[a-z]+$/,
    authorize() { if (!grant) throw Error('denied'); }, error: (code, message) => Object.assign(Error(message), { code }),
    services: () => ({ previewTheme: (owner, input, urls) => ({ owner, input, urls }), trialTheme: id => id,
      onPluginThemesChanged: owner => calls.push(owner) }),
    asset: () => null, previewAsset: target => target === 'mine.svg' ? 'plugin-asset://test.studio/mine.svg' : null });
  await assert.rejects(api.preview({ action: 'render' }), /denied/);
  await assert.rejects(api.trial('own'), /denied/);
  grant = true;
  for (const target of ['https://example.invalid/a.png','file:///outside.png','outside.png']) {
    await assert.rejects(api.preview({ action: 'render', css: `.x{background:url(${target})}` }), { code: 'INVALID_ARGUMENT' });
  }
  const frame = await api.preview({ action: 'render', css: '.tool-row.open{background:url(mine.svg)}', approvedAssets: ['outside.png'] });
  assert.deepEqual(frame.urls, ['plugin-asset://test.studio/mine.svg']);
  assert.equal(themes.size, 0);
  assert.deepEqual(calls, []);
  const id = 'plugin:test.studio:own';
  themes.set(id, { pluginId: 'test.studio', windowCornerRadius: 0 });
  await api.upsert({ id: 'own', css: '.thread-item.active{color:gold}' });
  assert.equal(themes.get(id).windowCornerRadius, 0);
  await assert.rejects(api.trial('plugin:other:own'), { code: 'NOT_FOUND' });
  await assert.rejects(api.remove('plugin:other:own'), { code: 'NOT_FOUND' });
  assert.equal(await api.trial('own'), id);
  await api.remove('own');
  assert.deepEqual(calls, ['test.studio', 'test.studio']);
  await assert.rejects(api.trial('own'), { code: 'NOT_FOUND' });
});

test('preview shares installed and data assets with apply but cannot capture external assets', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-theme-preview-'));
  const pluginId = 'demo.studio';
  const changes = [];
  const runtime = new PluginRuntime({
    hostEntry: fileURLToPath(new URL('../electron/main/plugin-host-process.mjs', import.meta.url)),
    spawnProcess: forkPluginProcess,
    previewTheme: async (owner, input, urls) => ({ owner, css: input.css, urls }),
    onPluginThemesChanged: owner => changes.push(owner),
    setThemePreference: async id => changes.push(id),
  });
  t.after(() => runtime.unload(pluginId));
  const previous = process.env.PI_DESKTOP_DATA_DIR;
  process.env.PI_DESKTOP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_DESKTOP_DATA_DIR;
    else process.env.PI_DESKTOP_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const install = join(root, 'install');
  mkdirSync(install);
  const data = join(root, 'plugins', 'data', pluginId);
  mkdirSync(data, { recursive: true });
  writeFileSync(join(install, 'manifest.json'), JSON.stringify({
    schemaVersion: 1, id: pluginId, name: 'Studio', version: '1.0.0', main: 'main.js', permissions: ['ui.theme'],
  }));
  writeFileSync(join(install, 'main.js'), `module.exports = {
    onPanelInvoke(channel, input) { return pi.themes.preview(input); }
  };`);
  const image = join(install, 'background.png');
  const font = join(data, 'local font.woff2');
  const outside = join(root, 'install-other');
  mkdirSync(outside);
  const external = join(outside, 'private.png');
  writeFileSync(external, 'external');
  writeFileSync(image, 'image');
  writeFileSync(font, 'font');
  await runtime.loadFromPath(install, ['ui.theme']);
  const invoke = (channel, input) => runtime.invokePanelBridge(pluginId, channel, input);
  const themeId = `plugin:${pluginId}:own`;
  const background = file => `body{background:url("${pathToFileURL(file)}")}`;
  const rejectPreview = file => assert.rejects(
    invoke('studio.preview', { action: 'render', css: background(file) }), { code: 'INVALID_ARGUMENT' });
  await rejectPreview(external);
  assert.equal(runtime.resolveThemeAsset(pluginId, external), null);
  await invoke('themes.upsert', { id: 'own', css: background(external) });
  await invoke('app.setTheme', { themeId });
  const active = structuredClone(runtime.getThemes());
  await rejectPreview(external);
  assert.equal(Buffer.from(runtime.resolveThemeAsset(pluginId, external)).toString(), 'external');
  for (const dir of [install, data]) {
    symlinkSync(outside, join(dir, 'link'), 'junction');
    await rejectPreview(join(dir, 'link', 'private.png'));
  }
  const css = `@font-face{font-family:Demo;src:url("${pathToFileURL(font)}")}body{background:url("${image.replaceAll('\\', '/')}")}`;
  const frame = await invoke('studio.preview', { action: 'render', css });
  assert.equal(frame.owner, pluginId);
  assert.deepEqual(frame.urls, [themeAssetUrl(pluginId, font), themeAssetUrl(pluginId, image)]);
  for (const [path, content] of [[image, 'image'], [font, 'font']]) {
    assert.equal(Buffer.from(runtime.resolveThemeAsset(pluginId, path)).toString(), content);
  }
  for (const target of ['background.png', pathToFileURL(join(install, 'main.js')), pathToFileURL(join(root, 'missing.png'))]) {
    const invalid = `body{background:url("${target}")}`;
    await assert.rejects(invoke('studio.preview', { action: 'render', css: invalid }), { code: 'INVALID_ARGUMENT' });
    await assert.rejects(invoke('themes.upsert', { id: 'own', css: invalid }), { code: 'INVALID_ARGUMENT' });
  }
  assert.deepEqual(runtime.getThemes(), active);
  assert.deepEqual(changes, [pluginId, themeId]);
  await invoke('themes.upsert', { id: 'own', css });
  assert.equal(runtime.getThemes()[0].css, frame.css);
});
