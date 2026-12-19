import { MAX_MODE_PROMPT_FIELDS, MODE_GUIDANCE, isComposedModeManifestVersion, isModePromptKey } from "@pi-desktop/shared";
import { Document, Scalar, isMap, isNode, isScalar, isSeq, parseDocument } from "yaml";

const BUILTIN_GUIDANCE = new Set<string>(MODE_GUIDANCE);
const REFERENCE_FIELDS = ["prompt", "guidance"] as const;

/** Change only the edited YAML nodes; reading missing references must not change the draft. */
export function openPromptEditor(source: string) {
  const original = parseDocument(source);
  const doc = original.clone();
  const stages = doc.get("stages", true);
  if (doc.errors.length || !isComposedModeManifestVersion(doc.get("version")) || !isMap(stages)) throw new Error("Invalid mode YAML");
  const keysOf = (value: unknown) => isMap(value) ? value.items.map(({ key }) => {
    if (!isScalar(key) || typeof key.value !== "string") throw new Error("Invalid field name");
    return key.value;
  }) : [];
  const stageIds = keysOf(stages);
  const promptPath = (stage: string) => ["stages", stage, "prompt"];
  for (const stage of stageIds) {
    const prompt = doc.getIn(promptPath(stage));
    if (typeof prompt !== "string" && !isSeq(prompt)) throw new Error("Invalid stage prompt");
  }
  const rawTable = doc.get("prompts", true);
  if (!doc.has("prompts") || (isScalar(rawTable) && rawTable.value === null && rawTable.source === "")) {
    doc.set("prompts", doc.createNode({})); // In-memory only until a declaration changes.
  }
  const table = doc.get("prompts", true);
  if (!isMap(table) || keysOf(table).some((key) => !isModePromptKey(key))) throw new Error("Invalid prompts map");
  // A map binds conditions to local names. In a legacy list, registered
  // guidance names and literal {when,text} rules are not local references.
  const references = () => stageIds.flatMap((stage) => REFERENCE_FIELDS.flatMap((field) => {
    const refs = doc.getIn(["stages", stage, field], true);
    const listGuidance = field === "guidance" && isSeq(refs);
    const values = isSeq(refs) ? refs.items : field === "guidance" && isMap(refs) ? refs.items.map((pair) => pair.value) : [];
    return values.flatMap((node) => isScalar(node) && isModePromptKey(node.value) && !(listGuidance && BUILTIN_GUIDANCE.has(node.value))
      ? [{ node, key: node.value, listGuidance }] : []);
  }));
  const fieldKeys = () => new Set([...keysOf(table), ...references().map(({ key }) => key)]);
  const fields = () => [...fieldKeys()].map((key) => {
    const text = table.has(key) ? table.get(key) : "";
    if (typeof text !== "string") throw new Error("Invalid prompt text");
    return { key, text };
  });
  const inline = () => stageIds.flatMap((stage) => {
    const text = doc.getIn(promptPath(stage));
    return typeof text === "string" ? [{ stage, text }] : [];
  });
  const canAdd = (key: string) => isModePromptKey(key) && !fieldKeys().has(key)
    && table.items.length < MAX_MODE_PROMPT_FIELDS;
  const canRename = (from: string, to: string) => {
    const names = fieldKeys();
    return isModePromptKey(to) && names.has(from) && !names.has(to)
      && !(BUILTIN_GUIDANCE.has(to) && references().some((ref) => ref.listGuidance && ref.key === from));
  };
  const canRemove = (key: string) => stageIds.every((stage) => {
    const refs = doc.getIn(promptPath(stage), true);
    return !isSeq(refs) || !refs.items.some((item) => isScalar(item) && item.value === key)
      || refs.items.some((item) => isScalar(item) && isModePromptKey(item.value) && item.value !== key);
  });
  const changedPaths = new Map<string, string[]>();
  const mark = (path: string[]) => changedPaths.set(JSON.stringify(path), path);
  const changedScalars = new Map<Scalar, "name" | "text">();
  const changeScalar = (node: Scalar, value: string, kind: "name" | "text") => {
    if (node.value === value) return;
    node.value = value;
    if (node.range) changedScalars.set(node, kind); // New nodes belong to an already marked collection.
  };
  const setText = (key: string, text: string) => {
    const existing = table.get(key, true);
    if (isScalar(existing)) changeScalar(existing, text, "text");
    else {
      table.add(doc.createPair(key, text));
      mark(["prompts"]);
    }
  };

  return {
    fields, inline, canAdd, canRename, canRemove,
    source: () => splicePromptEdits(source, original, doc, [...changedPaths.values()], changedScalars),
    setInline(stage: string, text: string) {
      const node = doc.getIn(promptPath(stage), true);
      if (!isScalar(node) || typeof node.value !== "string") throw new Error("Invalid inline prompt");
      changeScalar(node, text, "text");
    },
    setText(key: string, text: string) {
      if (!isModePromptKey(key) || (!table.has(key) && (!text || table.items.length >= MAX_MODE_PROMPT_FIELDS))) return;
      setText(key, text);
    },
    rename(from: string, to: string) {
      if (!canRename(from, to)) throw new Error("Invalid or duplicate prompt field");
      // Mutate the scalar key in place, not a delete/insert which reorders the table.
      const key = table.items.find(({ key }) => isScalar(key) && key.value === from)?.key;
      if (isScalar(key)) changeScalar(key, to, "name");
      for (const ref of references()) if (ref.key === from) changeScalar(ref.node, to, "name");
    },
    add(key: string) {
      if (!canAdd(key)) throw new Error("Invalid or duplicate prompt field");
      setText(key, "");
    },
    remove(key: string) {
      if (!canRemove(key)) throw new Error("A stage needs at least one prompt field");
      if (doc.deleteIn(["prompts", key])) mark(["prompts"]);
      for (const stage of stageIds) {
        for (const field of REFERENCE_FIELDS) {
          const path = ["stages", stage, field];
          const refs = doc.getIn(path, true);
          if (field === "guidance" && isMap(refs)) {
            const remaining = refs.items.filter(({ value }) => !(isScalar(value) && value.value === key));
            if (remaining.length !== refs.items.length) {
              refs.items = remaining;
              mark(path);
            }
            continue;
          }
          if (field === "guidance" && BUILTIN_GUIDANCE.has(key)) continue;
          if (!isSeq(refs)) continue;
          const remaining = refs.items.filter((item) => !(isScalar(item) && item.value === key));
          if (remaining.length !== refs.items.length) {
            refs.items = remaining;
            mark(path);
          }
        }
      }
    },
  };
}

