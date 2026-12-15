// Tests for the offline PI-Desktop UI demo renderer.
// Run: node --test scripts/pi-ui-demo.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  COMPARISON_SIZE,
  ICON_NAMES,
  MAX_INPUT_BYTES,
  OUTPUT_FILE_NAMES,
  SCREENSHOT_SIZE,
  escapeHtml,
  findBrowser,
  generateUiDemo,
  getSchema,
  renderComparisonHtml,
  renderDemoHtml,
  validateScenePair,
} from './pi-ui-demo.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(SCRIPT_DIR, 'pi-ui-demo.mjs');
const WORK_DIR = mkdtempSync(path.join(tmpdir(), 'pi-ui-demo-test-'));
const FIXTURE_PATH = path.join(WORK_DIR, 'fixture.json');
const PNG_SIGNATURE = '89504e470d0a1a0a';

after(() => {
  rmSync(WORK_DIR, { recursive: true, force: true });
});

const clone = (value) => structuredClone(value);

// Representative scene pair covering sidebar, header, every block type (with
// every form field type), composer, and status bar in both before and after.
const FIXTURE = {
  version: 1,
  title: 'Composer slash-command hint panel',
  summary: 'Before: no hint. After: keyboard hint plus trimmed toolbar.',
  beforeLabel: 'Before',
  afterLabel: 'After',
  defaultAppearance: 'light',
  before: {
    sidebar: {
      title: 'pi-desktop',
      subtitle: 'F:/PI-Desktop',
      actionLabel: 'New session',
      footer: '3 sessions · local',
      items: [
        { label: 'Composer slash-command hint panel', meta: 'just now', active: true },
        { label: 'Fix session restore race', meta: '2 h ago', badge: 'PR', tone: 'accent' },
        { label: 'Audio mute indicator', meta: 'yesterday' },
        { label: 'Release checklist', meta: 'Mon', badge: '3', tone: 'warning' },
      ],
    },
    header: {
      title: 'Composer slash-command hint panel',
      subtitle: 'Local session · plan mode',
      tabs: [{ label: 'Chat', active: true }, { label: 'Plan' }, { label: 'Changes' }],
      actions: [
        { label: 'Search', variant: 'ghost', icon: 'search' },
        { label: 'Share', variant: 'secondary', icon: 'download' },
      ],
    },
    blocks: [
      { type: 'heading', text: 'Conversation', level: 2 },
      {
        type: 'message',
        role: 'user',
        text: 'Typing `/` in the composer should show a hint about slash commands.',
        time: '10:42',
      },
      {
        type: 'message',
        role: 'assistant',
        author: 'Assistant',
        text: 'I checked the composer shell. There is no slash hint row yet.\n\nI will add one below the input.',
        time: '10:42',
        status: 'done',
        code: { language: 'ts', content: 'const hint = showSlashHint(value);\n// TODO: render hint row' },
      },
      {
        type: 'toolCall',
        name: 'read_file',
        status: 'success',
        summary: 'Read composer shell to locate the toolbar row.',
        input: [
          { label: 'path', value: 'apps/desktop/src/components/Composer.tsx' },
          { label: 'range', value: '1-240' },
        ],
        output: 'export function Composer() {\n  return <div className="composer" />;\n}',
      },
      {
        type: 'list',
        title: 'Acceptance checklist',
        items: [
          { label: 'Hint appears on `/`', checked: true, badge: 'done', tone: 'success' },
          { label: 'Hint hides on Escape', checked: false },
          {
            label: 'Keyboard hint stays readable',
            description: 'Contrast and truncation checked in both themes',
            checked: false,
            badge: 'todo',
          },
        ],
      },
    ],
    composer: { placeholder: 'Message PI-Desktop…', model: 'deepseek-flash', sendLabel: 'Send' },
    statusBar: {
      items: [
        { label: 'Ready' },
        { label: 'main', tone: 'accent' },
        { label: '2 warnings', tone: 'warning' },
      ],
    },
  },
  after: {
    sidebar: {
      title: 'pi-desktop',
      subtitle: 'F:/PI-Desktop',
      actionLabel: 'New session',
      footer: '3 sessions · local',
      items: [
        { label: 'Composer slash-command hint panel', meta: 'just now', active: true },
        { label: 'Fix session restore race', meta: '2 h ago', badge: 'PR', tone: 'accent' },
        { label: 'Audio mute indicator', meta: 'yesterday' },
        { label: 'Release checklist', meta: 'Mon', badge: '3', tone: 'warning' },
      ],
    },
    header: {
      title: 'Composer slash-command hint panel',
      subtitle: 'Local session · plan mode',
      tabs: [{ label: 'Chat', active: true }, { label: 'Plan' }, { label: 'Changes' }],
      actions: [
        { label: 'Search', variant: 'ghost', icon: 'search' },
        { label: 'Share', variant: 'secondary', icon: 'download' },
      ],
    },
    blocks: [
      { type: 'heading', text: 'Conversation', level: 2 },
      {
        type: 'message',
        role: 'user',
        text: 'Typing `/` in the composer should show a hint about slash commands.',
        time: '10:42',
      },
      {
        type: 'message',
        role: 'assistant',
        author: 'Assistant',
        text: 'Added a hint row below the composer input. It appears while the draft starts with `/` and hides on Escape.',
        time: '10:43',
        status: 'done',
        code: { language: 'ts', content: "const hint = value.startsWith('/') ? 'Enter to run · Esc to dismiss' : null;" },
      },
      {
        type: 'toolCall',
        name: 'apply_patch',
        status: 'success',
        summary: 'Patched composer with a slash hint row.',
        input: [
          { label: 'path', value: 'apps/desktop/src/components/Composer.tsx' },
          { label: 'files', value: '1 changed' },
        ],
        output: 'Updated src/components/Composer.tsx (+18 -2)',
      },
      {
        type: 'card',
        title: 'Verification',
        tone: 'success',
        body: 'Typecheck and composer tests passed.',
        items: [
          { label: 'typecheck', value: 'passed', tone: 'success' },
          { label: 'tests', value: '14 passed', tone: 'success' },
        ],
        actions: [
          { label: 'View diff', variant: 'secondary', icon: 'terminal' },
          { label: 'Open file', variant: 'primary', icon: 'file' },
        ],
      },
      {
        type: 'form',
        title: 'Composer preferences',
        description: 'Mock controls showing the new hint settings.',
        fields: [
          { type: 'text', label: 'Hint text', value: 'Enter to run · Esc to dismiss' },
          { type: 'select', label: 'Trigger', value: 'Slash only', options: ['Slash only', 'Slash and @', 'Always'] },
          { type: 'toggle', label: 'Show keyboard hint', value: true, hint: 'Display the hint row under the draft' },
          { type: 'slider', label: 'Hint delay', value: 60, min: 0, max: 100, step: 10, unit: ' ms' },
          { type: 'textarea', label: 'Custom note', value: '', placeholder: 'Optional note appended to the hint', rows: 2 },
        ],
        actions: [
          { label: 'Reset', variant: 'ghost' },
          { label: 'Save', variant: 'primary', icon: 'check' },
        ],
      },
    ],
    composer: {
      placeholder: 'Message PI-Desktop…',
      value: '/composer-hint',
      model: 'deepseek-flash',
      hint: 'Enter to run · Esc to dismiss',
      sendLabel: 'Send',
      attachments: [
        { name: 'Composer.tsx', kind: 'file' },
        { name: 'hint-panel.png', kind: 'image' },
        { name: 'composer.diff', kind: 'diff' },
      ],
    },
    statusBar: {
      items: [
        { label: 'Ready', tone: 'success' },
        { label: 'main', tone: 'accent' },
        { label: '1 suggestion', tone: 'accent' },
      ],
    },
  },
};

