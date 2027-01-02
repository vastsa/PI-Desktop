/**
 * Zero-dependency YAML subset parser for DeepSeek Harness config files
 * (`cordis.patch.yml`, `settings.yaml`, `.credentials.yaml`).
 *
 * Supports block mappings, block sequences (including `- key: value` objects
 * and zero-indent sequences under mapping keys), flow arrays/objects, quoted
 * and unquoted scalars, comments, and Cordis `!!js` tags. `!!js` expressions
 * are NEVER executed; callers can statically resolve simple `process.env.*`
 * references with `resolveYamlJsExpression`.
 */

export interface YamlJsExpression {
  readonly __yamlTag: "js";
  readonly expression: string;
}

export type YamlJsResolution =
  | {
      ok: true;
      value: string;
      missingVars: string[];
    }
  | {
      ok: false;
      unsupported: true;
    };

export function isYamlJsExpression(value: unknown): value is YamlJsExpression {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).__yamlTag === "js" &&
    typeof (value as Record<string, unknown>).expression === "string"
  );
}

const ENV_REF_RE =
  /^process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\])$/;

function extractEnvVarName(expr: string): string | null {
  const match = ENV_REF_RE.exec(expr.trim());
  if (!match) return null;
  return match[1] ?? match[2] ?? null;
}

/**
 * Statically resolve a safe subset of Cordis `!!js` expressions without
 * evaluating JavaScript:
 * - `process.env.VAR` / `process.env["VAR"]` / `process.env['VAR']`
 * - Template literals whose `${...}` interpolations are exclusively simple
 *   `process.env.*` references (e.g. `` `Bearer ${process.env.TOKEN}` ``)
 * - Plain quoted string literals (`'...'` / `"..."`)
 *
 * Any other expression returns `{ ok: false, unsupported: true }`.
 */
export function resolveYamlJsExpression(
  expression: string,
  env: Record<string, string | undefined> = {},
): YamlJsResolution {
  const trimmed = expression.trim();
  if (!trimmed) return { ok: false, unsupported: true };

  const directVar = extractEnvVarName(trimmed);
  if (directVar) {
    const val = env[directVar];
    if (val === undefined) {
      return { ok: true, value: "", missingVars: [directVar] };
    }
    return { ok: true, value: val, missingVars: [] };
  }

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const unquoted = parseQuotedScalar(trimmed);
    if (unquoted !== null) {
      return { ok: true, value: unquoted, missingVars: [] };
    }
    return { ok: false, unsupported: true };
  }

  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    const missingVars: string[] = [];
    let out = "";
    let i = 0;
    while (i < inner.length) {
      const ch = inner[i];
      if (ch === "\\") {
        const next = inner[i + 1];
        if (next === undefined) return { ok: false, unsupported: true };
        const escapes: Record<string, string> = {
          n: "\n",
          r: "\r",
          t: "\t",
          "\\": "\\",
          "`": "`",
          $: "$",
        };
        out += escapes[next] ?? next;
        i += 2;
        continue;
      }
      if (ch === "$" && inner[i + 1] === "{") {
        const close = inner.indexOf("}", i + 2);
        if (close === -1) return { ok: false, unsupported: true };
        const expr = inner.slice(i + 2, close);
        const varName = extractEnvVarName(expr);
        if (!varName) return { ok: false, unsupported: true };
        const val = env[varName];
        if (val === undefined) {
          if (!missingVars.includes(varName)) missingVars.push(varName);
        } else {
          out += val;
        }
        i = close + 1;
        continue;
      }
      if (ch === "`") {
        // Unescaped backtick inside template literal is invalid.
        return { ok: false, unsupported: true };
      }
      out += ch;
      i += 1;
    }
    return { ok: true, value: out, missingVars };
  }

  return { ok: false, unsupported: true };
}

interface YamlLine {
  indent: number;
  text: string;
  raw: string;
}

/**
 * Parse a YAML document into plain JS values (with `YamlJsExpression` objects
 * for `!!js` tagged scalars). Returns `null` for empty documents.
 */
export function parseYamlSubset(source: string): unknown {
  const stripped = source.replace(/^\uFEFF/, "");
  const lines = preprocessLines(stripped);
  if (lines.length === 0) return null;
  const state = { index: 0 };
  return parseBlock(lines, state, lines[0].indent);
}

