#!/usr/bin/env node
// Offline UI demo evidence renderer for PI-Desktop review.
//
// CLI contract:
//   node scripts/pi-ui-demo.mjs <input.json> <output-directory>
// Writes demo.html, before.png, after.png, and optionally comparison.png into
// <output-directory> (created as needed).
//
// The input is a bounded, declarative scene pair validated against
// scripts/pi-ui-demo/schema.json. Model-provided strings are only ever
// HTML-escaped text in fixed renderer components: no model HTML, CSS,
// scripts, URLs, or external resources are accepted or resolved. Screenshots
// are rendered by a local headless Chrome/Chromium/Edge from the offline
// demo.html; no network access is required or used.

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESOURCE_DIR = path.join(SCRIPT_DIR, 'pi-ui-demo');
const SCHEMA_PATH = path.join(RESOURCE_DIR, 'schema.json');
const TEMPLATE_PATH = path.join(RESOURCE_DIR, 'template.html');

export const MAX_INPUT_BYTES = 256 * 1024;
export const SCREENSHOT_SIZE = Object.freeze({ width: 1280, height: 800 });
export const COMPARISON_SIZE = Object.freeze({ width: 2048, height: 800 });
export const OUTPUT_FILE_NAMES = Object.freeze({
  html: 'demo.html',
  before: 'before.png',
  after: 'after.png',
  comparison: 'comparison.png',
});

const USAGE = `Usage: node scripts/pi-ui-demo.mjs <input.json> <output-directory> [options]

Renders an offline interactive UI demo preview plus before/after screenshots
from a bounded declarative scene pair (see scripts/pi-ui-demo/schema.json).

Options:
  --html-only        Write demo.html only; skip browser screenshots
  --browser <path>   Use a specific Chrome/Chromium/Edge executable
  -h, --help         Show this help

Environment:
  PI_UI_DEMO_BROWSER / CHROME_PATH / CHROMIUM_PATH override browser lookup.
`;

export class DemoInputError extends Error {
  constructor(errors) {
    const list = Array.isArray(errors) ? errors : [String(errors)];
    super(`Invalid UI demo input (${list.length} error${list.length === 1 ? '' : 's'}):\n${list.map((e) => `  - ${e}`).join('\n')}`);
    this.name = 'DemoInputError';
    this.errors = list;
  }
}

export class DemoRenderError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DemoRenderError';
  }
}

let schemaCache = null;
let templateCache = null;

export function getSchema() {
  if (!schemaCache) schemaCache = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
  return schemaCache;
}

function getTemplate() {
  if (!templateCache) templateCache = readFileSync(TEMPLATE_PATH, 'utf8');
  return templateCache;
}

// ---------------------------------------------------------------------------
// Schema validation (subset of JSON Schema draft 2020-12 used by schema.json)
// ---------------------------------------------------------------------------

function resolveRef(schema, root) {
  let current = schema;
  let guard = 0;
  while (current && typeof current === 'object' && typeof current.$ref === 'string') {
    if (++guard > 50) throw new Error('schema $ref cycle detected');
    const ref = current.$ref;
    if (!ref.startsWith('#/$defs/')) throw new Error(`unsupported schema $ref: ${ref}`);
    const def = root.$defs ? root.$defs[ref.slice('#/$defs/'.length)] : undefined;
    if (!def) throw new Error(`unknown schema $ref: ${ref}`);
    current = def;
  }
  return current;
}

function valueType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number' && !Number.isFinite(value)) return 'non-finite number';
  return typeof value;
}