/** YAML ranges delimit the editable values, including block scalars and collections. */
function splicePromptEdits(
  source: string, original: Document, draft: Document, paths: string[][], scalars: ReadonlyMap<Scalar, "name" | "text">,
): string {
  if (!paths.length && !scalars.size) return source;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const options = { lineWidth: 0, doubleQuotedMinMultiLineLength: Infinity };
  const edits = paths.map((path) => {
    const before = original.getIn(path, true);
    const after = draft.getIn(path, true);
    if (!isNode(after)) throw new Error("Missing edited YAML node");
    const node = after.clone();
    // The value's leading and inline comments are outside its value range,
    // except on block scalar headers, which are replaced with the scalar.
    node.commentBefore = undefined;
    if (!(isScalar(before) && (before.type === "BLOCK_LITERAL" || before.type === "BLOCK_FOLDED"))) node.comment = undefined;
    if (isNode(before) && before.range) {
      const [start, end] = before.range;
      if (isScalar(before) && before.value === null && start === end && isMap(node)) {
        if (isMap(original.contents) && original.contents.flow) {
          node.flow = true;
          return { start, end, text: " " + new Document(node).toString().trimEnd() };
        }
        const newline = source.indexOf("\n", start);
        const insert = newline < 0 ? source.length : newline + 1;
        const body = new Document({ prompts: node }).toString().slice("prompts:\n".length).replaceAll("\n", eol);
        return { start: insert, end: insert, text: (newline < 0 ? eol : "") + body };
      }
      const prefix = source.slice(source.lastIndexOf("\n", start - 1) + 1, start);
      const indent = /^[ \t]*/.exec(prefix)?.[0] ?? "";
      const text = new Document(node).toString(options).slice(0, -1).replaceAll("\n", eol + indent);
      return { start, end, text: text + (source.slice(start, end).endsWith("\n") ? eol : "") };
    }
    if (isMap(original.contents) && original.contents.flow && original.contents.range && isMap(node)) {
      // Insert just inside `{`, without reformatting even a trailing comma/comment.
      const start = original.contents.range[0] + 1;
      node.flow = true;
      return { start, end: start, text: `prompts: ${new Document(node).toString(options).trimEnd()}, ` };
    }
    // New prompt maps go last, before a YAML document-end marker if present.
    const end = original.directives?.docEnd ? original.range?.[1] ?? source.length : source.length;
    const text = new Document({ prompts: node }).toString().replaceAll("\n", eol);
    return { start: end, end, text: (source.slice(0, end).endsWith("\n") ? "" : eol) + text };
  });
  // For rename or text-only edits, splice just the scalar token. When a
  // structural add/remove already replaces its collection, that edit contains
  // the latest scalar values and takes precedence over any overlapping splice.
  for (const [scalar, kind] of scalars) {
    const [start, end] = scalar.range!;
    if (edits.some((edit) => edit.start <= start && end <= edit.end)) continue;
    const node = new Scalar(scalar.value);
    const block = scalar.type === "BLOCK_LITERAL" || scalar.type === "BLOCK_FOLDED";
    if (block) node.comment = scalar.comment;
    // Text can contain arbitrary flow delimiters and newlines. Names have a
    // restricted alphabet; retain their quoting (the YAML writer quotes e.g. true).
    node.type = kind === "text" || block ? "QUOTE_DOUBLE" : scalar.type;
    const text = new Document(node).toString(options).slice(0, -1);
    edits.push({ start, end, text: text + (source.slice(start, end).endsWith("\n") ? eol : "") });
  }
  return edits.sort((a, b) => b.start - a.start).reduce(
    (text, { start, end, text: replacement }) => text.slice(0, start) + replacement + text.slice(end), source,
  );
}
