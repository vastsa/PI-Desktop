import { catalog } from './catalog';
import { inspect } from './dom';

const directory = [...catalog, ...[
  ['sidebar', '.sidebar'], ['conversation', '.conversation-topbar'], ['transcript', '.thread-content'],
  ['composer.toolbar', '.composer-toolbar'], ['titlebar', '.main-titlebar'], ['status', '.status-bar'],
  ['thinking', '.thinking-block'], ['sidebar.projects', '.project-group'], ['composer.send', '.send-btn'],
].map(([id, selector]) => ({ id, selector, label: id, states: ['hover', 'active', 'focus'], scene: 'chat' }))];
export type Publish = (event: string, data?: unknown) => void;
const box = (node: Element) => node.getBoundingClientRect().toJSON();
const stable = (node: Element) => {
  const name = Array.from(node.classList).find(x => /^[a-z][\w-]*$/.test(x) && !/^(active|selected|is-|has-)/.test(x));
  return name ? `.${name}` : node.localName;
};
const match = (node: Element) => directory.find(item => node.matches(item.selector));
const selectors = directory.map(item => item.selector).join(',');

export function liveDom(root: HTMLElement, sheet: CSSStyleSheet, emit: Publish, signal: AbortSignal) {
  let next = 0;
  const ids = new WeakMap<Element, number>();
  const nodes = new Map<number, HTMLElement>();
  let selected: HTMLElement | null = null;
  let pending = 0;
  let last = '';
  const describe = (node: HTMLElement) => {
    const component = match(node);
    const selector = component?.selector ?? stable(node);
    const kind = node.closest<HTMLElement>('[data-tool-kind]')?.dataset.toolKind;
    return { id: component?.id ?? `dom:${selector}`, selector, kind, label: component?.label ?? selector,
      key: ids.get(node), rect: box(node), fragile: !component };
  };
  function tree() {
    pending = 0;
    const start = performance.now();
    nodes.clear();
    const rows = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    while (walker.nextNode() && rows.length < 2500) {
      const node = walker.currentNode;
      if (!(node instanceof HTMLElement) || node.matches('style,script,link,meta')) continue;
      if (!ids.has(node)) ids.set(node, ++next);
      const key = ids.get(node)!;
      nodes.set(key, node);
      const item = match(node);
      rows.push({ key, parent: node.parentElement && ids.get(node.parentElement), id: item?.id,
        label: item?.label ?? stable(node), kind: node.dataset.toolKind });
    }
    const json = JSON.stringify(rows);
    if (json !== last) { emit('tree', rows); last = json; }
    emit('metric', { name: 'tree', ms: performance.now() - start, count: rows.length });
  }
  const observer = new MutationObserver(() => {
    if (!pending) pending = window.setTimeout(tree, 100);
  });
  observer.observe(root, { childList: true, subtree: true });
  signal.addEventListener('abort', () => { observer.disconnect(); clearTimeout(pending); });
  const update = () => {
    if (selected?.isConnected) emit('selection', describe(selected));
    else if (selected) { selected = null; emit('targetDetached'); }
  };
  window.addEventListener('scroll', update, { capture: true, signal });
  window.addEventListener('resize', update, { signal });
  function select(node: HTMLElement | null, toggle = false) {
    selected = node;
    emit('selection', node ? { ...describe(node), pick: true, toggle } : null);
    if (node) emit('inspect', inspect(node, sheet));
  }
  function find(id: string, key?: number) {
    if (key) return nodes.get(key) ?? null;
    if (/^dom:\.?[a-z][\w-]*$/i.test(id)) return root.querySelector<HTMLElement>(id.slice(4));
    const entry = directory.find(item => item.id === id);
    return entry ? document.querySelector<HTMLElement>(entry.selector) : null;
  }
  async function locate(id: string, key?: number, ai = false) {
    let node = find(id, key);
    if (!node && !ai && id === 'chat.tool.content') {
      document.querySelector<HTMLElement>('.tool-row-header')?.click();
      await new Promise(requestAnimationFrame);
      node = find(id, key);
    }
    if (signal.aborted) return;
    if (!node) { emit('missing', { id, ai, scene: directory.find(item => item.id === id)?.scene }); return; }
    if (ai) { emit('aiTarget', describe(node)); return; }
    node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    select(node);
  }
  return {
    start() { emit('catalog', directory); tree(); }, locate, select,
    restoreSelection(id: string) {
      selected = id ? find(id) : null;
      update();
      if (selected) emit('inspect', inspect(selected, sheet));
    },
    inspect() { if (selected?.isConnected) { update(); emit('inspect', inspect(selected, sheet)); } },
    lock(states: string[]) {
      for (const state of ['hover', 'active', 'focus']) {
        const attr = `data-preview-${state}`;
        for (const node of document.querySelectorAll(`[${attr}]`)) node.removeAttribute(attr);
        if (states.includes(state)) selected?.setAttribute(attr, '');
      }
      const tool = selected?.closest('.tool-row');
      if (tool && (states.includes('expanded') || states.includes('collapsed')) &&
          Boolean(tool.querySelector('.tool-row-body')) !== states.includes('expanded')) {
        tool.querySelector<HTMLElement>('.tool-row-header')?.click();
      }
    },
    point(event: MouseEvent, pick: boolean) {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const hit = event.detail > 1 ? target : target.closest(selectors) ?? target;
      const node = (event.altKey ? hit.parentElement : hit)?.closest<HTMLElement>('*:not(svg):not(path)');
      if (!(node instanceof HTMLElement)) return;
      if (pick) select(node, event.ctrlKey || event.metaKey);
      else emit('hover', describe(node));
    },
  };
}
