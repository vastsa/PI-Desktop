import assert from 'node:assert/strict';
import test from 'node:test';
import { createModeSelectionLock } from '../src/stores/runtime/mode-selection-lock.ts';

test('a submission waits for the selected mode to be acknowledged', async () => {
  const lock = createModeSelectionLock();
  const selection = lock.begin('chat', 'plan');
  const sends = [];
  const send = lock.pending('chat').then(accepted => { if (accepted) sends.push('plan'); });
  assert.equal(lock.pending('other'), undefined);
  await Promise.resolve();
  assert.deepEqual(sends, []);
  selection.finish(true);
  await send;
  assert.deepEqual(sends, ['plan']);
  assert.equal(lock.pending('chat'), undefined);
});

test('a newer selection supersedes the old one without admitting a waiting send', async () => {
  const lock = createModeSelectionLock();
  const first = lock.begin('chat', 'plan');
  const send = lock.pending('chat');
  const latest = lock.begin('chat', 'goal');
  first.finish(true);
  assert.equal(lock.mode('chat'), 'goal');
  latest.defer();
  lock.confirmDeferred('chat', 'plan', 'plan');
  assert.equal(lock.mode('chat'), 'goal');
  lock.confirmDeferred('chat', 'goal', 'goal');
  assert.equal(await send, true);
  assert.equal(lock.pending('chat'), undefined);
});

test('failed or cancelled mode changes release the lock without sending', async () => {
  const lock = createModeSelectionLock();
  const selection = lock.begin('chat', 'plan');
  selection.defer();
  const failed = lock.pending('chat');
  lock.confirmDeferred('chat', 'plan');
  assert.equal(await failed, false);
  lock.begin('chat', 'goal');
  const cancelled = lock.pending('chat');
  lock.cancel('chat');
  assert.equal(await cancelled, false);
});