function validateNode(value, rawSchema, root, pointer, errors) {
  const schema = resolveRef(rawSchema, root);
  if (!schema || typeof schema !== 'object') return;

  if (Array.isArray(schema.oneOf)) {
    const options = schema.oneOf.map((option) => resolveRef(option, root));
    const matches = [];
    const optionErrors = [];
    for (const option of options) {
      const collected = [];
      validateNode(value, option, root, pointer, collected);
      if (collected.length === 0) matches.push(option);
      else optionErrors.push(collected);
    }
    if (matches.length === 1) return;
    if (matches.length > 1) {
      errors.push(`${pointer || '(root)'}: value matches more than one allowed shape`);
      return;
    }
    const discriminators = options.map((option) => option?.properties?.type?.const);
    const hasDiscriminator = discriminators.length === options.length && discriminators.every((c) => typeof c === 'string');
    if (hasDiscriminator) {
      const actual = value && typeof value === 'object' && !Array.isArray(value) ? value.type : undefined;
      const index = typeof actual === 'string' ? discriminators.indexOf(actual) : -1;
      if (index === -1) {
        errors.push(`${pointer || '(root)'}.type: expected one of ${discriminators.map((d) => JSON.stringify(d)).join(', ')}; received ${JSON.stringify(actual)}`);
      } else {
        errors.push(...optionErrors[index]);
      }
      return;
    }
    errors.push(`${pointer || '(root)'}: value does not match any allowed shape (${optionErrors.map((list) => list.join('; ')).join(' | ')})`);
    return;
  }

  if (Object.hasOwn(schema, 'const') && value !== schema.const) {
    errors.push(`${pointer || '(root)'}: must equal ${JSON.stringify(schema.const)}`);
    return;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${pointer || '(root)'}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}; received ${JSON.stringify(value)}`);
    return;
  }

  if (schema.type) {
    const actual = valueType(value);
    const ok = schema.type === 'integer' ? actual === 'number' && Number.isInteger(value) : actual === schema.type;
    if (!ok) {
      errors.push(`${pointer || '(root)'}: expected ${schema.type}, received ${actual}`);
      return;
    }
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${pointer || '(root)'}: length ${value.length} is below minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${pointer || '(root)'}: length ${value.length} exceeds maxLength ${schema.maxLength}`);
    }
    return;
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${pointer || '(root)'}: ${value} is below minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${pointer || '(root)'}: ${value} exceeds maximum ${schema.maximum}`);
    }
    return;
  }

  if (typeof value === 'boolean' || value === null) return;

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${pointer || '(root)'}: array length ${value.length} is below minItems ${schema.minItems}`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${pointer || '(root)'}: array length ${value.length} exceeds maxItems ${schema.maxItems}`);
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        validateNode(value[i], schema.items, root, `${pointer}[${i}]`, errors);
      }
    }
    return;
  }

  if (typeof value === 'object') {
    const properties = schema.properties ?? {};
    for (const required of schema.required ?? []) {
      if (!Object.hasOwn(value, required)) errors.push(`${pointer}.${required}: is required`);
    }
    for (const key of Object.keys(value)) {
      const childPointer = `${pointer}.${key}`;
      if (Object.hasOwn(properties, key)) {
        validateNode(value[key], properties[key], root, childPointer, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${childPointer}: is not an allowed property`);
      }
    }
  }
}

export function validateScenePair(value) {
  const schema = getSchema();
  const errors = [];
  validateNode(value, schema, schema, '', errors);
  return errors;
}

export function assertValidScenePair(value) {
  const errors = validateScenePair(value);
  if (errors.length > 0) throw new DemoInputError(errors.slice(0, 30));
  return value;
}

// ---------------------------------------------------------------------------
// HTML rendering (fixed components, escaped text only)
// ---------------------------------------------------------------------------

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

const ICONS = {
  check: '<path d="M3 8.5l3.2 3.2L13 4.5"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  search: '<circle cx="7" cy="7" r="4"/><path d="M10 10l3.2 3.2"/>',
  send: '<path d="M8 13V3M4 7l4-4 4 4"/>',
  stop: '<rect x="4.5" y="4.5" width="7" height="7" rx="1.5" fill="currentColor" stroke="none"/>',
  settings: '<path d="M3 5h5M11 5h2M3 11h2M8 11h5"/><circle cx="9.5" cy="5" r="1.6"/><circle cx="6.5" cy="11" r="1.6"/>',
  play: '<path d="M5.5 3.5l7 4.5-7 4.5z"/>',
  download: '<path d="M8 3v8M4.5 7.5L8 11l3.5-3.5M3 13.5h10"/>',
  sparkle: '<path d="M8 2.2l1.5 4.3L13.8 8l-4.3 1.5L8 13.8l-1.5-4.3L2.2 8l4.3-1.5z"/>',
  sidebar: '<rect x="2.5" y="3" width="11" height="10" rx="2"/><path d="M6.5 3v10"/>',
  terminal: '<path d="M3.5 5l3 3-3 3M8.5 11h4"/>',
  file: '<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/>',
  image: '<rect x="2.5" y="3" width="11" height="10" rx="2"/><circle cx="6" cy="6.5" r="1"/><path d="M3.5 11.5L7 8.5l2.5 2 1.7-1.5 1.8 1.7"/>',
  code: '<path d="M5.5 5L2.5 8l3 3M10.5 5l3 3-3 3"/>',
  info: '<circle cx="8" cy="8" r="5.5"/><path d="M8 7.2v3.3M8 4.9v.2"/>',
  warn: '<path d="M8 2.6l6 10.4H2z"/><path d="M8 6.4v3M8 11.2v.2"/>',
};

