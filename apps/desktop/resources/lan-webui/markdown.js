// LAN WebUI safe Markdown: full GFM + LaTeX math (KaTeX MathML) + <details> +
// footnotes + task lists + safe inline HTML + lightweight syntax highlighting.
// Plain DOM only: raw HTML outside the strict inline allowlist stays text,
// external images stay placeholders (no remote fetches), and only http(s)/mailto
// links become anchors. Regexes avoid lookbehind for older Safari.
"use strict";

(() => {
  const { el, icon } = window.LanKit;

  // A backtick fence's info string may not contain backticks (GFM).
  const FENCE = /^ {0,3}(?:(`{3,})([^`]*)|(~{3,})(.*))$/;
  const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
  const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
  const QUOTE = /^ {0,3}>\s?(.*)$/;
  const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
  const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
  const MATH_OPEN_DOLLAR = /^ {0,3}\$\$(.*)$/;
  const MATH_OPEN_BRACKET = /^ {0,3}\\\[(.*)$/;
  const DETAILS_OPEN = /^ {0,3}<details(\s[^>]*)?>\s*(.*)$/i;
  const DETAILS_CLOSE = /^ {0,3}<\/details>\s*$/i;
  const FOOTNOTE_DEF = /^ {0,3}\[\^([^\]\s]+)\]:\s*(.*)$/;

  const INLINE_SOURCE = [
    /(?<ticks>`+)(?<code>[^`]|[^`][\s\S]*?[^`])\k<ticks>(?!`)/.source,
    /\\\((?<mathParen>[\s\S]*?)\\\)/.source,
    /\$\$(?<mathDouble>[^\n]+?)\$\$/.source,
    /\$(?<mathSingle>[^\s$](?:[^$\n]*?[^\s$])?)\$(?!\d)/.source,
    /<(?<autoUrl>https?:\/\/[^\s<>]+)>/.source,
    /<(?<autoEmail>[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>/.source,
    /<img\b(?<imgAttrs>[^>]*?)\/?>/.source,
    /(?<brTag><br\s*\/?>)/.source,
    /<(?<htmlTag>sup|sub|kbd|mark|u|b|strong|i|em|s|del|code)\b[^>]*>(?<htmlBody>[\s\S]*?)<\/\k<htmlTag>>/.source,
    /!\[(?<imgAlt>[^\]]*)\]\((?<imgSrc>(?:[^()]|\([^()]*\))*)\)/.source,
    /\[\^(?<fnId>[^\]\s]+)\]/.source,
    /\[(?<linkText>[^\]]+)\]\(\s*<?(?<linkHref>(?:[^\s()<>]|\([^\s()<>]*\))+)>?(?:\s+(?:"(?<linkTitleD>[^"]*)"|'(?<linkTitleS>[^']*)'))?\s*\)/.source,
    /\*\*(?=\S)(?<strongStar>[\s\S]*?\S)\*\*/.source,
    /__(?=\S)(?<strongUnder>[\s\S]*?\S)__/.source,
    /~~(?=\S)(?<strike>[\s\S]*?\S)~~/.source,
    /\*(?=[^\s*])(?<em>[\s\S]*?[^\s*])\*/.source,
    /(?<bareUrl>https?:\/\/[^\s<>]*[^\s<>.,;:!?'")\]}*_~，。；：！？、）】》])/.source,
    /\\(?<escaped>[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/.source,
  ].join("|");
  const MAX_DEPTH = 4;

  const leading = (line) => line.length - line.trimStart().length;
  const text = (value) => document.createTextNode(value);

  function safeHref(href) {
    try {
      const url = new URL(href);
      return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:" ? url.href : null;
    } catch {
      return null;
    }
  }

  function cleanImageSrc(raw) {
    const trimmed = String(raw || "").trim().replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").trim();
    return trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1).trim() : trimmed;
  }

  function readAttr(attrs, name) {
    const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(attrs);
    return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : "";
  }

  function renderMathNode(tex, displayMode) {
    const clean = String(tex || "").trim();
    const math = window.LanRacp?.renderMath?.(clean, displayMode);
    if (math) {
      return el(displayMode ? "div" : "span", { class: displayMode ? "md-math-block" : "md-math-inline" }, math);
    }
    return el(displayMode ? "pre" : "code", { class: displayMode ? "md-math-fallback block" : "md-math-fallback", text: clean });
  }

  function renderImageNode(altText, rawSrc, options) {
    const alt = altText || options.labels.image;
    const src = cleanImageSrc(rawSrc);
    const placeholder = () => el("span", { class: "md-image" }, [icon("image", "xs"), el("span", { text: alt })]);
    const media = options.media;
    if (media?.canResolve?.(src)) {
      const renderImg = (url) => el("button", {
        type: "button",
        class: "md-image-btn",
        "aria-label": alt,
        onclick: () => media.preview(alt, url),
      }, el("img", { class: "md-image-img", src: url, alt, loading: "lazy", decoding: "async" }));
      const cached = media.peek(src);
      if (cached) return renderImg(cached);
      const slot = placeholder();
      void media.load(src).then((url) => {
        if (!slot.isConnected || !url) return;
        slot.replaceWith(renderImg(url));
      });
      return slot;
    }
    return placeholder();
  }

  // ---------- lightweight syntax highlighting ----------
  const KEYWORDS = new Set([
    "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
    "default", "def", "defer", "del", "delete", "do", "elif", "else", "enum", "export", "extends",
    "false", "finally", "fn", "for", "from", "func", "function", "go", "if", "impl", "import",
    "in", "instanceof", "interface", "is", "lambda", "let", "loop", "match", "mod", "mut", "new",
    "nil", "none", "None", "not", "null", "or", "package", "pass", "private", "protected", "pub",
    "public", "raise", "readonly", "return", "self", "Self", "static", "struct", "super", "switch",
    "this", "throw", "trait", "true", "True", "False", "try", "type", "typeof", "undefined",
    "unsafe", "use", "var", "void", "where", "while", "with", "yield", "SELECT", "FROM", "WHERE",
    "INSERT", "INTO", "UPDATE", "DELETE", "CREATE", "TABLE", "INDEX", "JOIN", "LEFT", "RIGHT",
    "INNER", "OUTER", "ON", "GROUP", "BY", "ORDER", "LIMIT", "AND", "OR", "NOT", "AS", "NULL",
  ]);
  const SHELL_LANGS = new Set(["sh", "bash", "zsh", "shell"]);
  const PY_LANGS = new Set(["py", "python", "ruby", "rb", "yaml", "yml", "toml"]);
  const DIFF_LANGS = new Set(["diff", "patch"]);
  const JSON_LANGS = new Set(["json", "jsonc", "json5"]);
  const HIGHLIGHT_LIMIT = 24_000;

  function highlightLine(codeNode, line, lang) {
    if (DIFF_LANGS.has(lang)) {
      const cls = line.startsWith("+++") || line.startsWith("---") ? "tok-meta"
        : line.startsWith("@@") ? "tok-hunk"
          : line.startsWith("+") ? "tok-add"
            : line.startsWith("-") ? "tok-del" : "";
      codeNode.append(cls ? el("span", { class: cls, text: line }) : text(line));
      return;
    }
    const hashComment = SHELL_LANGS.has(lang) || PY_LANGS.has(lang);
    const jsonOnly = JSON_LANGS.has(lang);
    const re = hashComment
      ? /(#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(0x[0-9a-fA-F_]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b|\b([A-Za-z_][A-Za-z0-9_]*)\b/g
      : jsonOnly
        ? /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g
        : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(0x[0-9a-fA-F_]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b|\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
    let last = 0;
    let match;
    while ((match = re.exec(line))) {
      if (match.index > last) codeNode.append(text(line.slice(last, match.index)));
      last = re.lastIndex;
      if (jsonOnly) {
        if (match[1] !== undefined) {
          codeNode.append(el("span", { class: match[2] ? "tok-prop" : "tok-str", text: match[1] }));
          if (match[2]) codeNode.append(text(match[2]));
        } else if (match[3] !== undefined) {
          codeNode.append(el("span", { class: "tok-kw", text: match[3] }));
        } else if (match[4] !== undefined) {
          codeNode.append(el("span", { class: "tok-num", text: match[4] }));
        }
        continue;
      }
      if (match[1] !== undefined) {
        codeNode.append(el("span", { class: "tok-com", text: match[1] }));
      } else if (match[2] !== undefined) {
        codeNode.append(el("span", { class: "tok-str", text: match[2] }));
      } else if (match[3] !== undefined) {
        codeNode.append(el("span", { class: "tok-num", text: match[3] }));
      } else if (match[4] !== undefined) {
        const word = match[4];
        if (KEYWORDS.has(word)) {
          codeNode.append(el("span", { class: "tok-kw", text: word }));
        } else if (line[re.lastIndex] === "(") {
          codeNode.append(el("span", { class: "tok-fn", text: word }));
        } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
          codeNode.append(el("span", { class: "tok-type", text: word }));
        } else {
          codeNode.append(text(word));
        }
      }
    }
    if (last < line.length) codeNode.append(text(line.slice(last)));
  }

  function renderCodeContent(code, lang) {
    const node = el("code");
    if (!lang || code.length > HIGHLIGHT_LIMIT || lang === "text" || lang === "txt" || lang === "plain") {
      node.textContent = code;
      return node;
    }
    const lines = code.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      highlightLine(node, lines[i], lang);
      if (i < lines.length - 1) node.append(text("\n"));
    }
    return node;
  }

  function inline(source, options, depth = 0) {
    if (depth > MAX_DEPTH) return [text(source)];
    const out = [];
    const pattern = new RegExp(INLINE_SOURCE, "gi");
    let last = 0;
    let match;
    while ((match = pattern.exec(source))) {
      if (match.index > last) out.push(text(source.slice(last, match.index)));
      last = pattern.lastIndex;
      const g = match.groups || {};
      const nested = (value) => inline(value, options, depth + 1);
      if (g.code !== undefined) {
        const code = g.code;
        out.push(el("code", { text: code.length > 2 && code.startsWith(" ") && code.endsWith(" ") ? code.slice(1, -1) : code }));
      } else if (g.mathParen !== undefined || g.mathDouble !== undefined || g.mathSingle !== undefined) {
        out.push(renderMathNode(g.mathParen ?? g.mathDouble ?? g.mathSingle, false));
      } else if (g.autoUrl !== undefined) {
        const href = safeHref(g.autoUrl);
        out.push(href ? el("a", { href, target: "_blank", rel: "noopener noreferrer", text: g.autoUrl }) : text(g.autoUrl));
      } else if (g.autoEmail !== undefined) {
        out.push(el("a", { href: `mailto:${g.autoEmail}`, text: g.autoEmail }));
      } else if (g.imgAttrs !== undefined) {
        const src = readAttr(g.imgAttrs, "src");
        const alt = readAttr(g.imgAttrs, "alt");
        if (src) out.push(renderImageNode(alt, src, options));
      } else if (g.brTag !== undefined) {
        out.push(el("br"));
      } else if (g.htmlTag !== undefined) {
        const tag = g.htmlTag.toLowerCase();
        const body = g.htmlBody ?? "";
        if (tag === "kbd") out.push(el("kbd", { text: body }));
        else if (tag === "code") out.push(el("code", { text: body }));
        else if (tag === "sup") out.push(el("sup", {}, nested(body)));
        else if (tag === "sub") out.push(el("sub", {}, nested(body)));
        else if (tag === "mark") out.push(el("mark", {}, nested(body)));
        else if (tag === "u") out.push(el("u", {}, nested(body)));
        else if (tag === "b" || tag === "strong") out.push(el("strong", {}, nested(body)));
        else if (tag === "i" || tag === "em") out.push(el("em", {}, nested(body)));
        else out.push(el("del", {}, nested(body)));
      } else if (g.imgSrc !== undefined) {
        out.push(renderImageNode(g.imgAlt, g.imgSrc, options));
      } else if (g.fnId !== undefined) {
        out.push(el("sup", { class: "md-fn-ref", text: g.fnId }));
      } else if (g.linkText !== undefined) {
        const href = safeHref(g.linkHref);
        const title = g.linkTitleD ?? g.linkTitleS;
        out.push(href
          ? el("a", { href, target: "_blank", rel: "noopener noreferrer", ...(title ? { title } : {}) }, nested(g.linkText))
          : el("span", {}, nested(g.linkText)));
      } else if (g.strongStar !== undefined || g.strongUnder !== undefined) {
        out.push(el("strong", {}, nested(g.strongStar ?? g.strongUnder)));
      } else if (g.strike !== undefined) {
        out.push(el("del", {}, nested(g.strike)));
      } else if (g.em !== undefined) {
        out.push(el("em", {}, nested(g.em)));
      } else if (g.bareUrl !== undefined) {
        const href = safeHref(g.bareUrl);
        out.push(href ? el("a", { href, target: "_blank", rel: "noopener noreferrer", text: g.bareUrl }) : text(g.bareUrl));
      } else if (g.escaped !== undefined) {
        out.push(text(g.escaped));
      }
    }
    if (last < source.length) out.push(text(source.slice(last)));
    return out;
  }

  function isTable(lines, index) {
    return lines[index].includes("|") && index + 1 < lines.length && lines[index + 1].includes("-") && TABLE_SEP.test(lines[index + 1]);
  }

  function startsBlock(lines, index) {
    const line = lines[index];
    return (
      FENCE.test(line) ||
      HEADING.test(line) ||
      RULE.test(line) ||
      QUOTE.test(line) ||
      ITEM.test(line) ||
      MATH_OPEN_DOLLAR.test(line) ||
      MATH_OPEN_BRACKET.test(line) ||
      DETAILS_OPEN.test(line) ||
      FOOTNOTE_DEF.test(line) ||
      isTable(lines, index)
    );
  }

  function paragraph(lines, options) {
    const node = el("p");
    lines.forEach((line, index) => {
      const hard = / {2,}$|\\$/.test(line);
      node.append(...inline(line.replace(/\\$/, "").trim(), options));
      if (index < lines.length - 1) node.append(hard ? el("br") : text("\n"));
    });
    return node;
  }

  function codeBlock(code, lang, options) {
    const normalized = lang.toLowerCase();
    return el("div", { class: "code-block" }, [
      el("div", { class: "code-head" }, [
        el("span", { class: "code-lang", text: normalized }),
        el("button", {
          type: "button",
          class: "icon-btn code-copy",
          "aria-label": options.labels.copyCode,
          onclick: (event) => options.onCopy(code, event.currentTarget),
        }, icon("copy", "sm")),
      ]),
      el("pre", {}, renderCodeContent(code, normalized)),
    ]);
  }

  function readMathBlock(lines, start, parent, style) {
    const openRe = style === "dollar" ? MATH_OPEN_DOLLAR : MATH_OPEN_BRACKET;
    const closeToken = style === "dollar" ? "$$" : "\\]";
    const firstTail = openRe.exec(lines[start])[1];
    const sameLineClose = firstTail.lastIndexOf(closeToken);
    if (sameLineClose >= 0 && !firstTail.slice(sameLineClose + closeToken.length).trim()) {
      parent.append(renderMathNode(firstTail.slice(0, sameLineClose), true));
      return start + 1;
    }
    const body = [];
    if (firstTail.trim()) body.push(firstTail);
    let end = start + 1;
    while (end < lines.length) {
      const line = lines[end];
      const closeAt = line.lastIndexOf(closeToken);
      if (closeAt >= 0 && !line.slice(closeAt + closeToken.length).trim()) {
        const before = line.slice(0, closeAt);
        if (before.trim()) body.push(before);
        end += 1;
        break;
      }
      body.push(line);
      end += 1;
    }
    parent.append(renderMathNode(body.join("\n"), true));
    return end;
  }

  function readDetailsBlock(lines, start, parent, options) {
    const match = DETAILS_OPEN.exec(lines[start]);
    const open = /\bopen\b/i.test(match[1] || "");
    const rest = match[2] || "";
    const summaryRe = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i;
    let summaryText = "";
    const bodyLines = [];
    let end = start + 1;

    const inlineSummary = summaryRe.exec(rest);
    if (inlineSummary) {
      summaryText = inlineSummary[1].trim();
      const after = rest.slice(inlineSummary.index + inlineSummary[0].length);
      const inlineClose = /<\/details>/i.exec(after);
      if (inlineClose) {
        const inner = after.slice(0, inlineClose.index).trim();
        if (inner) bodyLines.push(inner);
        end = start + 1;
      } else {
        if (after.trim()) bodyLines.push(after);
        end = readDetailsBody(lines, start + 1, bodyLines, summaryRe, (found) => { if (!summaryText) summaryText = found; });
      }
    } else {
      if (rest.trim()) bodyLines.push(rest);
      end = readDetailsBody(lines, start + 1, bodyLines, summaryRe, (found) => { if (!summaryText) summaryText = found; });
    }

    const body = el("div", { class: "md-details-body" });
    blocks(bodyLines, body, options, false);
    const details = el("details", { class: "md-details", open }, [
      el("summary", { class: "md-details-summary" }, [
        icon("chevron", "xs"),
        el("span", {}, inline(summaryText || "Details", options)),
      ]),
      body,
    ]);
    parent.append(details);
    return end;
  }

  function readDetailsBody(lines, start, bodyLines, summaryRe, onSummary) {
    let depth = 1;
    let i = start;
    while (i < lines.length && depth > 0) {
      const line = lines[i];
      if (DETAILS_OPEN.test(line)) depth += 1;
      if (DETAILS_CLOSE.test(line)) {
        depth -= 1;
        i += 1;
        if (depth === 0) break;
        bodyLines.push(line);
        continue;
      }
      if (depth === 1) {
        const sm = summaryRe.exec(line);
        if (sm) {
          onSummary(sm[1].trim());
          const trailing = line.slice(sm.index + sm[0].length).trim();
          if (trailing) bodyLines.push(trailing);
          i += 1;
          continue;
        }
        const inlineClose = /<\/details>\s*$/i.exec(line);
        if (inlineClose) {
          const before = line.slice(0, inlineClose.index);
          if (before.trim()) bodyLines.push(before);
          i += 1;
          depth = 0;
          break;
        }
      }
      bodyLines.push(line);
      i += 1;
    }
    return i;
  }

  /** Split a table row on unescaped pipes outside code spans. */
  function cells(row) {
    const trimmed = row.trim().replace(/^\|/, "").replace(/\|$/, "");
    const out = [];
    let current = "";
    let ticks = false;
    for (let i = 0; i < trimmed.length; i += 1) {
      const char = trimmed[i];
      if (char === "\\" && trimmed[i + 1] === "|") {
        current += "|";
        i += 1;
      } else if (char === "`") {
        ticks = !ticks;
        current += char;
      } else if (char === "|" && !ticks) {
        out.push(current.trim());
        current = "";
      } else {
        current += char;
      }
    }
    out.push(current.trim());
    return out;
  }

  function table(lines, start, parent, options) {
    const head = cells(lines[start]);
    const align = cells(lines[start + 1]).map((cell) => (cell.endsWith(":") ? (cell.startsWith(":") ? "center" : "right") : ""));
    const body = el("tbody");
    let i = start + 2;
    while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
      const row = cells(lines[i]);
      body.append(el("tr", {}, head.map((_, column) => el("td", { class: align[column] ? `align-${align[column]}` : undefined }, inline(row[column] ?? "", options)))));
      i += 1;
    }
    parent.append(el("div", { class: "table-wrap" }, el("table", {}, [
      el("thead", {}, el("tr", {}, head.map((cell, column) => el("th", { class: align[column] ? `align-${align[column]}` : undefined }, inline(cell, options))))),
      body,
    ])));
    return i;
  }

  function list(lines, start, parent, options) {
    const first = ITEM.exec(lines[start]);
    const indent = first[1].length;
    const ordered = /\d/.test(first[2]);
    const node = el(ordered ? "ol" : "ul");
    if (ordered && Number.parseInt(first[2], 10) !== 1) node.setAttribute("start", String(Number.parseInt(first[2], 10)));
    const sameList = (line) => {
      const match = ITEM.exec(line);
      return Boolean(match) && match[1].length === indent && /\d/.test(match[2]) === ordered;
    };
    let hasTask = false;
    let i = start;
    while (i < lines.length && sameList(lines[i])) {
      const match = ITEM.exec(lines[i]);
      const contentIndent = match[1].length + match[2].length + 1;
      const task = !ordered ? /^\[([ xX])\]\s+(.*)$/.exec(match[3]) : null;
      const body = [task ? task[2] : match[3]];
      i += 1;
      while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) {
          if (i + 1 < lines.length && lines[i + 1].trim() && leading(lines[i + 1]) > indent) {
            body.push("");
            i += 1;
            continue;
          }
          break;
        }
        if (leading(line) > indent) {
          body.push(line.slice(Math.min(contentIndent, leading(line))));
          i += 1;
          continue;
        }
        if (startsBlock(lines, i)) break;
        body.push(line);
        i += 1;
      }
      if (task) {
        hasTask = true;
        const checked = task[1] !== " ";
        const content = el("div", { class: "md-task-body" });
        blocks(body, content, options, false);
        node.append(el("li", { class: checked ? "md-task-item done" : "md-task-item" }, [
          el("span", { class: checked ? "md-task-box checked" : "md-task-box", "aria-hidden": "true" }, checked ? icon("check", "xs") : null),
          content,
        ]));
      } else {
        const item = el("li");
        blocks(body, item, options, false);
        node.append(item);
      }
      let next = i;
      while (next < lines.length && !lines[next].trim()) next += 1;
      if (next < lines.length && sameList(lines[next])) i = next;
      else break;
    }
    if (hasTask) node.classList.add("md-task-list");
    parent.append(node);
    return i;
  }

  function blocks(lines, parent, options, collectFootnotes = true) {
    const footnotes = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }
      if (collectFootnotes) {
        const fn = FOOTNOTE_DEF.exec(line);
        if (fn) {
          const body = [fn[2]];
          i += 1;
          while (i < lines.length && (lines[i].startsWith("  ") || lines[i].startsWith("\t"))) {
            body.push(lines[i].replace(/^(?: {2,4}|\t)/, ""));
            i += 1;
          }
          footnotes.push({ id: fn[1], body });
          continue;
        }
      }
      const fence = FENCE.exec(line);
      if (fence) {
        const marker = fence[1] ?? fence[3];
        const lang = (fence[2] ?? fence[4]).trim().split(/\s+/)[0];
        const close = new RegExp(`^ {0,3}${marker[0] === "`" ? "`" : "~"}{${marker.length},}\\s*$`);
        const code = [];
        i += 1;
        while (i < lines.length && !close.test(lines[i])) code.push(lines[i++]);
        i += 1;
        parent.append(codeBlock(code.join("\n"), lang, options));
        continue;
      }
      if (MATH_OPEN_DOLLAR.test(line)) {
        i = readMathBlock(lines, i, parent, "dollar");
        continue;
      }
      if (MATH_OPEN_BRACKET.test(line)) {
        i = readMathBlock(lines, i, parent, "bracket");
        continue;
      }
      if (DETAILS_OPEN.test(line)) {
        i = readDetailsBlock(lines, i, parent, options);
        continue;
      }
      const heading = HEADING.exec(line);
      if (heading) {
        parent.append(el(`h${heading[1].length}`, {}, inline(heading[2], options)));
        i += 1;
        continue;
      }
      if (RULE.test(line)) {
        parent.append(el("hr"));
        i += 1;
        continue;
      }
      if (QUOTE.test(line)) {
        const inner = [];
        while (i < lines.length && lines[i].trim() && QUOTE.test(lines[i])) inner.push(QUOTE.exec(lines[i++])[1]);
        const quote = el("blockquote");
        blocks(inner, quote, options, false);
        parent.append(quote);
        continue;
      }
      if (ITEM.test(line)) {
        i = list(lines, i, parent, options);
        continue;
      }
      if (isTable(lines, i)) {
        i = table(lines, i, parent, options);
        continue;
      }
      const para = [line];
      i += 1;
      while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) para.push(lines[i++]);
      parent.append(paragraph(para, options));
    }
    if (footnotes.length) {
      const listNode = el("ol", { class: "md-footnotes" }, footnotes.map(({ id, body }) => {
        const bodyNode = el("div", { class: "md-footnote-body" });
        blocks(body, bodyNode, options, false);
        return el("li", { class: "md-footnote-item" }, [
          el("span", { class: "md-footnote-id", text: `[${id}]` }),
          bodyNode,
        ]);
      }));
      parent.append(listNode);
    }
  }

  /**
   * @param {string} source
   * @param {{ labels: { copyCode: string, image: string }, onCopy(text: string, button: HTMLElement): void, media?: object }} options
   */
  function render(source, options) {
    const fragment = document.createDocumentFragment();
    blocks(String(source).replace(/\r\n?/g, "\n").split("\n"), fragment, options, true);
    return fragment;
  }

  window.LanMarkdown = { render };
})();
