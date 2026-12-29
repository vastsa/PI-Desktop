import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from 'node:module';
import test from 'node:test';
import { Host } from '../../../scripts/e2e/host.mjs';
import { repositoryRoot } from '../../../scripts/e2e/boot.mjs';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const renderer = await import('../src/lib/api.ts');
const { createProviderCatalogRuntime } = await import('../electron/main/runtime/provider-catalog.ts');
const main = createProviderCatalogRuntime({ getHost: () => null, modelsDevCatalog: {} });
const root = repositoryRoot();
const hostName = process.platform === 'win32' ? 'pi-desktop-host-core.exe' : 'pi-desktop-host-core';
const hostBinary = [
  process.env.PI_DESKTOP_HOST_BIN,
  join(root, 'target', 'debug', hostName),
  join(root, '..', '..', 'target', 'debug', hostName),
].find((candidate) => candidate && existsSync(candidate));

test('legacy context card settings remain compatible across both settings boundaries', () => {
  const previous = globalThis.window;
  globalThis.window = { piDesktop: { platform: 'win32' } };
  try {
    for (const stored of [{}, { sessionContextDefaultOpen: false }, { sessionContextDefaultOpen: true }]) {
      const received = renderer.normalizeSettings(main.normalizeSettings(stored));
      assert.equal(received.sessionContextDefaultOpen, stored.sessionContextDefaultOpen !== false);
      assert.equal(main.validateSettingsWrite(renderer.validateSettingsWrite(received)).sessionContextDefaultOpen, received.sessionContextDefaultOpen);
    }
    for (const validate of [renderer.validateSettingsWrite, main.validateSettingsWrite]) {
      for (const bad of ['false', null, 1]) assert.throws(() => validate({ sessionContextDefaultOpen: bad }), /sessionContextDefaultOpen/);
    }
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});

test('a legacy context card value survives a Host restart', { skip: !hostBinary && 'Host binary not built' }, async () => {
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'session-context-settings-'));
  const host = new Host(hostBinary, directory, { quiet: true });
  try {
    await host.start();
    await host.call('settings.set', { sessionContextDefaultOpen: false });
    assert.equal((await host.call('settings.get')).sessionContextDefaultOpen, false);
    await host.restart();
    assert.equal((await host.call('settings.get')).sessionContextDefaultOpen, false);
  } finally {
    await host.stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('a manual context close survives the header remount', async () => {
  const visibility = await import('../src/features/chat/context/context-visibility.ts');
  visibility.rememberManualClose();
  assert.equal(visibility.hasManualClose(), true);
  visibility.forgetSessionContextVisibility('session-a');
  assert.equal(visibility.hasManualClose(), true);
  visibility.forgetManualClose();
  assert.equal(visibility.hasManualClose(), false);
  // The toggle must honor the remembered close on remount and record closes.
  const card = readFileSync(new URL('../src/features/chat/context/SessionContextCard.tsx', import.meta.url), 'utf8');
  assert.match(card, /!hasManualClose\(\) && canAutoRevealContext/);
  assert.match(card, /rememberManualClose\(\)/);
  assert.match(card, /forgetManualClose\(\)/);
});

test('card close, Review All and the delegate list have explicit owner-driven behavior', () => {
  const surface = readFileSync(new URL('../src/features/chat/context/ContextCardSurface.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(surface, /addEventListener\("pointerdown"|addEventListener\("focusin"|addEventListener\("keydown"/);
  assert.match(surface, /onClick=\{\(\) => onClose\(true\)\}/);
  assert.match(surface, /common\.close/);
  const card = readFileSync(new URL('../src/features/chat/context/SessionContextCard.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(card, /sessionContextDefaultOpen/);
  assert.match(card, /useState<"closed" \| "auto" \| "manual">\("closed"\)/);
  assert.ok(card.includes('hidden={!visible}'));
  assert.match(card, /total: files\.total, onMore: \(\) => openReview\(\)/);
  assert.match(card, /<DelegateGroup /);
  assert.doesNotMatch(card, /GitContextDialog|chat\.contextCard\.history/);
  assert.doesNotMatch(card, /modalOpen=/);
  const delegates = readFileSync(new URL('../src/features/chat/context/DelegateGroup.tsx', import.meta.url), 'utf8');
  assert.match(delegates, /chat\.subagentStatus\.\$\{delegate\.status\}/);
  assert.doesNotMatch(delegates, /onMore|contextCard\.all/);
});