function minimalPair() {
  return {
    version: 1,
    title: 'Minimal pair',
    before: { blocks: [{ type: 'heading', text: 'Before state' }] },
    after: { blocks: [{ type: 'heading', text: 'After state' }] },
  };
}

function runScript(args, options = {}) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
    ...options,
  });
}

function writeJson(name, value) {
  const filePath = path.join(WORK_DIR, name);
  writeFileSync(filePath, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
  return filePath;
}

function walkSchema(node, visit, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach((item) => walkSchema(item, visit, seen));
    else if (value && typeof value === 'object') walkSchema(value, visit, seen);
  }
}

test('schema is strict, bounded, self-contained, and generation-independent', () => {
  const schema = getSchema();
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.ok(Array.isArray(schema.required));
  for (const key of ['version', 'title', 'before', 'after']) {
    assert.ok(schema.required.includes(key), `missing required ${key}`);
    assert.ok(Object.hasOwn(schema.properties, key), `missing property ${key}`);
  }
  assert.equal(schema.properties.version.const, 1);

  const refs = [];
  const forbiddenKeys = new Set(['provider', 'temperature', 'top_p', 'max_tokens', 'prompt', 'systemPrompt', 'reasoning', 'seed']);
  let objectNodes = 0;
  walkSchema(schema, (node) => {
    if (typeof node.$ref === 'string') refs.push(node.$ref);
    const isSchemaNode = Boolean(node.properties) || typeof node.type === 'string' || node.oneOf || node.enum || Object.hasOwn(node, 'const');
    if (!isSchemaNode) return;
    if (node.type === 'object' && node.properties) {
      objectNodes += 1;
      assert.equal(node.additionalProperties, false, `object schema must reject unknown properties: ${Object.keys(node.properties).join(',')}`);
      for (const key of Object.keys(node.properties)) {
        assert.ok(!forbiddenKeys.has(key), `generation-specific key ${key} leaked into schema`);
      }
    }
  });
  assert.ok(objectNodes >= 20, `expected many strict object schemas, saw ${objectNodes}`);
  assert.ok(refs.length > 0);
  for (const ref of refs) {
    assert.ok(ref.startsWith('#/$defs/'), `non-local schema ref: ${ref}`);
    const defName = ref.slice('#/$defs/'.length);
    assert.ok(Object.hasOwn(schema.$defs, defName), `unknown schema ref target: ${ref}`);
  }
  assert.equal(schema.$defs.icon.enum.every((name) => ICON_NAMES.includes(name)), true);
  assert.ok(schema.$defs.scene.properties.blocks.maxItems === 16);
  assert.equal(schema.$defs.block.oneOf.length, 6);
  assert.equal(schema.$defs.field.oneOf.length, 5);
  // No model-specific generation metadata anywhere in the schema.
  const serialized = JSON.stringify(schema);
  assert.ok(!/"(provider|temperature|top_p|max_tokens|seed)"/.test(serialized));
});

