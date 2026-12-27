import test from 'node:test';
import assert from 'node:assert/strict';
import { runtimeThemes } from '../electron/main/plugin-runtime-themes.ts';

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