const TONES = ['neutral', 'accent', 'info', 'success', 'warning', 'danger'];
export const ICON_NAMES = Object.freeze(Object.keys(ICONS));
const BUTTON_VARIANTS = ['primary', 'secondary', 'ghost', 'danger'];
const BLOCK_TONES = ['neutral', 'info', 'success', 'warning', 'danger'];
const ATTACHMENT_ICONS = { file: 'file', image: 'image', diff: 'code' };
const MESSAGE_STATUS = {
  done: { tone: 'success', label: 'Done' },
  streaming: { tone: 'accent', label: 'Streaming', dot: true },
  error: { tone: 'danger', label: 'Error' },
};
const TOOL_STATUS = {
  pending: { tone: 'neutral', label: 'Queued' },
  running: { tone: 'accent', label: 'Running', dot: true },
  success: { tone: 'success', label: 'Completed' },
  error: { tone: 'danger', label: 'Failed' },
};

function toneClass(tone) {
  return TONES.includes(tone) ? `tone-${tone}` : '';
}

function iconSvg(name, className = 'icon') {
  const body = ICONS[name];
  if (!body) return '';
  return `<svg class="${className}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

function renderProse(text) {
  return String(text)
    .split(/\r?\n\s*\r?\n/)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\r?\n/g, '<br>')}</p>`)
    .join('');
}

function renderButton(button, defaultVariant = 'secondary') {
  const variant = BUTTON_VARIANTS.includes(button.variant) ? button.variant : defaultVariant;
  const disabled = button.disabled === true;
  return `<button type="button" class="btn btn-${variant}"${disabled ? ' disabled' : ''}>${button.icon ? iconSvg(button.icon) : ''}<span>${escapeHtml(button.label)}</span></button>`;
}

function renderAttachments(items, containerClass = 'msg-attachments') {
  const chips = items
    .map((item) => {
      const icon = iconSvg(ATTACHMENT_ICONS[item.kind] ?? 'file');
      return `<span class="attach">${icon}<span class="attach-name">${escapeHtml(item.name)}</span></span>`;
    })
    .join('');
  return `<div class="${containerClass}">${chips}</div>`;
}

function renderKv(items) {
  const rows = items
    .map((item) => `<div class="kv ${toneClass(item.tone)}"><dt>${escapeHtml(item.label)}</dt><dd>${escapeHtml(item.value)}</dd></div>`)
    .join('');
  return `<dl class="kv-grid">${rows}</dl>`;
}

function renderCode(code) {
  return `<div class="codeblock"><div class="codebar">${escapeHtml(code.language ?? 'text')}</div><pre><code>${escapeHtml(code.content)}</code></pre></div>`;
}

function renderHeading(block) {
  const small = block.level === 2 ? ' is-small' : '';
  return `<h2 class="block-heading${small}">${escapeHtml(block.text)}</h2>`;
}

function renderMessage(block) {
  const code = block.code ? renderCode(block.code) : '';
  if (block.role === 'system') {
    const time = block.time ? `<span class="msg-time">${escapeHtml(block.time)}</span>` : '';
    return `<div class="msg msg-system"><div class="msg-system-chip">${iconSvg('info')}<div class="msg-body">${renderProse(block.text)}</div>${time}</div></div>`;
  }
  if (block.role === 'user') {
    const attachments = block.attachments?.length ? renderAttachments(block.attachments) : '';
    return `<article class="msg msg-user"><div class="msg-bubble">${attachments}<div class="msg-body">${renderProse(block.text)}</div>${code}</div></article>`;
  }
  const status = block.status ? MESSAGE_STATUS[block.status] : null;
  const statusPill = status
    ? `<span class="pill ${toneClass(status.tone)}">${status.dot ? '<span class="dot"></span>' : ''}${escapeHtml(status.label)}</span>`
    : '';
  const time = block.time ? `<span class="msg-time">${escapeHtml(block.time)}</span>` : '';
  const attachments = block.attachments?.length ? renderAttachments(block.attachments) : '';
  return `<article class="msg msg-assistant"><div class="msg-avatar" aria-hidden="true">${iconSvg('sparkle')}</div><div class="msg-content"><div class="msg-meta"><span class="msg-author">${escapeHtml(block.author ?? 'Assistant')}</span>${time}${statusPill}</div><div class="msg-body">${renderProse(block.text)}</div>${code}${attachments}</div></article>`;
}

function renderToolCall(block) {
  const status = TOOL_STATUS[block.status ?? 'success'] ?? TOOL_STATUS.success;
  const statusPill = `<span class="pill ${toneClass(status.tone)}">${status.dot ? '<span class="dot"></span>' : ''}${escapeHtml(status.label)}</span>`;
  const summary = block.summary ? `<p class="tool-summary">${escapeHtml(block.summary)}</p>` : '';
  const input = block.input?.length ? renderKv(block.input) : '';
  const output = block.output ? `<pre class="tool-output">${escapeHtml(block.output)}</pre>` : '';
  return `<details class="tool-card" open><summary class="tool-head">${iconSvg('chevronRight', 'icon tool-chevron')}${iconSvg('terminal', 'icon tool-icon')}<span class="tool-name">${escapeHtml(block.name)}</span>${statusPill}</summary><div class="tool-body">${summary}${input}${output}</div></details>`;
}

