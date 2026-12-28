import { catalog, resolveComponent } from "./catalog";

export function identify() {
  const nodes: HTMLElement[] = [];
  for (const { id, selector } of catalog) {
    for (const node of document.querySelectorAll<HTMLElement>(selector)) {
      node.dataset.themeComponent = id;
      nodes.push(node);
    }
  }
  return nodes;
}

export function bounds(node: HTMLElement) {
  const { x, y, width, height } = node.getBoundingClientRect();
  return { id: node.dataset.themeComponent, x, y, width, height };
}

export function target(id?: string, x?: number, y?: number) {
  if (id !== undefined) {
    const item = resolveComponent(id);
    return item ? document.querySelector<HTMLElement>(item.selector) : null;
  }
  if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  return document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-theme-component]") ?? null;
}

// An opaque file: origin may apply a linked style but deny access to its CSSOM.
function readableRules(sheet: CSSStyleSheet) {
  try { return sheet.cssRules; }
  catch (error) {
    if (error instanceof DOMException && error.name === "SecurityError") return null;
    throw error;
  }
}

function visit(rules: CSSRuleList, callback: (rule: CSSStyleRule) => void, activeOnly: boolean) {
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule) callback(rule);
    if (!(rule instanceof CSSGroupingRule)) continue;
    if (activeOnly && rule instanceof CSSMediaRule && !matchMedia(rule.conditionText).matches) continue;
    if (activeOnly && rule instanceof CSSSupportsRule && !CSS.supports(rule.conditionText)) continue;
    visit(rule.cssRules, callback, activeOnly);
  }
}

const original = new WeakMap<CSSStyleRule, string>();
export function enableSimulation(sheet: CSSStyleSheet) {
  const rules = readableRules(sheet);
  if (!rules) return;
  // Synthetic events cannot activate pseudo-classes; preserve specificity and order.
  visit(rules, (rule) => {
    const selector = rule.selectorText;
    const next = selector.replace(/:(hover|active)\b/g, ":is(:$1,[data-preview-$1])");
    if (selector !== next) {
      original.set(rule, selector);
      rule.selectorText = next;
    }
  }, false);
}

export function inspect(node: HTMLElement, theme: CSSStyleSheet) {
  const style = getComputedStyle(node);
  const computed = Object.fromEntries(Array.from(style, (name) => [name, style.getPropertyValue(name)]));
  const rules: { selector: string; source: string; css: string }[] = [];
  for (const sheet of [...document.styleSheets, theme]) {
    const source = sheet === theme ? "preview" : sheet.href?.split("/").pop() || "host";
    const list = readableRules(sheet);
    if (!list) continue;
    visit(list, (rule) => {
      if (node.matches(rule.selectorText)) {
        rules.push({ selector: original.get(rule) ?? rule.selectorText, source, css: rule.style.cssText });
      }
    }, true);
  }
  if (node.style.cssText) rules.push({ selector: "[style]", source: "inline", css: node.style.cssText });
  return { component: resolveComponent(node.dataset.themeComponent), bounds: bounds(node), computed, rules };
}
