import { createHash } from 'node:crypto';
import {
  activeBlocks, assignRefs, blockDocs, coveredMessageIds, createCore,
  createInitialState, deactivateBlock, defaultConfig, messageDocs, searchBlocks,
} from 'acp-kernel';

const core = createCore();
const key = 'acp-v1';
function hash(value) {
  const json = JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]]))
    : item);
  return createHash('sha256').update(json).digest('base64url').slice(0, 22);
}
const textOf = msg => typeof msg.content === 'string' ? msg.content
  : msg.content?.filter(part => part.type === 'text').map(part => part.text).join('\n') ?? '';

// Treat the assistant and its complete batch of tool results as one indivisible
// ACP message. Never feed reasoning, image bytes or provider metadata to search.
function units(entries) {
  const out = [];
  for (let i = 0; i < entries.length; i++) {
    const { message } = entries[i];
    if (message?.role !== 'assistant' && message?.role !== 'user') continue;
    const parts = Array.isArray(message.content) ? message.content : [];
    const calls = parts.filter(part => part.type === 'toolCall');
    const batch = entries.slice(i, i + 1 + calls.length);
    const results = batch.slice(1).map(entry => entry.message);
    const pending = new Set(calls.map(call => call.id));
    const complete = pending.size === calls.length && results.every(result =>
      result?.role === 'toolResult' && pending.delete(result.toolCallId)) && !pending.size;
    const text = complete ? [textOf(message), ...results.map(result =>
      `${result.toolName}: ${textOf(result)}`)].join('\n') : '';
    // Timestamps and provider usage can change on reload. Bind durable blocks
    // to Desktop entry IDs and the corresponding request content instead.
    const signature = hash(batch.map(({ message: m }) =>
      [m?.role, m?.content, m?.toolName, m?.toolCallId, m?.isError]));
    out.push({
      id: hash([batch.map(row => row.id), signature]), signature, index: i, length: batch.length,
      role: message.role, contentType: 'text', text,
      foldable: message.role === 'assistant' && complete && !!text.trim() &&
        !results.some(result => result.content.some(part => part.type !== 'text')),
    });
  }
  return out;
}

// Requests can omit pre-checkpoint history or contain additional live messages.
// An ambiguous match is never permission to drop a message.
function uniqueSignatures(rows) {
  const bySignature = new Map();
  for (const row of rows) {
    bySignature.set(row.signature, bySignature.has(row.signature) ? null : row.id);
  }
  return bySignature;
}

function matchRequest(bySignature, messages) {
  const matched = new Map();
  for (const row of units(messages.map(message => ({ message })))) {
    const id = bySignature.get(row.signature);
    if (id) matched.set(id, matched.has(id) ? null : row);
  }
  return matched;
}

async function snapshot(ctx) {
  const rows = units(ctx.sessionManager.getBranch());
  const bySignature = uniqueSignatures(rows);
  const ids = new Set(rows.map(row => row.id));
  const state = createInitialState();
  const saved = await ctx.sessionStorage.get(key);
  if (saved) {
    state.blocks = saved.blocks.filter(block => block.effectiveMessageIds.every(id => ids.has(id)));
    state.nextBlockId = saved.nextBlockId;
    state.nextRunId = saved.nextRunId;
  }
  state.messageRefs = assignRefs(rows, { existing: state.messageRefs, nextIndex: 1 }).map;
  const covered = coveredMessageIds(state);
  const protectedRefs = new Set();
  for (const [i, row] of rows.entries()) {
    if (!row.foldable || !bySignature.get(row.signature) || i >= rows.length - 2 || covered.has(row.id)) {
      protectedRefs.add(state.messageRefs.byRaw[row.id]);
    }
  }
  return { rows, state, protectedRefs, bySignature };
}

const foldedText = block => `[Folded history ${block.blockId}]\n${block.summary}`;

async function save(ctx, state) {
  // Drop optional undefined kernel fields; Desktop accepts only JSON values.
  const json = JSON.stringify({
    blocks: activeBlocks(state), nextBlockId: state.nextBlockId, nextRunId: state.nextRunId,
  });
  if (Buffer.byteLength(json) > 220 * 1024) throw new Error('ACP storage full. Decompress an old block first.');
  await ctx.sessionStorage.set(key, JSON.parse(json));
}

async function transform(messages, ctx) {
  const { bySignature, state } = await snapshot(ctx);
  if (!state.blocks.length) return { messages };
  const matched = matchRequest(bySignature, messages);
  const changes = new Map();
  for (const block of activeBlocks(state)) {
    const group = block.effectiveMessageIds.map(id => matched.get(id));
    if (!group.length || group.some(row => !row?.foldable)) continue;
    for (const row of group) {
      for (let j = 0; j < row.length; j++) changes.set(row.index + j, null);
    }
    // Keep the summary at assistant trust, never elevate it to system or user.
    const first = group[0].index;
    changes.set(first, {
      ...messages[first], stopReason: 'stop',
      content: [{ type: 'text', text: foldedText(block) }],
    });
  }
  return { messages: messages.map((msg, i) => changes.has(i) ? changes.get(i) : msg).filter(Boolean) };
}

