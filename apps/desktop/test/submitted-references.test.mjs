import { register } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { routeSubmittedReferences } = await import('../electron/main/services/submitted-references.ts');
const { activeDelegationRole, recordActiveBackgroundSubagents } = await import('../electron/main/runtime/background-subagent-registry.ts');

test('only submitted opaque IDs reach the active granted owner, without unrelated text', () => {
  const seen = [];
  const identity = { sessionId: 'a', turnId: 'b', messageId: 'c' };
  const id = 'obj:12345678-1234-4234-a234-123456789abc';
  const loaded = { ready: true, manifest: { renderer: 'main.js' }, permissions: new Set(['renderer.extension', 'session.observe']) };
  const runtime = { getLoaded: () => loaded, broadcastEvent(name, args, filter) {
    assert.equal(filter('other'), false);
    assert.equal(filter('p.test'), true);
    seen.push([name, args]);
  } };
  const prompt = `private [[pi-ref:p.test:${id}]] [[pi-ref:other:${id}]] [[pi-ref:p.test:wrong]] [[pi-ref:p.test:${id}]]`;
  const send = () => routeSubmittedReferences(runtime, identity, prompt, p => p === 'p.test');
  send();
  assert.deepEqual(seen, [['session:referencesSubmitted', [{ ...identity, references: [id] }]]]);
  loaded.permissions.delete('session.observe'); send();
  loaded.permissions.add('session.observe'); loaded.disposing = true; send();
  assert.equal(seen.length, 1);
});

test('delegate attribution is scoped to the active task and disappears on stop', () => {
  const runtime = { sidecar: {} };
  const entry = { taskTurnId: 't', status: 'running', agentName: 'review', delegationId: 'd' };
  const record = () => recordActiveBackgroundSubagents(runtime, { sessionId: 's', subagents: [entry] });
  record();
  assert.equal(activeDelegationRole(runtime, 's', 't', 'd'), 'review');
  assert.equal(activeDelegationRole(runtime, 's', 'other', 'd'), undefined);
  assert.equal(activeDelegationRole(runtime, 'another', 't', 'd'), undefined);
  entry.stopRequested = true; record();
  assert.equal(activeDelegationRole(runtime, 's', 't', 'd'), undefined);
});