function preprocessLines(text: string): YamlLine[] {
  const rawLines = text.split(/\r?\n/);
  const out: YamlLine[] = [];
  for (const rawLine of rawLines) {
    const withoutComment = stripYamlComment(rawLine);
    const trimmedRight = withoutComment.replace(/\s+$/, "");
    if (!trimmedRight.trim()) continue;
    // Skip document start/end markers (`---` / `...`) at column 0.
    if (/^(?:---|\.\.\.)\s*$/.test(trimmedRight)) continue;
    let indent = 0;
    while (indent < trimmedRight.length && trimmedRight[indent] === " ") {
      indent += 1;
    }
    if (trimmedRight[indent] === "\t") {
      throw new Error("tabs are not supported for YAML indentation");
    }
    out.push({
      indent,
      text: trimmedRight.slice(indent),
      raw: rawLine,
    });
  }
  return out;
}

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function isSequenceItem(text: string): boolean {
  return text === "-" || text.startsWith("- ");
}

function parseBlock(
  lines: YamlLine[],
  state: { index: number },
  minIndent: number,
): unknown {
  if (state.index >= lines.length) return null;
  const line = lines[state.index];
  if (line.indent < minIndent) return null;
  if (isSequenceItem(line.text)) {
    return parseSequence(lines, state, line.indent);
  }
  if (findMappingColon(line.text) !== -1) {
    return parseMapping(lines, state, line.indent);
  }
  state.index += 1;
  return parseInlineValue(line.text);
}

function parseSequence(
  lines: YamlLine[],
  state: { index: number },
  seqIndent: number,
): unknown[] {
  const result: unknown[] = [];
  while (state.index < lines.length) {
    const line = lines[state.index];
    if (line.indent !== seqIndent || !isSequenceItem(line.text)) break;
    state.index += 1;
    const rest = line.text === "-" ? "" : line.text.slice(2).trimStart();
    const contentIndent = seqIndent + 2;

    if (!rest) {
      if (state.index < lines.length && lines[state.index].indent > seqIndent) {
        result.push(parseBlock(lines, state, lines[state.index].indent));
      } else {
        result.push(null);
      }
      continue;
    }

    if (isSequenceItem(rest)) {
      // Inline nested sequence: `- - item`
      const synthetic: YamlLine = {
        indent: contentIndent,
        text: rest,
        raw: line.raw,
      };
      lines.splice(state.index, 0, synthetic);
      result.push(parseSequence(lines, state, contentIndent));
      continue;
    }

    const colonIdx = findMappingColon(rest);
    if (colonIdx !== -1 && !rest.startsWith("{") && !rest.startsWith("[")) {
      const obj: Record<string, unknown> = {};
      assignMappingEntry(obj, rest, colonIdx, contentIndent, lines, state);
      if (state.index < lines.length && lines[state.index].indent >= contentIndent) {
        const entryIndent = lines[state.index].indent;
        if (!isSequenceItem(lines[state.index].text)) {
          parseMappingInto(obj, lines, state, entryIndent);
        }
      }
      result.push(obj);
      continue;
    }

    result.push(parseInlineValue(rest));
  }
  return result;
}

function parseMapping(
  lines: YamlLine[],
  state: { index: number },
  mapIndent: number,
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  parseMappingInto(obj, lines, state, mapIndent);
  return obj;
}

function parseMappingInto(
  obj: Record<string, unknown>,
  lines: YamlLine[],
  state: { index: number },
  mapIndent: number,
): void {
  while (state.index < lines.length) {
    const line = lines[state.index];
    if (line.indent !== mapIndent) break;
    if (isSequenceItem(line.text)) break;
    const colonIdx = findMappingColon(line.text);
    if (colonIdx === -1) break;
    state.index += 1;
    assignMappingEntry(obj, line.text, colonIdx, mapIndent, lines, state);
  }
}

