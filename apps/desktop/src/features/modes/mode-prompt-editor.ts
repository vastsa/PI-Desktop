import { MAX_MODE_PROMPT_FIELDS, MODE_GUIDANCE, isModePromptKey } from "@pi-desktop/shared";
import { Document, isMap, isNode, isScalar, isSeq, parseDocument } from "yaml";

const BUILTIN_GUIDANCE = new Set<string>(MODE_GUIDANCE);
const REFERENCE_FIELDS = ["prompt", "guidance"] as const;

/** Change only the edited YAML nodes; reading missing references must not change the draft. */
export function openPromptEditor(source: string) {
  const original = parseDocument(source);
  const doc = original.clone();
  const stages = doc.get("stages", true);
  if (doc.errors.length || doc.get("version") !== 1 || !isMap(stages)) throw new Error("Invalid mode YAML");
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
  const table = () => doc.get("prompts", true);
  const placeholder = table();
  if (isScalar(placeholder) && placeholder.value === null && placeholder.source === "") {
    doc.set("prompts", doc.createNode({}));
  }
  if (doc.has("prompts") && !isMap(table())) throw new Error("Invalid prompts map");
  const referenceKeys = (stage: string, field: typeof REFERENCE_FIELDS[number]) => {
    const refs = doc.getIn(["stages", stage, field], true);
    if (field === "guidance" && isMap(refs)) {
      return refs.items.flatMap(({ value }) => isScalar(value) && isModePromptKey(value.value) ? [value.value] : []);
    }
    // Registered names in legacy guidance lists do not require a local prompt.
    return isSeq(refs) ? refs.items.flatMap((item) => isScalar(item) && isModePromptKey(item.value)
      && (field === "prompt" || !BUILTIN_GUIDANCE.has(item.value)) ? [item.value] : []) : [];
  };
  const fields = () => {
    const keys = new Set(keysOf(table()));
    for (const stage of stageIds) {
      for (const field of REFERENCE_FIELDS) {
        for (const key of referenceKeys(stage, field)) keys.add(key);
      }
    }
    return [...keys].map((key) => {
      const text = doc.hasIn(["prompts", key]) ? doc.getIn(["prompts", key]) : "";
      if (typeof text !== "string") throw new Error("Invalid prompt text");
      return { key, text };
    });
  };
  const inline = () => stageIds.flatMap((stage) => {
    const text = doc.getIn(promptPath(stage));
    return typeof text === "string" ? [{ stage, text }] : [];
  });
  const has = (key: string) => doc.hasIn(["prompts", key]);
  const canAdd = (key: string, stage?: string) => isModePromptKey(key) && !fields().some((field) => field.key === key)
    && keysOf(table()).length + (stage && typeof doc.getIn(promptPath(stage)) === "string" ? 2 : 1) <= MAX_MODE_PROMPT_FIELDS;
  const canRemove = (key: string) => stageIds.every((stage) => {
    const refs = doc.getIn(promptPath(stage), true);
    return !isSeq(refs) || !refs.items.some((item) => isScalar(item) && item.value === key)
      || refs.items.some((item) => isScalar(item) && isModePromptKey(item.value) && item.value !== key);
  });
  const changedPaths = new Map<string, string[]>();
  const mark = (path: string[]) => changedPaths.set(JSON.stringify(path), path);
  const set = (path: string[], value: unknown) => {
    doc.setIn(path, value);
    mark(path[0] === "prompts" ? ["prompts"] : path);
  };

  return {
    fields, inline, stageIds, canAdd, canRemove,
    source: () => splicePromptEdits(source, original, doc, [...changedPaths.values()]),
    setInline: (stage: string, text: string) => set(promptPath(stage), text),
    setText(key: string, text: string) {
      if (!has(key) && (!isModePromptKey(key) || !text)) return;
      set(["prompts", key], text);
    },
    add(key: string, stage: string) {
      if (!canAdd(key, stage) || !stageIds.includes(stage)) throw new Error("Invalid or duplicate prompt field");
      const path = promptPath(stage);
      const value = doc.getIn(path);
      if (typeof value === "string") {
        const used = new Set(fields().map((field) => field.key));
        let originalKey = "instructions";
        for (let i = 2; originalKey === key || used.has(originalKey); i++) originalKey = `instructions${i}`;
        set(["prompts", originalKey], value);
        set(path, doc.createNode([originalKey, key], { flow: true }));
      } else if (isSeq(value)) {
        value.add(doc.createNode(key));
        mark(path);
      } else throw new Error("Invalid stage prompt");
      set(["prompts", key], "");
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
function splicePromptEdits(source: string, original: Document, draft: Document, paths: string[][]): string {
  if (!paths.length) return source;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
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
      if (isScalar(node) && prefix.trim()) node.type = "QUOTE_DOUBLE";
      const text = new Document(node).toString({ lineWidth: 0, doubleQuotedMinMultiLineLength: Infinity })
        .slice(0, -1).replaceAll("\n", eol + indent);
      return { start, end, text: text + (source.slice(start, end).endsWith("\n") ? eol : "") };
    }
    // New prompt maps go last, before a YAML document-end marker if present.
    const end = original.directives?.docEnd ? original.range?.[1] ?? source.length : source.length;
    const text = new Document({ prompts: node }).toString().replaceAll("\n", eol);
    return { start: end, end, text: (source.slice(0, end).endsWith("\n") ? "" : eol) + text };
  });
  if (isMap(original.contents) && original.contents.flow && paths.some((path) => !original.hasIn(path))) {
    return draft.toString();
  }
  return edits.sort((a, b) => b.start - a.start).reduce(
    (text, { start, end, text: replacement }) => text.slice(0, start) + replacement + text.slice(end), source,
  );
}