function search(query, { rows, state }) {
  const owners = new Map();
  for (const block of activeBlocks(state)) {
    for (const id of block.effectiveMessageIds) owners.set(id, block.blockId);
  }
  const originals = rows.filter(row => owners.has(row.id)).map(row => ({
    ref: state.messageRefs.byRaw[row.id], text: row.text, role: row.role, blockId: owners.get(row.id),
  }));
  return searchBlocks([...blockDocs(state), ...messageDocs(originals)], query, { limit: 5, previewLength: 200 });
}

const STRATEGY_ID = 'billion-context';

export default function activate(pi) {
  if (typeof pi.registerContextStrategy !== 'function' || typeof pi.getContextStrategy !== 'function') return;
  if (pi.registerContextStrategy({ id: STRATEGY_ID, transform }) === false) return;
  // A failed transform retires the strategy for the rest of the runtime and
  // native compaction takes over. Stop advertising folds the host won't apply.
  const inForce = () => pi.getContextStrategy() === STRATEGY_ID;
  pi.on('before_agent_start', event => inForce() ? {
    systemPrompt: `${event.systemPrompt}\nUse acp_status before context fills. Fold only finished work with compress. ` +
      'Preserve decisions, exact identifiers and open tasks. Search folded text with search_context and restore it with decompress.',
  } : undefined);
  function tool(name, description, fields, run) {
    const properties = Object.fromEntries(Object.entries(fields).map(([field, constraints]) =>
      [field, { type: 'string', ...constraints }]));
    pi.registerTool({
      name, label: name, description, executionMode: 'sequential',
      parameters: { type: 'object', properties, required: Object.keys(fields), additionalProperties: false },
      async execute(_id, args, signal, _update, ctx) {
        if (!inForce()) throw new Error('Billion Context no longer manages this session. Native compaction is in charge.');
        const view = await snapshot(ctx);
        signal?.throwIfAborted();
        const data = await run(args, view, ctx);
        return { content: [{ type: 'text', text: JSON.stringify(data) }], details: {} };
      },
    });
  }
  tool('acp_status', 'List older assistant and tool groups, their compression refs and active blocks.', {},
    (_args, { state, rows, protectedRefs }, ctx) => ({
      usage: ctx.getContextUsage(),
      blocks: activeBlocks(state).map(block => block.blockId),
      candidates: rows.filter(row => !protectedRefs.has(state.messageRefs.byRaw[row.id])).slice(0, 80)
        .map(row => ({ ref: state.messageRefs.byRaw[row.id], chars: row.text.length, preview: row.text.slice(0, 80) })),
    }));
  const ref = { pattern: '^m[0-9]{5,}$' };
  tool('compress', 'Fold a range from acp_status (at least 5000 characters total). Supply a 50-20000 character summary.',
    { startRef: ref, endRef: ref, summary: { minLength: 50, maxLength: 20000 } },
    async ({ startRef, endRef, summary }, { state, rows, protectedRefs }, ctx) => {
      const { state: next, result } = core.applyCompression({
        state, messages: rows, ranges: [{ startRef, endRef, summary }], protectedMessageIds: protectedRefs,
        config: defaultConfig(ctx.getContextUsage().contextWindow),
      });
      if (result.errors.length || !result.blocksCreated) throw new Error(result.errors.join('; ') || 'Nothing folded');
      const block = next.blocks.at(-1);
      const effective = new Set(block.effectiveMessageIds);
      const sourceLength = rows.reduce((sum, row) => sum + (effective.has(row.id) ? row.text.length : 0), 0);
      if (foldedText(block).length >= sourceLength) {
        throw new Error('Provide a shorter summary. The fold must shrink the eligible source text including its marker.');
      }
      await save(ctx, next);
      return { blockId: block.blockId, warnings: result.warnings };
    });
  tool('search_context', 'Find a block by words in its summary or original text.',
    { query: { minLength: 1, maxLength: 256 } }, ({ query }, view) => search(query, view));
  tool('decompress', 'Restore the entire block in the next request. Check remaining context space first.',
    { blockId: { pattern: '^b[0-9]+$' } }, async ({ blockId }, { state }, ctx) => {
      if (!core.decompress(blockId, state)?.active) throw new Error('Unknown active block');
      await save(ctx, deactivateBlock(state, [blockId], { deep: true }));
      return { restored: blockId };
    });
}
