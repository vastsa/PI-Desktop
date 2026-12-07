import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { openPromptEditor } = await import("../src/features/modes/mode-prompt-editor.ts");

const source = `version: 1
id: first
# Keep this author note
prompts: { review: Original }
stages:
  work: { permission: work, prompt: [review] }
  inspect: { permission: inspect, prompt: Old inline text }
`;

test("adding a mode-level declaration does not rewrite any stage or affect another mode", () => {
  const draft = openPromptEditor(source);
  const other = openPromptEditor(source.replace('id: first', 'id: second'));
  const workflow = source.slice(source.indexOf('stages:'));
  draft.setText('review', 'Distinct\nmultiline');
  draft.add('audit');
  assert.equal(parse(draft.source()).prompts.audit, '');
  draft.setText('audit', 'Keep for later');
  let yaml = parse(draft.source());
  assert.equal(yaml.prompts.review, 'Distinct\nmultiline');
  assert.equal(yaml.prompts.audit, 'Keep for later');
  assert.ok(draft.source().endsWith(workflow));
  assert.equal(other.fields().find(({key}) => key === 'review').text, 'Original');
  assert.equal(other.fields().some(({key}) => key === 'audit'), false);
  draft.remove('audit');
  yaml = parse(draft.source());
  assert.equal(yaml.prompts.audit, undefined);
  assert.ok(draft.source().endsWith(workflow));
  assert.match(draft.source(), /# Keep this author note/);
  assert.throws(() => draft.add('review'));
  assert.throws(() => draft.remove('review'), /at least one/);
  assert.equal(draft.canAdd('UpperCase'), false);
  assert.throws(() => draft.add('__proto__'));
});

test("a malformed stage stays in the YAML editor instead of offering a broken Add button", () => {
  assert.throws(() => openPromptEditor("version: 1\nstages: { work: { permission: work } }\n"), /stage prompt/);
});

test("typed prompt and guidance keys appear once and persist only when edited", () => {
  const yaml = [
    'version: 1',
    'id: first',
    '# Keep odd spacing and author comments exactly',
    'stages:',
    '  work: {permission: work, prompt: [review, audit], guidance: [budgetInPrompt, note, audit]}',
    '  inspect: { permission: inspect, prompt: [review, true, constructor] }',
    '',
  ].join('\r\n');
  const editor = openPromptEditor(yaml);
  assert.deepEqual(editor.fields(), [
    { key: 'review', text: '' }, { key: 'audit', text: '' }, { key: 'note', text: '' },
  ]);
  assert.equal(editor.source(), yaml);
  editor.setText('note', 'First line\n\n  Indented line\n');
  const updated = editor.source();
  assert.ok(updated.startsWith(yaml + 'prompts:\r\n'));
  assert.deepEqual(parse(updated).prompts, { note: 'First line\n\n  Indented line\n' });
  assert.deepEqual(openPromptEditor(updated).fields(), [
    { key: 'note', text: 'First line\n\n  Indented line\n' },
    { key: 'review', text: '' }, { key: 'audit', text: '' },
  ]);
});

test("editing named text leaves workflow bytes and builtin guidance intact", () => {
  const workflow = 'version: 1\nid: goal\nstages:\n  work: {permission: work, prompt: [review], guidance: [budgetInPrompt]} # author note\n';
  const draft = openPromptEditor(workflow + 'prompts: {review: Original}\n');
  assert.deepEqual(draft.fields(), [{ key: 'review', text: 'Original' }]);
  draft.setText('review', 'Revised');
  assert.ok(draft.source().startsWith(workflow));
  assert.deepEqual(parse(draft.source()).stages.work.guidance, ['budgetInPrompt']);
  assert.deepEqual(parse(draft.source()).prompts, { review: 'Revised' });
});

test("removing a field removes its guidance references but not builtin guidance", () => {
  const draft = openPromptEditor(source.replace('prompt: [review]', 'prompt: [review, audit], guidance: [budgetInPrompt, audit]'));
  draft.setText('audit', 'Verify results');
  draft.remove('audit');
  const yaml = parse(draft.source());
  assert.deepEqual(yaml.stages.work.prompt, ['review']);
  assert.deepEqual(yaml.stages.work.guidance, ['budgetInPrompt']);
});

test("editing a long inline prompt keeps the next YAML field and the author's comment", () => {
  const workflow = 'version: 1\nstages:\n  work:\n    prompt: Inline text # keep comment\n    permission: work\n';
  const editor = openPromptEditor(workflow);
  const text = 'Long note '.repeat(35) + '\nNext line';
  editor.setInline('work', text);
  assert.equal(parse(editor.source()).stages.work.prompt, text);
  assert.ok(editor.source().endsWith(' # keep comment\n    permission: work\n'));
});

test("typing a trailing prompts header allows filling a referenced field", () => {
  const yaml = 'version: 1\r\nstages: {work: {permission: work, prompt: [goal-1]}}\r\nprompts: # local texts';
  const draft = openPromptEditor(yaml);
  assert.deepEqual(draft.fields(), [{ key: 'goal-1', text: '' }]);
  assert.equal(draft.source(), yaml);
  draft.setText('goal-1', 'Line one\nLine two');
  assert.ok(draft.source().startsWith(yaml + '\r\n'));
  assert.deepEqual(parse(draft.source()).prompts, { 'goal-1': 'Line one\nLine two' });
});

test("conditional guidance discovers prompt values, edits once, and removes every matching binding", () => {
  const yaml = 'version: 1\nstages:\n  work:\n    prompt: [main]\n    guidance:\n      firstTurn: goal-start\n      hasHistory: goal-review\n      lastTurn: goal-review\n  check: {prompt: [main], guidance: {lastTurn: goal-review}}\n';
  const editor = openPromptEditor(yaml);
  assert.deepEqual(editor.fields().map(({ key }) => key), ['main', 'goal-start', 'goal-review']);
  assert.equal(editor.source(), yaml);
  assert.equal(editor.canAdd('goal-review'), false);
  editor.setText('goal-review', 'Check the handoff.\nReport evidence.');
  assert.ok(editor.source().startsWith(yaml));
  assert.deepEqual(parse(editor.source()).prompts, { 'goal-review': 'Check the handoff.\nReport evidence.' });
  editor.remove('goal-review');
  const revised = parse(editor.source());
  assert.deepEqual(revised.stages.work.guidance, { firstTurn: 'goal-start' });
  assert.deepEqual(revised.stages.check.guidance, {});
  assert.deepEqual(revised.prompts, {});
  assert.deepEqual(openPromptEditor(editor.source()).fields().map(({ key }) => key), ['main', 'goal-start']);
});

const namedDraft = (key) => [
  'version: 1', 'id: first', 'description: 审核',
  'prompts:', '    备用: |- # spare text', '      未使用', '      第二行',
  `    '${key}': 执行审核 # keep this`, '    local_v2: Other.',
  'stages:', '  work:', `    prompt: [  local_v2, "${key}" ]`,
  `    guidance: [${key}, review, {when: lastTurn, text: 审核}]`,
  '  check:', '    prompt: 审核 # inline, not a reference', '    guidance:',
  `      firstTurn: '${key}' # keep binding`, `      hasHistory: ${key}`, '      lastTurn: 未填', '',
].join('\r\n');

test("lists every declaration before inferred fields and follows raw YAML name/text edits", () => {
  const yaml = namedDraft('审核').replace('备用:', '备份X:').replace('未使用', '已修改');
  const editor = openPromptEditor(yaml);
  assert.deepEqual(editor.fields(), [
    { key: '备份X', text: '已修改\n第二行' }, { key: '审核', text: '执行审核' },
    { key: 'local_v2', text: 'Other.' }, { key: '未填', text: '' },
  ]);
  assert.equal(editor.source(), yaml);
});

test("rename changes only name tokens, keeps declaration order, and composes with text edits", () => {
  const editor = openPromptEditor(namedDraft('审核'));
  assert.equal(editor.canRename('审核', '复核_v2'), true);
  editor.rename('审核', '复核_v2');
  assert.equal(editor.source(), namedDraft('复核_v2'));
  assert.deepEqual(editor.fields().map(({ key }) => key), ['备用', '复核_v2', 'local_v2', '未填']);
  editor.setText('复核_v2', 'Before saving\n再检查');
  editor.rename('备用', '神'); // Unreferenced, block scalar text must stay intact.
  editor.rename('local_v2', '神');
  const saved = editor.source();
  assert.ok(saved.includes('    神: |- # spare text\r\n      未使用\r\n      第二行\r\n'));
  assert.ok(saved.includes('prompt: [  神, "复核_v2" ]'));
  assert.deepEqual(openPromptEditor(saved).fields(), editor.fields());
  assert.equal(parse(saved).prompts['复核_v2'], 'Before saving\n再检查');
});

test("rename rejects local collisions and cannot turn local guidance into a registered action", () => {
  const yaml = namedDraft('审核');
  const editor = openPromptEditor(yaml);
  for (const name of ['审核', '备用', '未填', '', ' space', '命令/检查', '__proto__', 'constructor', 'prototype',
    'review', 'budgetInPrompt', '未'.repeat(65)]) {
    assert.equal(editor.canRename('审核', name), false, name);
    assert.throws(() => editor.rename('审核', name));
  }
  assert.equal(editor.canRename('不存在', '新名'), false);
  assert.equal(editor.source(), yaml);
  editor.rename('local_v2', 'review'); // Used only as a stage prompt, no guidance capture.
  editor.rename('review', '检查');
  assert.deepEqual(parse(editor.source()).stages.work.guidance, ['审核', 'review', { when: 'lastTurn', text: '审核' }]);
});

test("can add, rename and fill missing Chinese fields without coalescing names or exceeding limits", () => {
  const editor = openPromptEditor(namedDraft('审核'));
  editor.rename('未填', '未完成'); // A reference without text is still only a reference.
  assert.equal(Object.hasOwn(parse(editor.source()).prompts, '未完成'), false);
  editor.setText('未完成', 'Later.');
  editor.add('说明2');
  editor.rename('说明2', 'true'); // A valid name that must remain a YAML string.
  editor.setText('true', 'Additional text');
  assert.deepEqual(openPromptEditor(editor.source()).fields(), editor.fields());
  const parsed = parse(editor.source());
  assert.deepEqual(parsed.stages.work.prompt, ['local_v2', '审核']);
  assert.equal(parsed.prompts.true, 'Additional text');
  const full = openPromptEditor(`version: 1\nstages: {w: {prompt: [占位]}}\nprompts: {${Array.from({ length: 32 }, (_, i) => `名${i}: text`).join(', ')}}`);
  assert.equal(full.canAdd('另一个'), false);
  assert.equal(full.canRename('名0', '𠀀'.repeat(64)), true);
  full.setText('占位', 'Not enough room');
  assert.equal(Object.keys(parse(full.source()).prompts).length, 32);
});

test("filling a renamed reference in a flow-root draft leaves the workflow bytes alone", () => {
  const workflow = "version: 1, stages: { work: { prompt: [ '原名' ], permission: work } }";
  const editor = openPromptEditor(`{ ${workflow} } # tail\r\n`);
  editor.rename('原名', '新名');
  editor.setText('新名', 'Content.');
  const saved = editor.source();
  assert.ok(saved.includes(workflow.replace('原名', '新名')));
  assert.ok(saved.endsWith(' # tail\r\n'));
  assert.deepEqual(parse(saved).prompts, { 新名: 'Content.' });
});

test("malformed or duplicate declarations are left for the YAML editor", () => {
  for (const table of ['{旧名: A, 旧名: B}', '{旧名: [not, text]}', "{true: A, 'true': B}", '{旧名:',
    "{'': A}", '{__proto__: A}', '{constructor: A}']) {
    assert.throws(() => openPromptEditor(`version: 1\nstages: {w: {prompt: test}}\nprompts: ${table}`).fields());
  }
});

test("custom bundles retain local names without storing them in the snapshot", async () => {
  const { createModeCatalogService } = await import('../electron/main/runtime/mode-catalog.ts');
  const dir = await mkdtemp(join(tmpdir(), 'mode-local-names-'));
  try {
    const open = () => createModeCatalogService({ dir, composedBuiltins: true });
    const goal = await open().readBundle('goal');
    const source = goal.source.replaceAll('goal-1', '执行_v2').replaceAll('goal-start', '开场') + '  未选: 留存\n';
    const custom = '# original formatting\r\n' + source.replace(/^id: .*$/m, 'id: custom-goal').replaceAll('\n', '\r\n');
    await open().writeBundle('custom-goal', { ...goal, source: custom });
    const reopened = await open().readBundle('custom-goal');
    assert.equal(reopened.source, custom);
    const parsed = parse(custom);
    assert.deepEqual(parsed.stages.work.prompt, ['执行_v2']);
    assert.equal(parsed.stages.work.guidance.firstTurn, '开场');
    const definition = await open().definition('custom-goal');
    assert.equal(definition.stages[0].prompt, parsed.prompts['执行_v2']);
    assert.deepEqual(definition.stages[0].composition.guidance[0], { when: 'firstTurn', text: parsed.prompts['开场'] });
    assert.equal(Object.hasOwn(definition, 'prompts'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
