import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';

const user = (content, timestamp) => ({ role: 'user', content, timestamp });
const note = 'Concluded the fixture audit. Preserve the exact metrics for the final report.';

// Exercise the extension API without starting Desktop or a provider. The host
// integration test separately uses the production loader and runner.
async function start(messages, persisted = new Map(), host = { strategy: 'billion-context' }) {
  const entry = new URL('../index.js', import.meta.url);
  assert.ok(existsSync(entry), 'The example must ship a native extension entry point');
  const { default: activate } = await import(entry);
  const tools = new Map();
  let strategy;
  let prompt;
  await activate({
    registerContextStrategy: value => { strategy = value; },
    getContextStrategy: () => host.strategy,
    registerTool: tool => tools.set(tool.name, tool),
    on: (name, handler) => {
      assert.equal(name, 'before_agent_start');
      prompt = handler;
    },
  });
  assert.equal(strategy.id, 'billion-context');
  const ctx = {
    sessionManager: {
      getBranch: () => messages.map((message, index) => ({ id: `row-${index}`, type: 'message', message })),
    },
    sessionStorage: {
      get: async key => persisted.has(key) ? JSON.parse(persisted.get(key)) : undefined,
      set: async (key, value) => { persisted.set(key, JSON.stringify(value)); },
      delete: async key => { persisted.delete(key); },
    },
    getContextUsage: () => ({ tokens: 16000, contextWindow: 32000 }),
  };
  return {
    tools,
    prompt,
    async run(name, args = {}) {
      const result = await tools.get(name).execute('test', args, undefined, undefined, ctx);
      return result.content[0].text;
    },
    async project(input = messages) {
      return (await strategy.transform(structuredClone(input), ctx)).messages;
    },
  };
}

test('a multi-call assistant and both results fold and restore as one unit', async () => {
  const calls = ['a', 'b'].map(id => ({ type: 'toolCall', id, name: 'read', arguments: { path: id } }));
  const messages = [
    user('Inspect files', 1),
    { role: 'assistant', content: calls, timestamp: 2 },
    ...calls.map(({ id }, i) => ({
      role: 'toolResult', toolCallId: id, toolName: 'read', isError: false, timestamp: 3 + i,
      content: [{ type: 'text', text: `exactMetric${id} ${'data '.repeat(1024)}` }],
    })),
    user('Continue', 5), user('Verify', 6),
  ];
  const original = structuredClone(messages);
  const store = new Map();
  const plugin = await start(messages, store);
  assert.match(await plugin.run('acp_status'), /m00002/);
  assert.match(await plugin.run('compress', { startRef: 'm00002', endRef: 'm00002', summary: note }), /b1/);
  const folded = await plugin.project();
  assert.equal(folded.length, 4);
  assert.ok(JSON.stringify(folded).includes(note));
  assert.ok(!JSON.stringify(folded).includes('exactMetric'));
  assert.ok(![...store.values()].join('').includes('exactMetric'));
  assert.deepEqual(messages, original);

  const restarted = await start(messages, store);
  assert.deepEqual(await restarted.project(), folded);
  const reloaded = structuredClone(messages);
  reloaded[1].content = calls.map(({ name, id, arguments: args }) => ({ name, arguments: args, id, type: 'toolCall' }));
  assert.deepEqual(await (await start(reloaded, store)).project(), folded);
  assert.match(await restarted.run('search_context', { query: 'exactMetricb' }), /b1/);
  const live = user('Not persisted yet', 7);
  assert.deepEqual(await restarted.project([...messages, live]), [...folded, live]);
  // Native manual checkpoint: don't inject an old summary into a newer window.
  assert.deepEqual(await restarted.project(messages.slice(4)), messages.slice(4));
  assert.match(await restarted.run('decompress', { blockId: 'b1' }), /b1/);
  assert.deepEqual(await restarted.project(), original);
  assert.deepEqual(await (await start(messages, store)).project(), original);
});

test('edited text and an incomplete tool call cannot hide current history', async () => {
  const messages = [
    user('Start', 1),
    { role: 'assistant', content: [{ type: 'text', text: 'previous '.repeat(900) }], timestamp: 2 },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'x', name: 'read', arguments: {} }], timestamp: 3 },
    user('Keep this', 4), user('Latest', 5),
  ];
  const plugin = await start(messages);
  assert.match(await plugin.run('compress', { startRef: 'm00002', endRef: 'm00002', summary: note }), /b1/);
  assert.deepEqual((await plugin.project()).slice(-3), messages.slice(-3));
  messages[1].content[0].text = 'replacement';
  assert.deepEqual(await plugin.project(), messages);
  assert.ok(!(await plugin.run('search_context', { query: 'audit' })).includes(note));
});

test('a Desktop without strategy support keeps native context management', async () => {
  const { default: activate } = await import('../index.js');
  await activate({
    registerTool: () => assert.fail('Unsupported host registered a tool'),
    on: () => assert.fail('Unsupported host registered a hook'),
  });
});

