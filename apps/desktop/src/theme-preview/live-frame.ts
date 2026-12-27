import { sanitizeThemeCss, THEME_CSS_MAX_BYTES } from '@pi-desktop/plugin-sdk';
import { subscribeRendererPalette } from '../lib/renderer-palette';
import { enableSimulation } from './dom';
import { liveDom, type Publish } from './live-dom';
import { createLiveInput } from './live-input';

// This entry runs only under the host's read-only canvas scheme. The embedding
// page gets structured observations, never a preload, document or native handle.
export async function installLiveFrame(container: HTMLElement) {
  if (window.piDesktop || window.parent === window) throw Error('Invalid canvas environment');
  for (const key of ['localStorage', 'sessionStorage']) {
    const values = new Map<string, string>();
    Object.defineProperty(window, key, { value: {
      get length() { return values.size; }, key: (n: number) => [...values.keys()][n] ?? null,
      getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, String(v)),
      removeItem: (k: string) => values.delete(k), clear: () => values.clear(),
    } });
  }
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const capture = { signal, capture: true };
  const emit: Publish = (event, data) => parent.postMessage({ channel: 'theme.canvas.v1', event, data }, '*');
  const theme = new CSSStyleSheet();
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, theme];
  const { mountLiveApp } = await import('./live-app');
  const app = await mountLiveApp(container);
  const dom = liveDom(container, theme, emit, signal);
  const input = createLiveInput();
  let timer = 0;
  let lastCss = '';
  // AppShell reapplies its built-in palette on fixture resets. Keep the canvas
  // on the host's plugin scroll mask and transparent dock without registering a theme.
  let base: 'light' | 'dark' | undefined;
  function syncPalette() {
    if (!base) return;
    const root = document.documentElement;
    root.dataset.theme = base;
    if (lastCss.trim()) root.dataset.pluginTheme = 'plugin:theme-canvas:preview';
    else delete root.dataset.pluginTheme;
  }
  signal.addEventListener('abort', subscribeRendererPalette(syncPalette), { once: true });
  let generation = 0;
  const snapshot = () => emit('snapshot', app.snapshot());
  const changed = () => { clearTimeout(timer); timer = window.setTimeout(snapshot, 280); };
  const metric = (name: string, start: number) => requestAnimationFrame(() => {
    if (!signal.aborted) emit('metric', { name, ms: performance.now() - start });
  });
  for (const sheet of document.styleSheets) enableSimulation(sheet);
  for (const name of ['submit', 'drop', 'dragover', 'paste', 'copy', 'cut']) {
    window.addEventListener(name, e => { e.preventDefault(); e.stopImmediatePropagation(); }, capture);
  }
  window.addEventListener('input', () => { metric('input', performance.now()); changed(); }, capture);
  window.addEventListener('scroll', changed, capture);
  window.addEventListener('wheel', e => {
    if (!e.ctrlKey) return;
    e.preventDefault(); e.stopImmediatePropagation();
    emit('zoom', { x: e.clientX, y: e.clientY, delta: e.deltaY });
  }, { ...capture, passive: false });
  let following = false;
  const interrupt = () => {
    if (!following) return;
    following = false;
    emit('interrupt');
  };
  window.addEventListener('pointerdown', interrupt, capture);
  window.addEventListener('keydown', e => {
    if (following) {
      interrupt();
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); return; }
    }
    const text = e.target instanceof Element && !!e.target.closest('input,textarea,[contenteditable=true],.cm-editor');
    const action = input.keyDown(e, text);
    if (!action) return;
    if (action === 'escape') dom.select(null);
    else if (action === 'scale') emit('scale', e.key);
    e.preventDefault(); e.stopImmediatePropagation();
  }, capture);
  window.addEventListener('keyup', e => input.keyUp(e), capture);
  window.addEventListener('blur', () => input.blur(), capture);
  window.addEventListener('pointerdown', e => {
    const action = input.pointerDown(e.button);
    if (action === 'pan') {
      container.setPointerCapture(e.pointerId);
      e.preventDefault(); e.stopImmediatePropagation();
    } else if (action === 'block' && e.isTrusted) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, capture);
  window.addEventListener('pointermove', e => {
    if (input.panning) emit('pan', { x: e.movementX, y: e.movementY });
    else if (input.interceptsPointer) dom.point(e, false);
  }, capture);
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => input.pointerUp(), capture);
  window.addEventListener('click', e => {
    if (e.target instanceof Element && e.target.closest('a,input[type=file]')) e.preventDefault();
    if (input.interceptsPointer && e.isTrusted) {
      e.preventDefault(); e.stopImmediatePropagation(); dom.point(e, true);
    } else changed();
  }, capture);
  window.addEventListener('message', e => {
    if (e.source !== parent || e.data?.channel !== 'theme.canvas.v1') return;
    const { action, data } = e.data;
    const start = performance.now();
    try {
      switch (action) {
        case 'style': {
          if (typeof data?.css !== 'string') return;
          if (data.css !== lastCss) {
            const checked = sanitizeThemeCss(data.css || ':root{}', THEME_CSS_MAX_BYTES, url =>
              url.startsWith('plugin-asset://') && Array.isArray(data.assets) && data.assets.includes(url) ? url : null);
            if (!checked.ok) throw Error(checked.error);
            theme.replaceSync(checked.css); enableSimulation(theme); lastCss = data.css;
          }
          base = data.base === 'light' ? 'light' : 'dark';
          syncPalette();
          metric('css', start); break;
        }
        case 'follow': following = data === true; break;
        case 'mode': input.setMode(data === 'interact' ? 'interact' : 'design'); emit('hover', null); break;
        case 'locate': case 'ai':
          if (typeof data?.id === 'string') void dom.locate(data.id, data.key, action === 'ai');
          if (action === 'ai') metric('ai', start);
          break;
        case 'restoreSelection': if (typeof data === 'string') dom.restoreSelection(data); break;
        case 'inspect': dom.inspect(); break;
        case 'states': if (Array.isArray(data)) dom.lock(data); break;
        case 'clear': dom.select(null); break;
        case 'snapshot': emit('snapshotReply', { request: data, simulation: app.snapshot() }); break;
        case 'restore': case 'fixtures': case 'reset': case 'home': case 'chat': case 'settings':
        case 'workspace': case 'dialog': case 'notification': case 'sidebar': case 'menu': {
          const request = ++generation;
          app.command(action, data);
          requestAnimationFrame(() => { if (request === generation && !signal.aborted) { changed(); emit('changed', action); } });
          break;
        }
      }
    } catch (error) { emit('error', String(error)); }
  }, { signal });
  window.addEventListener('pagehide', () => {
    lifetime.abort(); clearTimeout(timer); app.dispose();
  }, { once: true });
  emit('ready', { version: 1 }); dom.start();
}
