import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TrustedExtensionRunner, clearTrustedExtensionCache } from '../../../../packages/agent-runtime/dist/extensions/runner.js';
import { createSessionStorage } from '../../../../packages/agent-runtime/dist/extensions/session-storage.js';
import { PROTOCOL_VERSION } from '../../../../packages/shared/dist/protocol.js';
import { withScenario } from '../../../../scripts/e2e/fixture.mjs';
import { resolveHostBinary } from '../../../../scripts/e2e/host.mjs';
import { beginTurn, createSession, endTurn } from '../../../../scripts/e2e/session.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const model = 'deepseek-v4-flash';

// Only the synthetic record and one registered tool leave the test process.
async function requestTool(apiKey, tool, record, instruction) {
  const { name, description, parameters } = tool;
  const response = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model, thinking: { type: 'disabled' }, max_tokens: 256,
      tools: [{ type: 'function', function: { name, description, parameters } }],
      tool_choice: { type: 'function', function: { name } },
      messages: [
        { role: 'user', content: 'Review this synthetic shipment audit.' },
        { role: 'assistant', content: record },
        { role: 'user', content: instruction },
      ],
    }),
  });
  if (!response.ok) throw new Error(`DeepSeek ${name}: HTTP ${response.status}`);
  const { choices, usage } = await response.json();
  const calls = choices?.[0]?.message?.tool_calls;
  assert(choices?.[0]?.finish_reason === 'tool_calls' && calls?.length === 1 &&
    calls[0].type === 'function' && calls[0].function?.name === name, `Expected one ${name} call`);
  const args = JSON.parse(calls[0].function.arguments);
  assert(args && typeof args === 'object' && !Array.isArray(args));
  assert.deepEqual(Object.keys(args).sort(), Object.keys(parameters.properties).sort());
  console.log(`DeepSeek ${name}: input=${usage?.prompt_tokens}, output=${usage?.completion_tokens}`);
  return args;
}

async function openRunner(host, sessionId, cwd) {
  const { session } = await host.call('session.get', { id: sessionId });
  const entries = session.messages.map(({ id, role, content, createdAt }, i) => {
    const timestamp = Date.parse(createdAt);
    const message = role === 'user' ? { role, content, timestamp } : {
      role, content: [{ type: 'text', text: content }], timestamp, stopReason: 'stop',
      api: 'openai-completions', provider: 'deepseek', model,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    return { id, parentId: session.messages[i - 1]?.id ?? null, message };
  });
  const runner = new TrustedExtensionRunner({
    specs: [{ id: 'demo.billion-context', root, entry: join(root, 'index.js'), label: 'ACP', source: 'plugin' }],
    bridge: {
      sessionId, cwd, getSessionEntries: () => entries,
      sessionStorage: (extensionId, signal) => createSessionStorage({ sessionId, extensionId, signal, host }),
      getContextUsage: () => ({ contextWindow: 64000 }),
      publishCommands() {}, publishDiagnostics() {},
    },
  });
  const tools = () => runner.getAgentTools();
  return {
    runner,
    async load() {
      await runner.load();
      assert.equal(runner.contextStrategyId, 'billion-context');
    },
    tool(name) {
      const tool = tools().find(t => t.name === name);
      assert(tool, `Missing ${name}`);
      return tool;
    },
    async run(name, args) {
      const result = await this.tool(name).execute(randomUUID(), args);
      return JSON.parse(result.content[0].text);
    },
    async project() {
      const output = await runner.transformContext(entries.map(row => row.message));
      assert(output && output.length === entries.length, 'Unexpected projection or strategy fallback');
      return output[1].content[0].text;
    },
  };
}

export async function runDeepSeek(apiKey, { preflight = false } = {}) {
  if (!preflight) assert(apiKey, 'Missing DeepSeek credential');
  const marker = `traceAlpha-${randomUUID().slice(0, 8)}`;
  const original = `${marker}\n${'Record checked: shipment delivered.\n'.repeat(170)}`;
  await withScenario('acp-deepseek', async ({ host, workspace }) => {
    const { id: sessionId } = await createSession(host, workspace, 'Synthetic shipment audit');
    const turnId = await beginTurn(host, sessionId);
    for (const [i, content] of ['Audit', original, 'Continue', 'Recorded.'].entries()) {
      await host.call('session.appendMessage', { sessionId, turnId, message: {
        id: `row-${i}`, role: i % 2 ? 'assistant' : 'user', content,
        createdAt: new Date(i + 1).toISOString(), status: 'complete',
      } });
    }
    await endTurn(host, turnId);
    let acp = await openRunner(host, sessionId, workspace);
    try {
      await acp.load();
      const { candidates } = await acp.run('acp_status', {});
      const ref = candidates.find(row => row.preview.includes(marker))?.ref;
      assert(ref && await acp.project() === original, 'Missing original audit record');
      const compress = acp.tool('compress');
      acp.tool('search_context');
      acp.tool('decompress');
      if (preflight) {
        console.log(`PASS: Host Core and ACP ready, ${ref} (${original.length} characters), zero provider calls`);
        return;
      }
      const fold = await requestTool(apiKey, compress, original,
        `Call compress with startRef and endRef both ${ref}. Write an English summary of 80 to 200 characters. Omit the trace identifier.`);
      assert(fold.startRef === ref && fold.endRef === ref && typeof fold.summary === 'string' &&
        fold.summary.trim().length >= 50 && fold.summary.length <= 500 && !fold.summary.includes(marker));
      const { blockId } = await acp.run('compress', fold);
      const folded = await acp.project();
      assert(blockId && folded === `[Folded history ${blockId}]\n${fold.summary}`);
      console.log(`PASS: ${blockId} reduced ${original.length} characters to ${folded.length}`);
      await acp.runner.dispose();
      clearTrustedExtensionCache();
      await host.restart(PROTOCOL_VERSION);
      acp = await openRunner(host, sessionId, workspace);
      await acp.load();
      const recovered = await acp.project();
      assert(recovered === folded, 'Fold lost across restart');
      const hits = await acp.run('search_context', { query: 'traceAlpha' });
      assert(JSON.stringify(hits).includes(blockId), 'Search did not recover the original record');
      const restore = await requestTool(apiKey, acp.tool('decompress'), recovered,
        'Call decompress to restore the block identified in the folded history header.');
      assert(restore.blockId === blockId, 'Unexpected restore target');
      assert.equal((await acp.run('decompress', restore)).restored, blockId);
      assert(await acp.project() === original, 'Restored text differs from original');
      console.log('PASS: restart, search and byte-for-byte restore');
    } finally {
      await acp.runner.dispose();
      clearTrustedExtensionCache();
    }
  }, resolveHostBinary(), tmpdir(), PROTOCOL_VERSION);
}
