import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { contextDelegates, delegateElapsedMs, delegateSpeed } = await import('../src/features/chat/context/session-delegates.ts');
const { isSubagentStyle, resolveSubagentStyle } = await import('@pi-desktop/shared');

const createdAt = '2026-11-30T00:00:00.000Z';
const call = (id, delegationId, { status = 'running', startedAt, completedAt, resume, model, thinkingLevel } = {}) => ({
  id, role: 'tool', toolName: 'Task', toolCallId: id, toolStatus: 'success', createdAt, content: '',
  toolArgs: { agent: 'explorer', task: `Brief ${id}`, ...(resume ? { resume } : {}) },
  toolResult: { details: { delegationId, status, thinkingLevel, ...(model ? { modelId: model } : {}),
    ...(startedAt === undefined ? {} : { startedAt }), ...(completedAt === undefined ? {} : { completedAt }) } },
});
const reply = (parent, input, output, extra = {}) => ({
  id: `${parent}-${input}`, role: 'assistant', content: '', createdAt, parentToolCallId: parent, agentName: 'reviewer',
  usage: { inputTokens: input, outputTokens: output, cacheReadTokens: 10, totalTokens: 0 }, ...extra,
});

test('a resumed chain is one row whose run time, tokens and speed add up across its calls', () => {
  const messages = [
    { id: 'user', role: 'user', content: 'go', createdAt },
    call('a', 'd-a', { status: 'completed', startedAt: 1_000, completedAt: 5_000, model: 'model-a' }),
    reply('a', 100, 20), reply('a', 200, 20),
    call('b', 'd-b', { startedAt: 2_000 }),
    reply('b', 40, 30, { modelId: 'model-b' }),
    call('c', 'd-c', { status: 'completed', startedAt: 10_000, completedAt: 12_000, resume: 'd-a', model: 'model-c' }),
    reply('c', 50, 10),
  ];
  const [chain, live, ...rest] = contextDelegates(messages, true);
  assert.equal(rest.length, 0, 'the resumed call never gets a row of its own');
  assert.deepEqual([chain.id, chain.agent, chain.model, chain.status], ['d-c', 'reviewer', 'model-c', 'completed']);
  assert.deepEqual([chain.settledMs, chain.runningSince, chain.totalTokens, chain.outputTokens], [6_000, null, 430, 50]);
  assert.equal(delegateElapsedMs(chain, 99_000), 6_000, 'settled time does not tick');
  assert.equal(delegateSpeed(chain, 6_000), 50 * 1000 / 6_000);
  assert.deepEqual([live.id, live.status, live.model, live.runningSince], ['d-b', 'running', 'model-b', 2_000]);
  assert.equal(delegateElapsedMs(live, 7_000), 5_000, 'running time ticks from its start');
  assert.equal(delegateSpeed(live, 5_000), 6);
});

test('context uses the latest effective thinking level, never the requested level or an earlier run', () => {
  const original = call('a', 'd-a', { status: 'completed', thinkingLevel: 'low' });
  for (const level of ['high', 'off', 'omit', 'unknown', undefined]) {
    const resumed = call('b', 'd-b', { resume: 'd-a', thinkingLevel: level });
    resumed.toolArgs.thinkingLevel = 'max';
    const [chain] = contextDelegates([original, resumed], true);
    assert.equal(chain.thinkingLevel, level === 'high' ? 'high' : undefined);
  }
});

test('unrecorded time and usage are not estimated; a creating call ticks from its own timestamp', () => {
  const stale = call('old', 'd-old', { startedAt: 1_000 });
  const [ended] = contextDelegates([stale], false);
  assert.deepEqual([ended.status, ended.timed, ended.totalTokens], ['aborted', false, null],
    'a settled turn aborts a delegate left running, without inventing its run time');
  assert.equal(delegateElapsedMs(ended, 9_000), null);
  assert.equal(delegateSpeed(ended, null), null);
  const creating = { id: 'new', role: 'tool', toolName: 'Task', toolCallId: 'new', toolStatus: 'running', createdAt, content: '',
    toolArgs: { agent: 'explorer', task: 'Spawn', model: 'requested-model' } };
  const [live] = contextDelegates([creating], true);
  assert.deepEqual([live.creating, live.status, live.model, live.runningSince],
    [true, 'running', 'requested-model', Date.parse(createdAt)]);
});

test('subagent style: topology stays the default and the retired composer bar reads as single rows', () => {
  for (const settings of [undefined, null, {}, { subagentStyle: 'future' }, { subagentStyle: 'transcript' }]) {
    assert.equal(resolveSubagentStyle(settings), 'transcript');
  }
  assert.equal(resolveSubagentStyle({ subagentStyle: 'rows' }), 'rows');
  assert.equal(resolveSubagentStyle({ subagentStyle: 'bar' }), 'rows');
  assert.equal(isSubagentStyle('bar'), false, 'the retired value is never written again');
  assert.equal(isSubagentStyle('rows'), true);
});