function renderCard(block) {
  const tone = BLOCK_TONES.includes(block.tone) ? block.tone : 'neutral';
  const iconName = tone === 'success' ? 'check' : tone === 'warning' || tone === 'danger' ? 'warn' : 'info';
  const body = block.body ? `<p class="card-body">${escapeHtml(block.body)}</p>` : '';
  const items = block.items?.length ? renderKv(block.items) : '';
  const actions = block.actions?.length ? `<div class="card-actions">${block.actions.map((a) => renderButton(a)).join('')}</div>` : '';
  return `<section class="card tone-${tone}"><h3 class="card-title">${iconSvg(iconName, 'icon card-icon')}<span>${escapeHtml(block.title)}</span></h3>${body}${items}${actions}</section>`;
}

function renderList(block) {
  const items = block.items
    .map((item) => {
      const checked = item.checked === true;
      const badge = item.badge ? `<span class="pill ${toneClass(item.tone)}">${escapeHtml(item.badge)}</span>` : '';
      const description = item.description ? `<span class="li-desc">${escapeHtml(item.description)}</span>` : '';
      return `<li class="list-item"><span class="checkbox${checked ? ' checked' : ''}" aria-hidden="true">${checked ? iconSvg('check') : ''}</span><span class="li-main"><span class="li-label">${escapeHtml(item.label)}</span>${description}</span>${badge}</li>`;
    })
    .join('');
  const title = block.title ? `<h3 class="list-title">${escapeHtml(block.title)}</h3>` : '';
  return `<section class="list-card">${title}<ul class="list-items">${items}</ul></section>`;
}

