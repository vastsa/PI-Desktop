#!/usr/bin/env node
// The live path never starts the loopback provider.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentSidecar } from '../packages/host-runtime/dist/agent-sidecar.js';
import { PROTOCOL_VERSION } from '../packages/shared/dist/protocol.js';
import { withScenario } from './e2e/fixture.mjs';
import { resolveHostBinary } from './e2e/host.mjs';
import { beginTurn, createSession, endTurn } from './e2e/session.mjs';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && !['--deepseek', '--preflight'].includes(args[0]))) {
  throw new Error('Usage: node scripts/e2e-billion-context.mjs [--preflight | --deepseek]');
}
const apiKey = args[0] === '--deepseek' ? process.env.DEEPSEEK_API_KEY?.trim() : undefined;
delete process.env.DEEPSEEK_API_KEY;
if (args.length) {
  if (args[0] === '--deepseek' && !apiKey) throw new Error('Set DEEPSEEK_API_KEY before using --deepseek');
  const { runDeepSeek } = await import('../examples/plugins/billion-context/test/deepseek.mjs');
  await runDeepSeek(apiKey, { preflight: args[0] === '--preflight' });
} else {
  await runLoopback();
}

async function runLoopback() {
const root = fileURLToPath(new URL('../examples/plugins/billion-context/', import.meta.url));
const entry = fileURLToPath(new URL('../packages/agent-runtime/dist/sidecar.js', import.meta.url));
const ticket = randomUUID().slice(0, 8);
const original = `traceAlpha ticket: ${ticket}\n${'Record checked: shipment delivered.\n'.repeat(170)}`;
const summary = 'Verified the completed shipment audit. All deliveries arrived; the ticket is in the archived records.';
const folded = `[Folded history b1]\n${summary}`;

const requests = [];
const actions = [];
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const payload = JSON.parse(body);
  const assistant = payload.messages.filter(m => m.role === 'assistant').map(m => m.content);
  requests.push({ assistant, tools: payload.tools.map(t => t.function.name), reminder: body.includes('<context_budget>') });
  const call = actions.shift();
  const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, type: 'function', id: randomUUID(),
    function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { role: 'assistant', content: 'Done.' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
});
await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
try {
  await withScenario('E2E-EXTENSION-session-context-strategy', async ({ host, workspace }) => {
    const { id: sessionId } = await createSession(host, workspace, 'Synthetic ACP audit');
    const seed = await beginTurn(host, sessionId);
    for (const [index, content] of ['Audit', original, 'Review', 'Recorded.'].entries()) {
      await host.call('session.appendMessage', { sessionId, turnId: seed, message: {
        id: `row-${index}`, role: index % 2 ? 'assistant' : 'user', content,
        createdAt: new Date(index + 1).toISOString(), status: 'complete',
      } });
    }
    await endTurn(host, seed);
    const provider = { id: 'fixture', name: 'Fixture', modelId: 'fixture', apiKey: 'fixture', authKind: 'api_key',
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, supportsReasoning: false, supportedThinkingLevels: ['off'] };
    const spec = { id: 'demo.billion-context', label: 'ACP', entry: join(root, 'index.js'), root, source: 'plugin' };
    async function turn(content, tools, enabled = true) {
      const turnId = await beginTurn(host, sessionId);
      const userMessageId = randomUUID();
      const append = message => host.call('session.appendMessage', { sessionId, turnId, message });
      await append({ id: userMessageId, role: 'user', content, createdAt: new Date().toISOString() });
      const sidecar = new AgentSidecar({ launch: { command: process.execPath, args: [entry], cwd: workspace,
        env: { PATH: process.env.PATH, HOME: workspace, USERPROFILE: workspace, SystemRoot: process.env.SystemRoot } },
        onStderr: chunk => process.stderr.write(chunk) });
      sidecar.setHost({ call: host.call.bind(host), onNotification: () => () => {}, onExit: () => () => {} });
      const rows = new Map();
      const results = new Map();
      const errors = [];
      let writes = Promise.resolve();
      const persist = row => { writes = writes.then(() => append(row)).catch(error => { errors.push(error.message); }); };
      const ended = Promise.withResolvers();
      const timer = setTimeout(() => ended.reject(new Error('Sidecar turn timed out')), 20000);
      sidecar.onNotification((method, envelope) => {
        if (method !== 'agent.event' || envelope.turnId !== turnId) return;
        const { event } = envelope;
        if (event.type === 'error') errors.push(event.error);
        if (event.type === 'message_end') persist(event.message);
        if (event.type === 'tool_start') rows.set(event.toolCallId, {
          id: event.toolCallId, role: 'tool', content: '', toolCallId: event.toolCallId,
          toolName: event.toolName, toolArgs: event.args, createdAt: new Date().toISOString(),
        });
        if (event.type === 'tool_end') {
          const row = rows.get(event.toolCallId);
          if (event.isError) errors.push(event.result);
          results.set(row.toolName, event.result);
          persist({ ...row, toolResult: event.result, isError: event.isError, toolStatus: event.isError ? 'error' : 'success' });
        }
        if (event.type === 'agent_end') ended.resolve();
      });
      for (const [name, args] of tools) actions.push({ name: 'ToolSearch', args: { query: name } }, { name, args });
      const first = requests.length;
      try {
        await Promise.all([ended.promise, sidecar.call('agent.prompt', {
          sessionId, turnId, userMessageId, content, mode: 'agent', provider, thinkingLevel: 'off',
          projectPath: workspace, trustedExtensions: enabled ? [spec] : [],
          commandShell: { id: 'bash', label: 'Bash', dialect: 'posix', available: true, isDefault: true },
        })]);
        await writes;
        assert.deepEqual(errors, []);
        await endTurn(host, turnId);
        const sent = requests.slice(first);
        assert.equal(sent.length, tools.length * 2 + 1);
        assert(sent.every(r => r.tools.includes('new_context') === !enabled && (!enabled || !r.reminder)));
        return { sent, results };
      } finally {
        clearTimeout(timer);
        await sidecar.dispose();
        await writes;
      }
    }
    const fold = await turn('Fold audit', [['compress', { startRef: 'm00002', endRef: 'm00002', summary }]]);
    assert(fold.sent[0].assistant.includes(original));
    assert(fold.sent.at(-1).assistant.includes(folded) && !fold.sent.at(-1).assistant.includes(original));
    console.log('PASS: production sidecar and host folded the source record');
    await host.restart(PROTOCOL_VERSION);
    const restore = await turn('Recover audit', [['search_context', { query: 'traceAlpha' }], ['decompress', { blockId: 'b1' }]]);
    assert(restore.sent[0].assistant.includes(folded) && !restore.sent[0].assistant.includes(original));
    assert.match(JSON.stringify(restore.results.get('search_context')), /b1/);
    assert(restore.sent.at(-1).assistant.includes(original) && !restore.sent.at(-1).assistant.includes(folded));
    const { session } = await host.call('session.get', { id: sessionId });
    assert(session.messages.find(row => row.id === 'row-1')?.content === original);
    console.log('PASS: restart restored the fold, search found b1, decompression recovered the exact original');
    const native = await turn('Continue without ACP', [], false);
    assert(native.sent[0].assistant.includes(original));
    console.log('PASS: disabling the strategy restored native context tools');
  }, resolveHostBinary(), tmpdir(), PROTOCOL_VERSION);
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
}
