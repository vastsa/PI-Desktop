/**
 * What a script receives from the built-in workspace tools. The Host answers
 * them with a JSON object that direct calls show the model as text; a script
 * gets the object itself, and Read's `content` as the plain file text.
 */
type Schema = Record<string, unknown>;

const string = { type: "string" };
const number = { type: "number" };
const boolean = { type: "boolean" };
const describe = (schema: Schema, description: string): Schema => ({ ...schema, description });
const object = (properties: Record<string, Schema>, optional: Record<string, Schema> = {}): Schema => ({
  type: "object",
  properties: { ...properties, ...optional },
  required: Object.keys(properties),
});
const list = (items: Schema): Schema => ({ type: "array", items });

const SCHEMAS: ReadonlyMap<string, Schema> = new Map([
  ["Read", object({
    path: string,
    content: describe(string, "File text of the lines read, without the [path#TAG] header and `N:` prefixes; line endings are \\n"),
    tag: describe(string, "Edit anchor of the whole file"),
    offset: number,
    lineCount: number,
    totalLines: number,
    fileBytes: number,
    truncated: boolean,
  }, {
    finalNewline: describe({ const: false }, "Set when the last line of the file, included here, has no newline"),
    notice: string,
  })],
  ["Glob", object({ matches: list(string), count: number, truncated: boolean }, { notice: string })],
  ["Grep", object({
    count: number,
    truncated: boolean,
  }, {
    matches: describe(list(object({ path: string, line: number, text: string })), "outputMode content (default)"),
    files: describe({ anyOf: [number, list(string)] }, "File count, or the paths with outputMode filesWithMatches"),
    counts: describe(list(object({ path: string, count: number })), "outputMode count"),
    tags: describe({ type: "object", additionalProperties: string }, "Edit anchor per path"),
    notice: string,
  })],
  ["Bash", { anyOf: [
    object({ exitCode: number, stdout: string, stderr: string, truncated: boolean }),
    object({ backgroundTaskId: describe(string, "With runInBackground: true") }),
  ] }],
  ["Write", object({ path: string, tag: string }, { notice: describe(string, "Problems found in a visualization") })],
  ["Edit", object({ path: string }, { tag: string })],
]);

export function hostResultSchema(toolName: string): Schema | undefined {
  return SCHEMAS.get(toolName);
}

function matches(schema: Schema, value: object): boolean {
  const variants = (schema.anyOf ?? [schema]) as Array<{ required: string[] }>;
  return variants.some(({ required }) => required.every((key) => Object.hasOwn(value, key)));
}

/**
 * Parsed from the final text, not from `details`, so a result an extension
 * hook rewrote stays rewritten. Text that is not the Host's object (an image
 * note, a hook's own wording or JSON) reaches the script unchanged.
 */
export function hostResultValue(toolName: string, text: string): unknown {
  const schema = SCHEMAS.get(toolName);
  if (!schema) return text;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return text;
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || !matches(schema, value)) return text;
  const { path, tag, content, lineCount, finalNewline } = value as Record<string, unknown>;
  const header = `[${String(path)}#${String(tag)}]\n`;
  if (toolName !== "Read" || typeof content !== "string" || !content.startsWith(header)) return value;
  const lines = content.slice(header.length).split("\n").map((line) => line.replace(/^\d+:/, ""));
  // Each line read ends with a newline, except the last one of a file without it.
  const end = lineCount === 0 || finalNewline === false ? "" : "\n";
  return { ...value, content: lines.join("\n") + end };
}

/**
 * Write drops the `[path#TAG]` header and `N:` prefixes of a pasted Read
 * window. A script writes file text, which may itself start with such a line,
 * so wrap that text in one more layer for the Host to drop.
 */
export function hostWriteArgs(args: unknown): unknown {
  const { content } = args as { content?: unknown };
  if (typeof content !== "string" || !/^\[[^\n]*#[\da-f]{4}\]\r*(\n|$)/i.test(content)) return args;
  const lines = content.split("\n");
  const quoted = lines.map((line, index) => index === lines.length - 1 && !line ? "" : `${index + 1}:${line}`);
  return { ...(args as object), content: `[text#0000]\n${quoted.join("\n")}` };
}