function formatNumber(value) {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

function renderField(field) {
  switch (field.type) {
    case 'text': {
      const attrs = `${field.placeholder ? ` placeholder="${escapeHtml(field.placeholder)}"` : ''}${field.disabled ? ' disabled' : ''}`;
      const hint = field.hint ? `<span class="field-hint">${escapeHtml(field.hint)}</span>` : '';
      return `<label class="field"><span class="field-label">${escapeHtml(field.label)}</span><input type="text" class="input" value="${escapeHtml(field.value ?? '')}"${attrs}>${hint}</label>`;
    }
    case 'textarea': {
      const rows = field.rows ?? 3;
      const attrs = `${field.placeholder ? ` placeholder="${escapeHtml(field.placeholder)}"` : ''}${field.disabled ? ' disabled' : ''}`;
      const hint = field.hint ? `<span class="field-hint">${escapeHtml(field.hint)}</span>` : '';
      return `<label class="field field-wide"><span class="field-label">${escapeHtml(field.label)}</span><textarea class="input" rows="${rows}"${attrs}>${escapeHtml(field.value ?? '')}</textarea>${hint}</label>`;
    }
    case 'select': {
      const options = field.options
        .map((option) => `<option value="${escapeHtml(option)}"${option === field.value ? ' selected' : ''}>${escapeHtml(option)}</option>`)
        .join('');
      const hint = field.hint ? `<span class="field-hint">${escapeHtml(field.hint)}</span>` : '';
      return `<label class="field"><span class="field-label">${escapeHtml(field.label)}</span><select class="input"${field.disabled ? ' disabled' : ''}>${options}</select>${hint}</label>`;
    }
    case 'toggle': {
      const hint = field.hint ? `<span class="field-hint">${escapeHtml(field.hint)}</span>` : '';
      return `<label class="field field-toggle"><span class="field-text"><span class="field-label">${escapeHtml(field.label)}</span>${hint}</span><input type="checkbox" class="switch"${field.value ? ' checked' : ''}${field.disabled ? ' disabled' : ''}></label>`;
    }
    case 'slider': {
      let low = field.min ?? 0;
      let high = field.max ?? 100;
      if (high < low) [low, high] = [high, low];
      if (high === low) high = Math.min(100, low + 1);
      const step = field.step ?? 1;
      const raw = field.value ?? low;
      const value = Math.min(high, Math.max(low, raw));
      const unit = field.unit ? escapeHtml(field.unit) : '';
      const hint = field.hint ? `<span class="field-hint">${escapeHtml(field.hint)}</span>` : '';
      return `<label class="field"><span class="field-row"><span class="field-label">${escapeHtml(field.label)}</span><span class="slider-value">${formatNumber(value)}${unit}</span></span><input type="range" class="slider" min="${low}" max="${high}" step="${step}" value="${value}"${field.disabled ? ' disabled' : ''}>${hint}</label>`;
    }
    default:
      return '';
  }
}

function renderForm(block) {
  const title = block.title ? `<h3 class="form-title">${escapeHtml(block.title)}</h3>` : '';
  const description = block.description ? `<p class="form-desc">${escapeHtml(block.description)}</p>` : '';
  const head = title || description ? `<div class="form-head">${title}${description}</div>` : '';
  const fields = block.fields.map(renderField).join('');
  const actions = block.actions?.length ? `<div class="form-actions">${block.actions.map((a) => renderButton(a)).join('')}</div>` : '';
  return `<section class="form-card">${head}<div class="form-fields">${fields}</div>${actions}</section>`;
}

function renderBlock(block) {
  switch (block.type) {
    case 'heading':
      return renderHeading(block);
    case 'message':
      return renderMessage(block);
    case 'toolCall':
      return renderToolCall(block);
    case 'card':
      return renderCard(block);
    case 'list':
      return renderList(block);
    case 'form':
      return renderForm(block);
    default:
      return '';
  }
}

function renderSidebar(sidebar) {
  const items = sidebar.items
    .map((item) => {
      const badge = item.badge ? `<span class="pill ${toneClass(item.tone)}">${escapeHtml(item.badge)}</span>` : '';
      const meta = item.meta ? `<span class="side-item-meta">${escapeHtml(item.meta)}</span>` : '';
      return `<div class="side-item${item.active ? ' active' : ''}"><div class="side-item-row"><span class="side-item-label">${escapeHtml(item.label)}</span>${badge}</div>${meta}</div>`;
    })
    .join('');
  const subtitle = sidebar.subtitle ? `<span class="side-sub">${escapeHtml(sidebar.subtitle)}</span>` : '';
  const action = sidebar.actionLabel
    ? `<button type="button" class="btn btn-secondary side-action">${iconSvg('plus')}<span>${escapeHtml(sidebar.actionLabel)}</span></button>`
    : '';
  const footer = sidebar.footer ? `<div class="side-footer">${escapeHtml(sidebar.footer)}</div>` : '';
  return `<aside class="sidebar"><div class="side-brand"><span class="brand-mark" aria-hidden="true">π</span><div class="side-titles"><span class="side-title">${escapeHtml(sidebar.title)}</span>${subtitle}</div></div>${action}<div class="side-list">${items}</div>${footer}</aside>`;
}

function renderHeader(header) {
  const actions = header.actions?.length ? `<div class="header-actions">${header.actions.map((a) => renderButton(a)).join('')}</div>` : '';
  const tabs = header.tabs?.length
    ? `<div class="tabs">${header.tabs.map((tab) => `<span class="tab${tab.active ? ' active' : ''}">${escapeHtml(tab.label)}</span>`).join('')}</div>`
    : '';
  const subtitle = header.subtitle ? `<p class="header-sub">${escapeHtml(header.subtitle)}</p>` : '';
  return `<div class="chat-header"><div class="header-top"><div class="header-titles"><h1 class="header-title">${escapeHtml(header.title)}</h1>${subtitle}</div>${actions}</div>${tabs}</div>`;
}

function renderComposer(composer) {
  const disabled = composer.disabled === true;
  const attachments = composer.attachments?.length ? renderAttachments(composer.attachments, 'composer-attach') : '';
  const placeholder = composer.placeholder ? ` placeholder="${escapeHtml(composer.placeholder)}"` : '';
  const model = composer.model ? `<span class="model-chip">${iconSvg('sparkle')}<span>${escapeHtml(composer.model)}</span></span>` : '';
  const hint = composer.hint ? `<span class="composer-hint">${escapeHtml(composer.hint)}</span>` : '';
  const sendLabel = composer.sendLabel ?? 'Send';
  return `<div class="composer-wrap"><div class="composer${disabled ? ' is-disabled' : ''}" role="group" aria-label="Message composer">${attachments}<textarea class="composer-input" rows="2" aria-label="Message input"${placeholder}${disabled ? ' disabled' : ''}>${escapeHtml(composer.value ?? '')}</textarea><div class="composer-bar">${model}${hint}<button type="button" class="btn btn-primary send-btn"${disabled ? ' disabled' : ''}>${iconSvg('send')}<span>${escapeHtml(sendLabel)}</span></button></div></div></div>`;
}

function renderStatusBar(statusBar) {
  const items = statusBar.items
    .map((item) => `<span class="status-item ${toneClass(item.tone)}"><span class="status-dot"></span>${escapeHtml(item.label)}</span>`)
    .join('');
  return `<footer class="statusbar">${items}</footer>`;
}

function renderWindow(scene) {
  const sidebar = scene.sidebar ? renderSidebar(scene.sidebar) : '';
  const header = scene.header ? renderHeader(scene.header) : '';
  const blocks = scene.blocks.map(renderBlock).join('\n');
  const composer = scene.composer ? renderComposer(scene.composer) : '';
  const statusBar = scene.statusBar ? renderStatusBar(scene.statusBar) : '';
  return `<div class="window"><div class="titlebar"><span class="traffic" aria-hidden="true"><i></i><i></i><i></i></span><span class="titlebar-title">PI-Desktop</span><span class="titlebar-pill">${iconSvg('sparkle')}Generated demo</span></div><div class="window-body">${sidebar}<section class="main">${header}<div class="transcript">${blocks}</div>${composer}</section></div>${statusBar}</div>`;
}

function renderPane(scene, label, variant) {
  return `<section class="scene-pane" data-pane="${variant}"><div class="pane-caption"><span class="pane-chip" data-variant="${variant}">${escapeHtml(label)}</span></div>${renderWindow(scene)}</section>`;
}

function fillTemplate(template, values) {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => (Object.hasOwn(values, key) ? values[key] : match));
}

