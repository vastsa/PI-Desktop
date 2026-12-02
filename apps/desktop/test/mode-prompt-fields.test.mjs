import assert from "node:assert/strict";
import { register } from "node:module";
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

test("edit, add to a specific stage and remove without modifying a second mode or unrelated workflow", () => {
  const draft = openPromptEditor(source);
  const other = openPromptEditor(source.replace('id: first', 'id: second'));
  draft.setText('review', 'Distinct\nmultiline');
  draft.add('audit', 'inspect');
  draft.setText('audit', 'Only after inspection');
  let yaml = parse(draft.source());
  assert.equal(yaml.prompts.review, 'Distinct\nmultiline');
  assert.deepEqual(yaml.stages.work.prompt, ['review']);
  const [original, appended] = yaml.stages.inspect.prompt;
  assert.equal(yaml.prompts[original], 'Old inline text');
  assert.equal(appended, 'audit');
  assert.equal(other.fields().find(({key}) => key === 'review').text, 'Original');
  draft.remove('audit');
  yaml = parse(draft.source());
  assert.equal(yaml.prompts.audit, undefined);
  assert.deepEqual(yaml.stages.inspect.prompt, [original]);
  assert.equal(yaml.stages.inspect.permission, 'inspect');
  assert.match(draft.source(), /# Keep this author note/);
  assert.throws(() => draft.add('review', 'work'));
  assert.throws(() => draft.remove('review'), /at least one/);
  assert.equal(draft.canAdd('UpperCase'), false);
  assert.throws(() => draft.add('__proto__', 'work'));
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
