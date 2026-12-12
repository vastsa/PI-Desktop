import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectControl, connectRenderer } from '../plugin-ui-slots/clients.mjs';

const root = process.env.E2E_ROOT;
const projectPath = process.env.E2E_PROJECT;
const stateFile = join(root, 'live-acp.json');
const requestLog = join(root, 'requests.jsonl');
const folder = resolve('examples/plugins/billion-context');
assert(existsSync(join(folder, 'node_modules/acp-kernel/package.json')), 'Install the sample dependency');
const control = await connectControl(join(root, 'data'));
const page = await connectRenderer(Number(process.env.E2E_CDP_PORT));
async function invoke(op, ...args) {
  const r = await page.run(([name, params]) => window.piDesktop.invoke(`pi-desktop/${name}`, ...params), [op, args]);
  if (!r.ok) throw new Error(`${op}: ${r.error.code}`);
  return r.data;
}
function trace() {
  return existsSync(requestLog) ? readFileSync(requestLog, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s)) : [];
}
async function turn(sessionId, content) {
  const start = trace().length;
  const { turnId } = await control.tool('pi_agent_prompt', { sessionId, content });
  assert(turnId);
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    const r = await control.tool('pi_agent_status', { sessionId });
    const status = r.status ?? r;
    if (status.currentTurnId === turnId && status.isRunning === false) {
      const sent = trace().slice(start);
      assert(sent.length, 'No validated official response');
      const history = await control.messages(sessionId);
      const reply = history.findLast(m => m.role === 'assistant');
      assert(reply && !reply.error && reply.status !== 'error', 'Agent did not complete the turn');
      return { sent, history, reply: reply.content.trim() };
    }
    await delay(200);
  }
  throw new Error('Live Desktop turn timed out');
}
const has = (request, text) => request.messages.some(m => m.role === 'assistant' && m.content === text);
const contains = (request, code) => JSON.stringify(request.messages).includes(code);
function toolResult(sent, name) {
  const i = sent.findIndex(r => r.calls.includes(name));
  assert(i >= 0 && sent[i + 1], `Missing ${name} continuation`);
  const messages = sent[i + 1].messages;
  const call = messages.flatMap(m => m.tool_calls ?? []).findLast(c => c.function.name === name);
  const result = messages.find(m => m.role === 'tool' && m.tool_call_id === call?.id);
  assert(call && result, `Missing ${name} result`);
  return { args: JSON.parse(call.function.arguments), result: JSON.parse(result.content), next: sent[i + 1] };
}

async function fold() {
  await control.tool('pi_project_open', { path: projectPath });
  await invoke('plugin/loadDevConfirm', { path: folder, grantedPermissions: ['agent.extension'] });
  const created = await control.tool('pi_session_create', { title: 'ACP shipment audit', projectPath, mode: 'agent' });
  const sessionId = created.session?.id ?? created.id;
  const code = randomUUID().replaceAll('-', '').slice(0, 16);
  const original = `TraceAlpha shipment audit. All 180 deliveries verified.\n${'Audit entry: package delivered and signed.\n'.repeat(180)}Recovery code: ${code}`;
  const messages = ['ACP shipment audit: provide the completed report.', original, 'Close this audit.', 'Audit closed.'].map((content, i) => ({
    id: randomUUID(), role: i % 2 ? 'assistant' : 'user', content, status: 'complete', createdAt: new Date(Date.now() - 6000 + i).toISOString(),
  }));
  await invoke('session/replaceMessages', { sessionId, messages });
  assert((await control.messages(sessionId)).some(m => m.content === original));
  const { sent, history } = await turn(sessionId,
    'ACP shipment audit: use only ToolSearch and ACP tools. Call acp_status to discover the ref of the completed TraceAlpha report, then call compress for that single ref with a fresh English summary of 80-180 characters. Never repeat the recovery code. For each missing tool call ToolSearch with its exact name as query first. After the fold reply only FOLDED.');
  const status = toolResult(sent, 'acp_status');
  const ref = status.result.candidates.find(c => c.preview.includes('TraceAlpha'))?.ref;
  const compressed = toolResult(sent, 'compress');
  assert(ref && compressed.args.startRef === ref && compressed.args.endRef === ref);
  const { blockId } = compressed.result;
  const folded = `[Folded history ${blockId}]\n${compressed.args.summary}`;
  assert(blockId && has(sent[0], original) && has(compressed.next, folded));
  assert(folded.length < original.length && !contains(compressed.next, code));
  assert(history.some(m => m.content === original) && !sent.at(-1).calls.length);
  writeFileSync(stateFile, JSON.stringify({ sessionId, original, code, folded, blockId }), { mode: 0o600 });
  console.log(`PASS: Desktop folded ${original.length} to ${folded.length} chars; code absent; transcript intact`);
  console.log('SUMMARY 1/1 passed');
}

async function recover() {
  const { sessionId, original, code, folded, blockId } = JSON.parse(readFileSync(stateFile, 'utf8'));
  const { sent, reply, history } = await turn(sessionId,
    'ACP shipment audit: use search_context with query TraceAlpha, then decompress the matching block. For each missing tool call ToolSearch with its exact name as query first. Use no other tools. Read the Recovery code at the end of the original restored report. Reply with just the 16-character code.');
  assert(has(sent[0], folded) && !contains(sent[0], code), 'Fold lost after restart');
  const search = toolResult(sent, 'search_context');
  const restore = toolResult(sent, 'decompress');
  assert(JSON.stringify(search.result).includes(blockId) && restore.args.blockId === blockId && restore.result.restored === blockId);
  assert(has(restore.next, original) && !has(restore.next, folded) && history.some(m => m.content === original));
  assert(sent.slice(0, sent.indexOf(restore.next)).every(r => !contains(r, code)), 'Code leaked before restore');
  assert(reply === code && !sent.at(-1).calls.length, 'Random recovery code did not match');
  console.log('PASS: Electron restart, search, exact restore and model recall of hidden random code');
  console.log('SUMMARY 1/1 passed');
}
try {
  if (process.argv[2] === 'fold') await fold();
  else if (process.argv[2] === 'recover') await recover();
  else throw new Error('Invalid live phase');
} finally {
  page.close();
}