function assignMappingEntry(
  obj: Record<string, unknown>,
  text: string,
  colonIdx: number,
  keyIndent: number,
  lines: YamlLine[],
  state: { index: number },
): void {
  const rawKey = text.slice(0, colonIdx).trim();
  const key = parseMappingKey(rawKey);
  const rawVal = text.slice(colonIdx + 1).trim();

  if (rawVal === "|" || rawVal === "|-" || rawVal === ">" || rawVal === ">-") {
    const folded = rawVal.startsWith(">");
    const blockLines: string[] = [];
    let baseIndent: number | null = null;
    while (state.index < lines.length && lines[state.index].indent > keyIndent) {
      const next = lines[state.index];
      if (baseIndent === null) baseIndent = next.indent;
      const prefix = " ".repeat(Math.max(0, next.indent - baseIndent));
      blockLines.push(prefix + next.text);
      state.index += 1;
    }
    obj[key] = blockLines.join(folded ? " " : "\n");
    return;
  }

  if (rawVal) {
    obj[key] = parseInlineValue(rawVal);
    return;
  }

  if (state.index < lines.length) {
    const next = lines[state.index];
    if (next.indent > keyIndent) {
      obj[key] = parseBlock(lines, state, next.indent);
      return;
    }
    if (next.indent === keyIndent && isSequenceItem(next.text)) {
      obj[key] = parseSequence(lines, state, next.indent);
      return;
    }
  }
  obj[key] = null;
}

function parseMappingKey(rawKey: string): string {
  if (
    (rawKey.startsWith('"') && rawKey.endsWith('"')) ||
    (rawKey.startsWith("'") && rawKey.endsWith("'"))
  ) {
    return parseQuotedScalar(rawKey) ?? rawKey;
  }
  return rawKey;
}

function findMappingColon(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "[" || ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === ":" && depth === 0) {
      const next = text[i + 1];
      if (next === undefined || /\s/.test(next)) return i;
    }
  }
  return -1;
}

function parseInlineValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("!!js")) {
    const after = trimmed.slice(4);
    if (after === "" || /^\s/.test(after)) {
      const body = after.trim();
      const expr =
        (body.startsWith("'") && body.endsWith("'")) ||
        (body.startsWith('"') && body.endsWith('"'))
          ? (parseQuotedScalar(body) ?? body)
          : body;
      return { __yamlTag: "js", expression: expr } satisfies YamlJsExpression;
    }
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return parseFlowSequence(trimmed.slice(1, -1));
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return parseFlowMapping(trimmed.slice(1, -1));
  }

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const parsed = parseQuotedScalar(trimmed);
    if (parsed !== null) return parsed;
  }

  if (trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

function parseFlowSequence(inner: string): unknown[] {
  const trimmed = inner.trim();
  if (!trimmed) return [];
  return splitFlowTopLevel(trimmed).map((chunk) => parseInlineValue(chunk));
}

function parseFlowMapping(inner: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const trimmed = inner.trim();
  if (!trimmed) return out;
  for (const part of splitFlowTopLevel(trimmed)) {
    const chunk = part.trim();
    if (!chunk) continue;
    const colon = findMappingColon(chunk);
    if (colon === -1) continue;
    const key = parseMappingKey(chunk.slice(0, colon).trim());
    out[key] = parseInlineValue(chunk.slice(colon + 1));
  }
  return out;
}

function splitFlowTopLevel(text: string): string[] {
  const parts: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "[" || ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  const tail = text.slice(start);
  if (tail.trim()) parts.push(tail);
  return parts;
}

function parseQuotedScalar(text: string): string | null {
  if (text.length < 2) return null;
  const quote = text[0];
  if (quote === "'") {
    if (!text.endsWith("'")) return null;
    let out = "";
    for (let i = 1; i < text.length - 1; i += 1) {
      if (text[i] === "'" && text[i + 1] === "'") {
        out += "'";
        i += 1;
      } else if (text[i] === "'") {
        return null;
      } else {
        out += text[i];
      }
    }
    return out;
  }
  if (quote === '"') {
    if (!text.endsWith('"')) return null;
    let out = "";
    for (let i = 1; i < text.length - 1; i += 1) {
      const ch = text[i];
      if (ch === "\\") {
        const next = text[i + 1];
        if (next === undefined || i + 1 >= text.length - 1) return null;
        const map: Record<string, string> = {
          n: "\n",
          r: "\r",
          t: "\t",
          '"': '"',
          "\\": "\\",
          "/": "/",
        };
        out += map[next] ?? next;
        i += 1;
        continue;
      }
      if (ch === '"') return null;
      out += ch;
    }
    return out;
  }
  return null;
}

export interface CordisPatchPluginRow {
  id?: string;
  name?: string;
  config?: Record<string, unknown>;
  disabled?: boolean;
}

/**
 * Extract effective plugin rows from a parsed `cordis.patch.yml` document.
 * Applies operations strictly in sequence (`insert`, `update`, `replace`,
 * `patch`, `plugins`, `disable`, `enable`, `remove`/`delete`) so later
 * updates, re-enables, or re-insertions override earlier entries accurately.
 */
export function extractCordisPatchPlugins(doc: unknown): CordisPatchPluginRow[] {
  const byId = new Map<string, CordisPatchPluginRow>();
  const anonymous: CordisPatchPluginRow[] = [];

  const parseEntry = (raw: unknown): CordisPatchPluginRow | null => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : undefined;
    const config =
      rec.config && typeof rec.config === "object" && !Array.isArray(rec.config)
        ? (rec.config as Record<string, unknown>)
        : undefined;
    let disabled: boolean | undefined;
    if (typeof rec.disabled === "boolean") {
      disabled = rec.disabled;
    } else if (typeof rec.enabled === "boolean") {
      disabled = !rec.enabled;
    }
    if (!id && !name && !config) return null;
    return { id, name, config, disabled };
  };

  const applyEntry = (raw: unknown, mode: "merge" | "replace") => {
    const entry = parseEntry(raw);
    if (!entry) return;
    if (!entry.id) {
      anonymous.push(entry);
      return;
    }
    const prev = byId.get(entry.id);
    if (!prev) {
      byId.set(entry.id, entry);
      return;
    }
    const nextConfig =
      mode === "replace"
        ? (entry.config ?? prev.config)
        : entry.config
          ? { ...(prev.config ?? {}), ...entry.config }
          : prev.config;
    byId.set(entry.id, {
      id: entry.id,
      name: entry.name ?? prev.name,
      config: nextConfig,
      disabled: entry.disabled !== undefined ? entry.disabled : prev.disabled,
    });
  };

  const applyMany = (value: unknown, mode: "merge" | "replace") => {
    if (Array.isArray(value)) {
      for (const item of value) applyEntry(item, mode);
    } else if (value && typeof value === "object") {
      applyEntry(value, mode);
    }
  };

  const extractIds = (value: unknown): string[] => {
    const ids: string[] = [];
    if (typeof value === "string" && value.trim()) {
      ids.push(value.trim());
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim()) {
          ids.push(item.trim());
        } else if (item && typeof item === "object" && !Array.isArray(item)) {
          const id = (item as Record<string, unknown>).id;
          if (typeof id === "string" && id.trim()) ids.push(id.trim());
        }
      }
    }
    return ids;
  };

  const processOp = (node: unknown) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return;
    const rec = node as Record<string, unknown>;
    let matchedOp = false;
    for (const [opKey, opVal] of Object.entries(rec)) {
      if (opKey === "insert" || opKey === "update" || opKey === "patch" || opKey === "plugins") {
        matchedOp = true;
        applyMany(opVal, "merge");
      } else if (opKey === "replace") {
        matchedOp = true;
        applyMany(opVal, "replace");
      } else if (opKey === "remove" || opKey === "delete") {
        matchedOp = true;
        for (const id of extractIds(opVal)) {
          byId.delete(id);
        }
      } else if (opKey === "disable") {
        matchedOp = true;
        for (const id of extractIds(opVal)) {
          const existing = byId.get(id);
          if (existing) byId.set(id, { ...existing, disabled: true });
        }
      } else if (opKey === "enable") {
        matchedOp = true;
        for (const id of extractIds(opVal)) {
          const existing = byId.get(id);
          if (existing) byId.set(id, { ...existing, disabled: false });
        }
      }
    }
    if (!matchedOp && (typeof rec.name === "string" || typeof rec.id === "string")) {
      applyEntry(rec, "merge");
    }
  };

  if (Array.isArray(doc)) {
    for (const item of doc) processOp(item);
  } else if (doc && typeof doc === "object") {
    processOp(doc);
  }

  return [...byId.values(), ...anonymous];
}
