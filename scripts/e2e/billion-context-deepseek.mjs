// Paid test only. Keep the official key out of Electron, the host and the plugin.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const allowed = new Set(['ToolSearch', 'acp_status', 'compress', 'search_context', 'decompress']);
const endpoint = 'https://api.deepseek.com/chat/completions';
const model = 'deepseek-v4-flash';

// Inspect the complete SSE response before releasing any tool call to the agent.
export function inspectResponse(text, names) {
  const calls = new Map();
  let usage, finished, done = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') { done = true; continue; }
    const event = JSON.parse(data);
    assert(!event.error && !done);
    if (event.usage) usage = event.usage;
    for (const choice of event.choices ?? []) {
      assert(choice.index === 0 && !choice.delta?.function_call);
      if (choice.finish_reason) finished = choice.finish_reason;
      for (const part of choice.delta?.tool_calls ?? []) {
        assert(Number.isSafeInteger(part.index));
        calls.set(part.index, (calls.get(part.index) ?? '') + (part.function?.name ?? ''));
      }
    }
  }
  assert(done && finished === (calls.size ? 'tool_calls' : 'stop'));
  assert(Number.isSafeInteger(usage?.prompt_tokens) && Number.isSafeInteger(usage?.completion_tokens));
  for (const name of calls.values()) assert(allowed.has(name) && names.includes(name));
  return { calls: [...calls.values()], input: usage.prompt_tokens, output: usage.completion_tokens };
}

export async function startDeepSeek(apiKey, port, log) {
  assert(apiKey?.trim());
  const token = randomUUID();
  const reports = [];
  let sent = 0, failed = false;
  const server = createServer(async (req, res) => {
    const reject = () => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Live E2E request refused' } }));
    };
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' ||
        req.headers.authorization !== `Bearer ${token}` || failed) return reject();
    let stage = 'request validation';
    try {
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        raw += chunk;
        assert(raw.length <= 256000);
      }
      const body = JSON.parse(raw);
      assert(body.model === model && body.stream && !raw.includes(apiKey) && !raw.includes(token));
      const names = body.tools.map(t => t.function.name);
      const tools = body.tools.filter(t => allowed.has(t.function.name));
      assert(!names.includes('new_context') && tools.length);
      assert(body.messages.some(m => m.role === 'system' && m.content.includes('Use acp_status')));
      assert(body.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('ACP shipment audit')));
      // Preserve the session transcript and plugin instructions. Exclude unrelated
      // machine-specific Desktop instructions and non-test tool declarations.
      const messages = body.messages.map(m => m.role === 'system'
        ? { role: 'system', content: 'Use ToolSearch for unavailable tools. ' +
          m.content.split('\n').filter(line => line.includes('Use acp_status')).join('\n') } : m);
      const request = JSON.stringify({ model, messages, tools, stream: true, stream_options: { include_usage: true },
        thinking: { type: 'disabled' }, max_tokens: 512, temperature: 0 });
      assert(!request.includes(process.cwd()) && !request.includes('/Users/') && !request.includes('/home/'));
      assert(!failed && sent < 12);
      const index = ++sent;
      stage = 'official API';
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: request,
      });
      stage = `HTTP ${response.status}`;
      if (!response.ok) { await response.body?.cancel(); throw new Error('API rejected request'); }
      stage = 'SSE validation';
      const text = await response.text();
      const report = inspectResponse(text, names);
      reports.push(report);
      appendFileSync(log, JSON.stringify({ messages: messages.filter(m => m.role !== 'system'), ...report }) + '\n', { mode: 0o600 });
      console.log(`DeepSeek ${index}/12: ${report.calls.join(',') || 'answer'} input=${report.input} output=${report.output}`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(text);
    } catch (err) {
      failed = true;
      console.error(`Live test stopped at ${stage} after ${sent} requests (${err.name})`);
      reject();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  return {
    token,
    verify() {
      assert(!failed && reports.length === sent && sent <= 12);
      const names = new Set(reports.flatMap(r => r.calls));
      for (const name of allowed) assert(names.has(name), `Missing model call: ${name}`);
    },
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      const total = key => reports.reduce((sum, r) => sum + r[key], 0);
      console.log(`DeepSeek official requests=${sent}, verified=${reports.length}, input=${total('input')}, output=${total('output')}`);
    },
  };
}