test('a rejected strategy registers neither tools nor prompt hooks', async () => {
  const { default: activate } = await import('../index.js');
  await activate({
    registerContextStrategy: () => false,
    getContextStrategy: () => undefined,
    registerTool: () => assert.fail('Inactive strategy registered a tool'),
    on: () => assert.fail('Inactive strategy registered a hook'),
  });
});

test('mutating tools request sequential execution', async () => {
  const { tools } = await start([]);
  for (const name of ['compress', 'decompress']) assert.equal(tools.get(name).executionMode, 'sequential');
});

test('restoration tolerates timestamp drift but never folds an ambiguous duplicate', async () => {
  const messages = [
    user('Start', 1),
    { role: 'assistant', content: [{ type: 'text', text: 'unambiguous '.repeat(700) }], timestamp: 2 },
    user('Check', 3), user('Next', 4),
  ];
  const store = new Map();
  const plugin = await start(messages, store);
  await plugin.run('compress', { startRef: 'm00002', endRef: 'm00002', summary: note });
  const history = messages.map(msg => ({ ...msg, timestamp: msg.timestamp + 10 }));
  const restored = await start(history, store);
  assert.ok(JSON.stringify(await restored.project(messages)).includes(note));
  const duplicate = [...history, history[1]];
  assert.deepEqual(await restored.project(duplicate), duplicate);
});

const assistant = (text, timestamp) => ({ role: 'assistant', content: [{ type: 'text', text }], timestamp });

test('duplicate assistant text is not offered or persisted, even with different timestamps', async () => {
  const text = 'duplicate '.repeat(600);
  const messages = [user('Start', 1), assistant(text, 2), user('Retry', 3), assistant(text, 4),
    user('Continue', 5), user('Latest', 6)];
  const store = new Map();
  const plugin = await start(messages, store);
  assert.deepEqual(JSON.parse(await plugin.run('acp_status')).candidates.map(c => c.ref), []);
  await assert.rejects(plugin.run('compress', { startRef: 'm00002', endRef: 'm00002', summary: note }));
  assert.equal(store.size, 0);
  assert.deepEqual(await plugin.project(), messages);
});

test('a fold must shrink eligible text including the marker, not count protected user text', async () => {
  const messages = [user('Start', 1), assistant('A'.repeat(6000), 2), user('Keep'.repeat(4000), 3),
    user('Continue', 4), user('Latest', 5)];
  const store = new Map();
  const plugin = await start(messages, store);
  const range = { startRef: 'm00002', endRef: 'm00003' };
  for (const size of [7000, 6000, 5999]) {
    await assert.rejects(plugin.run('compress', { ...range, summary: 'S'.repeat(size) }), /shorter/);
    assert.equal(store.size, 0);
    assert.deepEqual(await plugin.project(), messages);
  }
  assert.equal(JSON.parse(await plugin.run('compress', { ...range, summary: note })).blockId, 'b1');
  assert.deepEqual((await plugin.project()).slice(2), messages.slice(2));
});

test('a mixed range can shrink unique messages but retains every duplicate and user message', async () => {
  const repeated = 'duplicate '.repeat(600);
  const messages = [user('Start', 1), assistant('A'.repeat(3000), 2), assistant(repeated, 3),
    user('Important correction', 4), assistant('B'.repeat(3000), 5), assistant(repeated, 6), user('Latest', 7)];
  const plugin = await start(messages);
  const range = { startRef: 'm00002', endRef: 'm00005', summary: note };
  assert.equal(JSON.parse(await plugin.run('compress', range)).blockId, 'b1');
  const projected = await plugin.project();
  assert.equal(projected[1].content[0].text, `[Folded history b1]\n${note}`);
  assert.deepEqual(projected.slice(2), [messages[2], messages[3], messages[5], messages[6]]);
  await plugin.run('decompress', { blockId: 'b1' });
  assert.deepEqual(await plugin.project(), messages);
});

test('a retired strategy stops advertising folds and refuses its tools', async () => {
  const messages = [user('Start', 1), assistant('A'.repeat(6000), 2), user('Continue', 3), user('Latest', 4)];
  const store = new Map();
  const host = { strategy: 'billion-context' };
  const plugin = await start(messages, store, host);
  assert.match(plugin.prompt({ systemPrompt: 'base' }).systemPrompt, /acp_status/);
  // A failed transform retires the strategy; native compaction takes over.
  host.strategy = undefined;
  assert.equal(plugin.prompt({ systemPrompt: 'base' }), undefined);
  const calls = [
    ['acp_status', {}],
    ['compress', { startRef: 'm00002', endRef: 'm00002', summary: note }],
    ['search_context', { query: 'audit' }],
    ['decompress', { blockId: 'b1' }],
  ];
  for (const [name, args] of calls) await assert.rejects(plugin.run(name, args), /no longer manages/);
  assert.equal(store.size, 0);
});