export function renderDemoHtml(input) {
  assertValidScenePair(input);
  const appearance = input.defaultAppearance ?? 'light';
  const beforeLabel = input.beforeLabel ?? 'Before';
  const afterLabel = input.afterLabel ?? 'After';
  const values = {
    APPEARANCE: appearance,
    TITLE: escapeHtml(input.title),
    BEFORE_LABEL: escapeHtml(beforeLabel),
    AFTER_LABEL: escapeHtml(afterLabel),
    SUMMARY_BLOCK: input.summary ? `<span class="demo-summary">${escapeHtml(input.summary)}</span>` : '',
    BEFORE_PANE: renderPane(input.before, beforeLabel, 'before'),
    AFTER_PANE: renderPane(input.after, afterLabel, 'after'),
  };
  return fillTemplate(getTemplate(), values);
}

export function renderComparisonHtml(input, beforeBase64, afterBase64) {
  assertValidScenePair(input);
  const base64Pattern = /^[A-Za-z0-9+/=]+$/;
  if (!base64Pattern.test(beforeBase64) || !base64Pattern.test(afterBase64)) {
    throw new Error('Comparison images must be base64-encoded PNG data');
  }
  const dark = input.defaultAppearance === 'dark';
  const beforeLabel = input.beforeLabel ?? 'Before';
  const afterLabel = input.afterLabel ?? 'After';
  const tones = dark
    ? {
        pageBg: 'radial-gradient(1200px 620px at 18% -12%, #2a2a2a 0%, #121212 58%, #0a0a0a 100%)',
        ink: '#ededed',
        muted: 'rgba(255, 255, 255, 0.52)',
        chipBg: 'rgba(255, 255, 255, 0.08)',
        chipAfterBg: '#ededed',
        chipAfterInk: '#181818',
        border: 'rgba(255, 255, 255, 0.11)',
        shadow: '0 24px 60px rgba(0, 0, 0, 0.5)',
      }
    : {
        pageBg: 'radial-gradient(1200px 620px at 18% -12%, #ffffff 0%, #f1f3f5 58%, #e7eaee 100%)',
        ink: '#1a1c1f',
        muted: 'rgba(26, 28, 31, 0.55)',
        chipBg: 'rgba(26, 28, 31, 0.06)',
        chipAfterBg: '#1a1c1f',
        chipAfterInk: '#ffffff',
        border: 'rgba(26, 28, 31, 0.12)',
        shadow: '0 24px 60px rgba(15, 18, 22, 0.16)',
      };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>${escapeHtml(input.title)} · Before / After comparison</title>
<style>
*, *::before, *::after { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Roboto, "Helvetica Neue", Arial, sans-serif; background: ${tones.pageBg}; color: ${tones.ink}; -webkit-font-smoothing: antialiased; }
.cmp-page { height: 100vh; padding: 30px 36px; display: flex; flex-direction: column; gap: 18px; overflow: hidden; }
.cmp-head { flex: none; display: flex; align-items: flex-start; justify-content: space-between; gap: 24px; }
.eyebrow { font-size: 11px; letter-spacing: 0.09em; text-transform: uppercase; color: ${tones.muted}; font-weight: 600; }
h1 { margin: 5px 0 0; font-size: 22px; font-weight: 650; line-height: 1.2; letter-spacing: -0.01em; max-width: 1100px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.note { flex: none; max-width: 480px; padding-top: 4px; font-size: 12px; line-height: 1.5; color: ${tones.muted}; text-align: right; }
.cmp-grid { flex: 1; min-height: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
figure { margin: 0; display: flex; flex-direction: column; gap: 10px; min-width: 0; min-height: 0; }
figcaption { flex: none; display: flex; align-items: center; gap: 10px; font-size: 12.5px; color: ${tones.muted}; }
.chip { display: inline-flex; align-items: center; height: 22px; padding: 0 10px; border-radius: 999px; font-size: 11.5px; font-weight: 600; letter-spacing: 0.02em; background: ${tones.chipBg}; color: ${tones.ink}; white-space: nowrap; }
.chip.after { background: ${tones.chipAfterBg}; color: ${tones.chipAfterInk}; }
.shot { border-radius: 16px; overflow: hidden; border: 1px solid ${tones.border}; box-shadow: ${tones.shadow}; background: #181818; flex: none; }
.shot img { display: block; width: 100%; height: auto; }
</style>
</head>
<body>
<div class="cmp-page">
  <header class="cmp-head">
    <div><div class="eyebrow">PI-Desktop UI Demo · generated comparison</div><h1>${escapeHtml(input.title)}</h1></div>
    <div class="note">Generated demo previews rendered from a declarative scene — not screenshots of running production code.</div>
  </header>
  <div class="cmp-grid">
    <figure>
      <figcaption><span class="chip">${escapeHtml(beforeLabel)}</span><span>Before state</span></figcaption>
      <div class="shot"><img alt="${escapeHtml(beforeLabel)} UI demo preview" src="data:image/png;base64,${beforeBase64}"></div>
    </figure>
    <figure>
      <figcaption><span class="chip after">${escapeHtml(afterLabel)}</span><span>After state</span></figcaption>
      <div class="shot"><img alt="${escapeHtml(afterLabel)} UI demo preview" src="data:image/png;base64,${afterBase64}"></div>
    </figure>
  </div>
</div>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Browser discovery and headless screenshots
// ---------------------------------------------------------------------------

export function findBrowser(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  for (const envName of ['PI_UI_DEMO_BROWSER', 'CHROME_PATH', 'CHROMIUM_PATH']) {
    if (process.env[envName]) candidates.push(process.env[envName]);
  }
  if (process.platform === 'linux') {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/snap/bin/chromium',
      '/opt/google/chrome/chrome',
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else if (process.platform === 'win32') {
    const bases = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    for (const base of bases) {
      candidates.push(
        path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(base, 'Chromium', 'Application', 'chrome.exe'),
      );
    }
  }
  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

function truncate(text, limit = 600) {
  const value = String(text ?? '').trim();
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

export function captureScreenshot({ browser, htmlPath, hash = '', outputPath, size, timeoutMs = 60000 }) {
  const resolvedHtml = path.resolve(htmlPath);
  const resolvedOutput = path.resolve(outputPath);
  const profileDir = mkdtempSync(path.join(tmpdir(), 'pi-ui-demo-browser-'));
  try {
    const url = pathToFileURL(resolvedHtml).href + hash;
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-sync',
      '--metrics-recording-only',
      '--mute-audio',
      '--disable-dev-shm-usage',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      `--user-data-dir=${profileDir}`,
      `--window-size=${size.width},${size.height}`,
      '--force-device-scale-factor=1',
      '--virtual-time-budget=2000',
      `--screenshot=${resolvedOutput}`,
      url,
    ];
    const result = spawnSync(browser, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
    if (result.error) {
      throw new DemoRenderError(`Failed to launch browser ${browser}: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new DemoRenderError(`Browser exited with status ${result.status} for ${path.basename(resolvedOutput)}: ${truncate(result.stderr || result.stdout)}`);
    }
    if (!existsSync(resolvedOutput) || statSync(resolvedOutput).size === 0) {
      throw new DemoRenderError(`Browser did not write ${path.basename(resolvedOutput)}: ${truncate(result.stderr)}`);
    }
    return resolvedOutput;
  } finally {
    rmSync(profileDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Generation entry points
// ---------------------------------------------------------------------------

export function generateUiDemo(input, outputDirectory, options = {}) {
  assertValidScenePair(input);
  if (typeof outputDirectory !== 'string' || outputDirectory.length === 0) {
    throw new DemoInputError(['output directory is required']);
  }
  const outputDir = path.resolve(outputDirectory);
  try {
    mkdirSync(outputDir, { recursive: true });
  } catch (error) {
    throw new DemoRenderError(`Cannot create output directory ${outputDir}: ${error.message}`);
  }
  const htmlPath = path.join(outputDir, OUTPUT_FILE_NAMES.html);
  writeFileSync(htmlPath, renderDemoHtml(input), 'utf8');
  const result = {
    htmlPath,
    beforePngPath: null,
    afterPngPath: null,
    comparisonPngPath: null,
    comparisonError: null,
  };
  if (options.htmlOnly) return result;
  const browser = findBrowser(options.browser);
  if (!browser) {
    throw new DemoRenderError(
      'No Chrome, Chromium, or Edge browser found for screenshots. Install one, set PI_UI_DEMO_BROWSER/CHROME_PATH, pass --browser <path>, or rerun with --html-only.',
    );
  }
  const appearance = input.defaultAppearance ?? 'light';
  const beforePng = path.join(outputDir, OUTPUT_FILE_NAMES.before);
  const afterPng = path.join(outputDir, OUTPUT_FILE_NAMES.after);
  captureScreenshot({ browser, htmlPath, hash: `#capture-before-${appearance}`, outputPath: beforePng, size: SCREENSHOT_SIZE });
  result.beforePngPath = beforePng;
  captureScreenshot({ browser, htmlPath, hash: `#capture-after-${appearance}`, outputPath: afterPng, size: SCREENSHOT_SIZE });
  result.afterPngPath = afterPng;
  const comparisonPng = path.join(outputDir, OUTPUT_FILE_NAMES.comparison);
  const comparisonTmp = mkdtempSync(path.join(tmpdir(), 'pi-ui-demo-compare-'));
  try {
    const beforeBase64 = readFileSync(beforePng).toString('base64');
    const afterBase64 = readFileSync(afterPng).toString('base64');
    const comparisonHtmlPath = path.join(comparisonTmp, 'comparison.html');
    writeFileSync(comparisonHtmlPath, renderComparisonHtml(input, beforeBase64, afterBase64), 'utf8');
    captureScreenshot({ browser, htmlPath: comparisonHtmlPath, hash: '', outputPath: comparisonPng, size: COMPARISON_SIZE });
    result.comparisonPngPath = comparisonPng;
  } catch (error) {
    result.comparisonError = error.message;
  } finally {
    rmSync(comparisonTmp, { recursive: true, force: true });
  }
  return result;
}

export function parseCliArgs(argv) {
  const positional = [];
  const options = { htmlOnly: false, browser: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--html-only') {
      options.htmlOnly = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--browser') {
      const next = argv[++i];
      if (!next) throw new DemoInputError(['--browser requires a path']);
      options.browser = next;
    } else if (arg.startsWith('--browser=')) {
      const value = arg.slice('--browser='.length);
      if (!value) throw new DemoInputError(['--browser requires a path']);
      options.browser = value;
    } else if (arg.startsWith('-')) {
      throw new DemoInputError([`unknown option: ${arg}`]);
    } else {
      positional.push(arg);
    }
  }
  return { positional, options };
}

function readInputFile(inputPath) {
  let stats;
  try {
    stats = statSync(inputPath);
  } catch (error) {
    throw new DemoInputError([`cannot read input file ${inputPath}: ${error.message}`]);
  }
  if (!stats.isFile()) throw new DemoInputError([`input path is not a regular file: ${inputPath}`]);
  if (stats.size > MAX_INPUT_BYTES) {
    throw new DemoInputError([`input file is ${stats.size} bytes, above the ${MAX_INPUT_BYTES} byte limit`]);
  }
  const raw = readFileSync(inputPath, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new DemoInputError([`input is not valid JSON: ${error.message}`]);
  }
}

function describeResult(result, options) {
  const lines = [`Wrote ${result.htmlPath}`];
  if (options.htmlOnly) {
    lines.push('Screenshots skipped (--html-only).');
    return `${lines.join('\n')}\n`;
  }
  if (result.beforePngPath) lines.push(`Wrote ${result.beforePngPath}`);
  if (result.afterPngPath) lines.push(`Wrote ${result.afterPngPath}`);
  if (result.comparisonPngPath) lines.push(`Wrote ${result.comparisonPngPath}`);
  if (result.comparisonError) lines.push(`Comparison screenshot skipped: ${result.comparisonError}`);
  return `${lines.join('\n')}\n`;
}

export function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    io.stderr.write(`${error.message}\n\n${USAGE}`);
    return 1;
  }
  if (parsed.options.help) {
    io.stdout.write(USAGE);
    return 0;
  }
  const [inputPath, outputDirectory] = parsed.positional;
  if (!inputPath || !outputDirectory || parsed.positional.length > 2) {
    io.stderr.write(`Expected <input.json> <output-directory>.\n\n${USAGE}`);
    return 1;
  }
  let input;
  try {
    input = readInputFile(inputPath);
    assertValidScenePair(input);
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  try {
    const result = generateUiDemo(input, outputDirectory, parsed.options);
    io.stdout.write(describeResult(result, parsed.options));
    return 0;
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof DemoRenderError ? 2 : 1;
  }
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = runCli();
}