test('accepts the representative fixture and minimal pair', () => {
  assert.deepEqual(validateScenePair(FIXTURE), []);
  assert.deepEqual(validateScenePair(minimalPair()), []);
});

test('rejects unknown or non-declarative properties such as html, css, url, and script', () => {
  const pair = clone(FIXTURE);
  pair.before.html = '<script>alert(1)</script>';
  pair.before.css = 'body{display:none}';
  pair.after.blocks[0].url = 'https://example.com';
  pair.after.blocks[0].script = 'alert(1)';
  const errors = validateScenePair(pair);
  assert.ok(errors.some((e) => e.includes('.before.html: is not an allowed property')), errors.join('\n'));
  assert.ok(errors.some((e) => e.includes('.before.css: is not an allowed property')), errors.join('\n'));
  assert.ok(errors.some((e) => e.includes('.after.blocks[0].url: is not an allowed property')), errors.join('\n'));
  assert.ok(errors.some((e) => e.includes('.after.blocks[0].script: is not an allowed property')), errors.join('\n'));
});

test('rejects out-of-bound counts, lengths, and numeric ranges', () => {
  const tooManyBlocks = clone(minimalPair());
  tooManyBlocks.before.blocks = Array.from({ length: 17 }, (_, i) => ({ type: 'heading', text: `Section ${i}` }));
  assert.ok(
    validateScenePair(tooManyBlocks).some((e) => e.includes('.before.blocks: array length 17 exceeds maxItems 16')),
  );

  const longTitle = clone(minimalPair());
  longTitle.title = 'x'.repeat(121);
  assert.ok(validateScenePair(longTitle).some((e) => e.includes('exceeds maxLength 120')));

  const longText = clone(minimalPair());
  longText.after.blocks = [{ type: 'message', role: 'assistant', text: 'y'.repeat(1201) }];
  assert.ok(validateScenePair(longText).some((e) => e.includes('.after.blocks[0].text: length 1201 exceeds maxLength 1200')));

  const manySidebar = clone(minimalPair());
  manySidebar.before.sidebar = {
    title: 'Sessions',
    items: Array.from({ length: 11 }, (_, i) => ({ label: `Session ${i}` })),
  };
  assert.ok(validateScenePair(manySidebar).some((e) => e.includes('array length 11 exceeds maxItems 10')));

  const badSlider = clone(minimalPair());
  badSlider.after.blocks = [
    { type: 'form', fields: [{ type: 'slider', label: 'Delay', value: 500, min: -1, max: 100 }] },
  ];
  const sliderErrors = validateScenePair(badSlider);
  assert.ok(sliderErrors.some((e) => e.includes('fields[0].value: 500 exceeds maximum 100')), sliderErrors.join('\n'));
  assert.ok(sliderErrors.some((e) => e.includes('fields[0].min: -1 is below minimum 0')), sliderErrors.join('\n'));

  const badVersion = clone(minimalPair());
  badVersion.version = 2;
  assert.ok(validateScenePair(badVersion).some((e) => e.includes('must equal 1')));

  assert.throws(() => renderDemoHtml(tooManyBlocks), /Invalid UI demo input/);
});

