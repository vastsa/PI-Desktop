export const MAX_PICKED_HTML_CHARS = 100_000;

const OWNING_ELEMENT = `function () {
  const type = Object.getOwnPropertyDescriptor(Node.prototype, "nodeType").get;
  const parent = Object.getOwnPropertyDescriptor(Node.prototype, "parentElement").get;
  const name = Object.getOwnPropertyDescriptor(Element.prototype, "localName").get;
  let node = this;
  while (node && (type.call(node) !== 1 || name.call(node).startsWith(":"))) node = parent.call(node);
  return node;
}`;

const SERIALIZE = String.raw`function () {
  const limit = ${MAX_PICKED_HTML_CHARS};
  const getter = (prototype, key) => Function.call.bind(Object.getOwnPropertyDescriptor(prototype, key).get);
  const localName = getter(Element.prototype, "localName");
  const attributes = getter(Element.prototype, "attributes");
  const parent = getter(Node.prototype, "parentElement");
  const type = getter(Node.prototype, "nodeType");
  const first = getter(Node.prototype, "firstChild");
  const next = getter(Node.prototype, "nextSibling");
  const previous = getter(Element.prototype, "previousElementSibling");
  const following = getter(Element.prototype, "nextElementSibling");
  const attr = Function.call.bind(Element.prototype.getAttribute);
  const rootOf = Function.call.bind(Node.prototype.getRootNode);
  let siblings = 10000;
  const pathWithin = node => {
    const parts = [];
    for (let current = node; current && parts.length < 12; current = parent(current)) {
      const tag = localName(current).slice(0, 64);
      const id = attr(current, "id");
      if (id && id.length <= 512) {
        parts.unshift(tag + "#" + CSS.escape(id));
        break;
      }
      let index = 1;
      for (let peer = previous(current); peer && siblings > 0; peer = previous(peer)) {
        siblings--;
        if (localName(peer) === tag) index++;
      }
      if (!siblings) { parts.unshift(tag); break; }
      let repeated = index > 1;
      for (let peer = following(current); !repeated && peer && siblings > 0; peer = following(peer)) {
        siblings--;
        repeated = localName(peer) === tag;
      }
      parts.unshift(repeated ? tag + ":nth-of-type(" + index + ")" : tag);
    }
    return parts.join(" > ");
  };
  let selector = pathWithin(this);
  let root = rootOf(this);
  for (let hops = 0; root instanceof ShadowRoot && hops < 4; hops++) {
    selector = pathWithin(root.host) + " >>> " + selector;
    root = rootOf(root.host);
  }
  const secret = /(^|\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\s|$)/i;
  const isSecret = node => {
    const autocomplete = attr(node, "autocomplete") || "";
    return /^(password|hidden)$/i.test(attr(node, "type") || "") || autocomplete.length > 2048 || secret.test(autocomplete);
  };
  const control = Element.prototype.closest.call(this, "select,textarea");
  const protectedSelection = control && isSecret(control);
  const tagName = localName(this).slice(0, 65);
  const role = (attr(this, "role") || (tagName === "button" ? "button" : tagName === "a" && attr(this, "href") !== null ? "link" : "")).slice(0, 64);
  let label = "";
  const omit = /^(script|template|style|noscript|base|link|meta|object|embed|applet|frame|frameset|plaintext|xmp|noembed|noframes)$/i;
  const empty = /^(area|br|col|hr|img|input|param|source|track|wbr)$/i;
  const escape = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const chunks = [];
  let remaining = limit;
  let truncated = false;
  let budget = 12000;
  const write = value => {
    if (value.length > remaining) truncated = true;
    const part = value.slice(0, remaining);
    chunks.push(part);
    remaining -= part.length;
  };
  const visit = (node, depth) => {
    if (--budget < 0 || depth > 128 || !remaining) { truncated = true; return; }
    if (type(node) === 3) {
      if (node.length > remaining) truncated = true;
      const text = node.substringData(0, remaining);
      if (label.length < 200) label += text.slice(0, 200 - label.length);
      write(escape(text));
      return;
    }
    if (type(node) !== 1) return;
    const tag = localName(node);
    if (!/^[a-z][a-z0-9-]{0,63}$/i.test(tag) || omit.test(tag)) return;
    const sensitive = protectedSelection || isSecret(node);
    write("<" + tag);
    const attrs = attributes(node);
    for (let index = 0; index < attrs.length; index++) {
      if (--budget < 0 || !remaining) { truncated = true; return; }
      const attribute = attrs[index];
      const key = attribute.name.toLowerCase();
      if (!/^[a-z_:][a-z0-9_:.-]{0,127}$/.test(key) || /^(on|data-|style$|srcdoc$|nonce$|srcset$|ping$|action$|formaction$|is$)/.test(key)) continue;
      if (sensitive && /^(label|aria-label|aria-valuetext|aria-valuenow|title|placeholder)$/.test(key)) continue;
      let value = attribute.value;
      if (key === "value" && sensitive) value = "[redacted]";
      if (/^(href|src|xlink:href|poster|background|cite|longdesc|usemap|manifest|profile)$/.test(key)) {
        if (value.length > 2048 || /[\u0000-\u001f]/.test(value)) continue;
        try {
          const url = new URL(value, "https://example.invalid/");
          if (!/^https?:$/.test(url.protocol) || url.username || url.password) continue;
          value = value.split(/[?#]/, 1)[0];
        } catch { continue; }
      }
      if (value.length > 2048) value = value.slice(0, 2048) + "…";
      write(" " + attribute.name + '="' + escape(value).replaceAll('"', "&quot;") + '"');
    }
    write(">");
    if (empty.test(tag)) return;
    if (protectedSelection || sensitive && /^(textarea|select)$/i.test(tag)) write("[redacted]");
    else if (!/^iframe$/i.test(tag)) {
      for (let child = first(node); child; child = next(child)) {
        visit(child, depth + 1);
        if (truncated) return;
      }
    }
    write("</" + tag + ">");
  };
  visit(this, 0);
  const html = chunks.join("");
  const doc = getter(Node.prototype, "ownerDocument")(this);
  const frameUrl = getter(Document.prototype, "defaultView")(doc) !== window.top ? getter(Document.prototype, "URL")(doc).slice(0, 2048) : undefined;
  const name = !protectedSelection && !isSecret(this) && role ? (attr(this, "aria-label") || label).slice(0, 200) : undefined;
  return { tagName, selector: selector.slice(0, 2048), role, name, html, length: html.length + Number(truncated), frameUrl };
}`;

export const SERIALIZE_PICKED_ELEMENT = `function () {
  const element = (${OWNING_ELEMENT}).call(this);
  return element && (${SERIALIZE}).call(element);
}`;

export function serializeAtPoint(point: { x: number; y: number }): string {
  return `(() => {
    if (window !== window.top || window.visualViewport.scale !== 1) return null;
    const element = document.elementFromPoint(${JSON.stringify(point.x)}, ${JSON.stringify(point.y)});
    if (!element || !/^(a|button|input|select|option|textarea|img|label|li|ul|ol|table|td|th)$/.test(element.localName)) return null;
    return (${SERIALIZE}).call(element);
  })()`;
}
