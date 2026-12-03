const PATH = ["path", "file_path", "filepath", "filePath", "filename", "fileName", "file"] as const;
const PATTERN = ["pattern", "query"] as const;
const spellingsByTool: Partial<Record<string, readonly [string, ...string[]]>> = {
  Read: PATH,
  Write: PATH,
  Edit: PATH,
  BrowserPreview: PATH,
  Glob: PATTERN,
  Grep: PATTERN,
};

function invalidArgument(message: string): Error {
  return Object.assign(new Error(message), { errorCode: "INVALID_ARGUMENT" });
}

/** Validate all supplied spellings before folding aliases into the canonical argument. */
export function normalizeAliasedToolParams(
  toolName: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const spellings = Object.hasOwn(spellingsByTool, toolName) ? spellingsByTool[toolName] : undefined;
  if (!spellings) return params;
  const [canonical, ...aliases] = spellings;
  const supplied = spellings.filter((name) => Object.hasOwn(params, name) && params[name] !== undefined);
  const first = supplied[0];
  if (first === undefined) {
    const aliasNames = aliases.map((name) => `\`${name}\``).join(", ");
    const hint = aliases.length === 1 ? `the alias ${aliasNames} is` : `the aliases ${aliasNames} are`;
    throw invalidArgument(
      `Invalid arguments for ${toolName}: \`${canonical}\` is required (${hint} also accepted). Example: {"${canonical}": "..."}.`,
    );
  }
  if (supplied.some((name) => params[name] !== params[first])) {
    const names = supplied.map((name) => `\`${name}\``).join(", ");
    throw invalidArgument(
      `Invalid arguments for ${toolName}: ${names} name the same argument with different values. Send only \`${canonical}\` with the intended value.`,
    );
  }
  if (first === canonical && aliases.every((name) => !Object.hasOwn(params, name))) return params;
  const normalized = { ...params, [canonical]: params[first] };
  for (const alias of aliases) delete normalized[alias];
  return normalized;
}