test('rejects non-declarative block and field discriminators', () => {
  const pair = clone(minimalPair());
  pair.before.blocks.push({ type: 'html', text: '<b>x</b>' });
  pair.after.blocks.push({ type: 'form', fields: [{ type: 'password', label: 'Secret' }] });
  const errors = validateScenePair(pair);
  assert.ok(
    errors.some((e) => e.includes('.before.blocks[1].type: expected one of "heading", "message", "toolCall", "card", "list", "form"; received "html"')),
    errors.join('\n'),
  );
  assert.ok(
    errors.some((e) => e.includes('.after.blocks[1].fields[0].type: expected one of "text", "textarea", "select", "toggle", "slider"; received "password"')),
    errors.join('\n'),
  );
});

test('escapes every model string in generated HTML', () => {
  const pair = minimalPair();
  pair.title = '<script>alert("title")</script>';
  pair.summary = '</span><script>alert("summary")</script>';
  pair.beforeLabel = '"><img src=x onerror=alert(1)>';
  pair.afterLabel = "After ' quoted";
  const blocks = [
    { type: 'message', role: 'assistant', text: '<b>bold</b> & </script><script>alert("msg")</script>' },
    {
      type: 'message',
      role: 'user',
      text: 'raw',
      code: { language: 'html', content: '</code></pre><script>alert("code")</script>' },
    },
    {
      type: 'card',
      title: '"><svg onload=alert(1)>',
      body: 'a & b "quoted"',
      actions: [{ label: '<i>x</i>' }],
    },
    {
      type: 'form',
      fields: [
        {
          type: 'text',
          label: 'x',
          value: '"><script>alert("value")</script>',
          placeholder: '" autofocus onfocus="alert(1)',
        },
        { type: 'textarea', label: 'note', value: '</textarea><script>alert("ta")</script>' },
      ],
    },
  ];
  pair.before.blocks = blocks;
  pair.after.blocks = structuredClone(blocks);

  const html = renderDemoHtml(pair);
  assert.equal((html.match(/<script/gi) ?? []).length, 1, 'only the static renderer script may exist');
  assert.equal((html.match(/<\/script>/gi) ?? []).length, 1);
  for (const raw of ['<img src=x', '<svg onload', '<b>bold</b>', '<i>x</i>', '<script>alert("title")', 'onfocus="alert(1)"']) {
    assert.ok(!html.includes(raw), `raw markup leaked: ${raw}`);
  }
  assert.ok(html.includes('&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&lt;/textarea&gt;&lt;script&gt;alert(&quot;ta&quot;)&lt;/script&gt;'));
  assert.equal(escapeHtml("<a href=\"x\">&'"), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
});

test('generated demo references no external or active resources', () => {
  const html = renderDemoHtml(FIXTURE);
  assert.ok(!/https?:\/\//i.test(html), 'no http(s) URLs');
  assert.ok(!html.includes('<link'));
  assert.ok(!html.includes('@import'));
  assert.ok(!/url\(/i.test(html), 'no CSS url() references');
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('<iframe'));
  assert.ok(!/<object|<embed/i.test(html));
  assert.ok(!/\bsrc\s*=/i.test(html), 'no src attributes');
  assert.ok(!/\baction\s*=/i.test(html), 'no form action attributes');
  assert.ok(!/<\/?form[\s>]/i.test(html), 'no form submission element');
  assert.ok(!html.includes('javascript:'));
  assert.ok(html.includes("default-src 'none'"), 'CSP blocks external loads');
  assert.ok(html.includes('script-src \'unsafe-inline\''));
  assert.ok(!/\bon[a-z]+\s*=\s*["']/i.test(html), 'no inline event handler attributes');
});

test('demo is clearly labelled as a generated preview with before/after and light/dark controls', () => {
  const html = renderDemoHtml(FIXTURE);
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.includes('<html lang="en" data-theme="light">'));
  assert.ok(html.includes('Generated UI demo rendered from a declarative scene — not a screenshot of running production code.'));
  assert.ok(html.includes('Generated demo — not a screenshot of running production code'));
  assert.ok(html.includes('Generated demo</span>'), 'window title bar carries a generated-demo label');
  for (const marker of [
    'data-scene-btn="before"',
    'data-scene-btn="after"',
    'data-view-btn="split"',
    'data-theme-btn="light"',
    'data-theme-btn="dark"',
    'data-pane="before"',
    'data-pane="after"',
    'data-strip-chip="before"',
    'data-strip-chip="after"',
    'data-view="single"',
    'data-scene="before"',
    'aria-pressed="true"',
  ]) {
    assert.ok(html.includes(marker), `missing interactive marker ${marker}`);
  }
  assert.ok(html.includes('PI-Desktop UI Demo · generated preview'));

  const dark = clone(FIXTURE);
  dark.defaultAppearance = 'dark';
  assert.ok(renderDemoHtml(dark).includes('<html lang="en" data-theme="dark">'));

  const labelled = clone(FIXTURE);
  labelled.beforeLabel = 'Current UI';
  labelled.afterLabel = 'Proposed UI';
  const labelledHtml = renderDemoHtml(labelled);
  assert.ok(labelledHtml.includes('data-scene-btn="before" aria-pressed="true">Current UI</button>'));
  assert.ok(labelledHtml.includes('data-scene-btn="after" aria-pressed="false">Proposed UI</button>'));
  assert.ok(labelledHtml.includes('data-strip-chip="before">Current UI</span>'));
});

test('renders realistic UI controls and every declarative block component', () => {
  const html = renderDemoHtml(FIXTURE);
  for (const marker of [
    '<details class="tool-card" open>',
    '<input type="text" class="input"',
    '<select class="input">',
    '<input type="checkbox" class="switch" checked>',
    '<input type="range" class="slider" min="0" max="100" step="10" value="60">',
    '<textarea class="input" rows="2"',
    '<textarea class="composer-input" rows="2" aria-label="Message input"',
    '<button type="button" class="btn btn-primary send-btn">',
    'class="msg msg-user"',
    'class="msg msg-assistant"',
    'class="card tone-success"',
    'class="list-card"',
    'class="form-card"',
    'class="statusbar"',
    'class="sidebar"',
    'class="checkbox checked"',
    'class="block-heading is-small"',
    'class="composer-attach"',
    'class="pill tone-accent"',
  ]) {
    assert.ok(html.includes(marker), `missing rendered control/component: ${marker}`);
  }

  const disabled = clone(FIXTURE);
  disabled.before.composer.disabled = true;
  disabled.before.header.actions[0].disabled = true;
  const disabledHtml = renderDemoHtml(disabled);
  assert.ok(disabledHtml.includes('class="btn btn-ghost" disabled>'));
  assert.ok(disabledHtml.includes('class="composer is-disabled"'));
  assert.ok(disabledHtml.includes('aria-label="Message input" placeholder="Message PI-Desktop…" disabled>'));

  const minimalHtml = renderDemoHtml(minimalPair());
  assert.ok(minimalHtml.includes('Before state'));
  assert.ok(!minimalHtml.includes('class="sidebar"'));
  assert.ok(!minimalHtml.includes('class="composer-wrap"'));
});

test('rendering is deterministic and bounded', () => {
  const first = renderDemoHtml(FIXTURE);
  const second = renderDemoHtml(FIXTURE);
  assert.equal(first, second);
  assert.ok(Buffer.byteLength(first, 'utf8') < 200 * 1024);
  const result = generateUiDemo(FIXTURE, path.join(WORK_DIR, 'api-html-only'), { htmlOnly: true });
  assert.equal(result.htmlPath, path.join(WORK_DIR, 'api-html-only', OUTPUT_FILE_NAMES.html));
  assert.equal(result.beforePngPath, null);
  assert.equal(result.afterPngPath, null);
  assert.equal(result.comparisonPngPath, null);
  assert.equal(readFileSync(result.htmlPath, 'utf8'), first);
});

test('comparison page embeds only validated base64 PNG data and escapes labels', () => {
  const beforeBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
  const afterBase64 = Buffer.from('after-image').toString('base64');
  const pair = clone(FIXTURE);
  pair.beforeLabel = 'A <b>';
  pair.afterLabel = 'B "q"';
  const html = renderComparisonHtml(pair, beforeBase64, afterBase64);
  assert.ok(html.includes(`src="data:image/png;base64,${beforeBase64}"`));
  assert.ok(html.includes(`src="data:image/png;base64,${afterBase64}"`));
  assert.ok(!/https?:\/\//i.test(html));
  assert.ok(html.includes('not screenshots of running production code'));
  assert.ok(html.includes('A &lt;b&gt;'));
  assert.ok(html.includes('B &quot;q&quot;'));
  assert.ok(!html.includes('<b>'));
  assert.throws(() => renderComparisonHtml(pair, 'bad"base64', afterBase64), /base64/);
  const dark = clone(pair);
  dark.defaultAppearance = 'dark';
  assert.ok(renderComparisonHtml(dark, beforeBase64, afterBase64).includes('#ededed'));
});

test('CLI html-only mode creates nested output directories and writes only demo.html', () => {
  writeFileSync(FIXTURE_PATH, JSON.stringify(FIXTURE, null, 2), 'utf8');
  const outDir = path.join(WORK_DIR, 'cli-html', 'nested', 'out');
  const result = runScript([FIXTURE_PATH, outDir, '--html-only']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Screenshots skipped \(--html-only\)/);
  assert.deepEqual(readdirSync(outDir).sort(), [OUTPUT_FILE_NAMES.html]);
  assert.equal(readFileSync(path.join(outDir, 'demo.html'), 'utf8'), renderDemoHtml(FIXTURE));
});

test('CLI rejects invalid input, forbidden properties, oversized files, and bad usage', () => {
  const outDir = path.join(WORK_DIR, 'invalid-out');
  const badJson = writeJson('bad.json', '{ not json');
  const badJsonResult = runScript([badJson, outDir, '--html-only']);
  assert.equal(badJsonResult.status, 1);
  assert.match(badJsonResult.stderr, /not valid JSON/);
  assert.equal(existsSync(outDir), false);

  const hostile = clone(FIXTURE);
  hostile.before.html = '<script>alert(1)</script>';
  const hostilePath = writeJson('hostile.json', hostile);
  const hostileResult = runScript([hostilePath, outDir, '--html-only']);
  assert.equal(hostileResult.status, 1);
  assert.match(hostileResult.stderr, /not an allowed property/);
  assert.equal(existsSync(outDir), false);

  const oversized = writeJson('oversized.json', ' '.repeat(MAX_INPUT_BYTES + 1));
  const oversizedResult = runScript([oversized, outDir, '--html-only']);
  assert.equal(oversizedResult.status, 1);
  assert.match(oversizedResult.stderr, new RegExp(`above the ${MAX_INPUT_BYTES} byte limit`));
  assert.equal(existsSync(outDir), false);

  const missingArgs = runScript([FIXTURE_PATH]);
  assert.equal(missingArgs.status, 1);
  assert.match(missingArgs.stderr, /Expected <input\.json> <output-directory>/);

  const unknownFlag = runScript([FIXTURE_PATH, outDir, '--nope']);
  assert.equal(unknownFlag.status, 1);
  assert.match(unknownFlag.stderr, /unknown option: --nope/);

  const help = runScript(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node scripts\/pi-ui-demo\.mjs/);
});

test('CLI renders before/after screenshots with a headless browser', { timeout: 240000 }, (t) => {
  const browser = findBrowser();
  if (!browser) {
    t.skip('no Chrome, Chromium, or Edge executable found on this machine');
    return;
  }
  writeFileSync(FIXTURE_PATH, JSON.stringify(FIXTURE, null, 2), 'utf8');
  const outDir = path.join(WORK_DIR, 'cli-shots', 'nested');
  const result = runScript([FIXTURE_PATH, outDir, '--browser', browser]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(outDir).sort(), ['after.png', 'before.png', 'comparison.png', 'demo.html']);
  assert.match(result.stdout, /Wrote .*comparison\.png/);

  const before = readFileSync(path.join(outDir, 'before.png'));
  const after = readFileSync(path.join(outDir, 'after.png'));
  const comparison = readFileSync(path.join(outDir, 'comparison.png'));
  for (const [name, buffer] of [['before.png', before], ['after.png', after]]) {
    assert.equal(buffer.subarray(0, 8).toString('hex'), PNG_SIGNATURE, `${name} is a PNG`);
    assert.equal(buffer.readUInt32BE(16), SCREENSHOT_SIZE.width, `${name} width`);
    assert.equal(buffer.readUInt32BE(20), SCREENSHOT_SIZE.height, `${name} height`);
    assert.ok(buffer.length > 10_000, `${name} has rendered content`);
  }
  assert.equal(comparison.subarray(0, 8).toString('hex'), PNG_SIGNATURE);
  assert.equal(comparison.readUInt32BE(16), COMPARISON_SIZE.width);
  assert.equal(comparison.readUInt32BE(20), COMPARISON_SIZE.height);
  assert.ok(!before.equals(after), 'before and after captures should differ');
});
