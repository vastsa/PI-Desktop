const CATEGORIES = ["skills", "mcp", "plugins"] as const;
const MODES = ["follow", "auto", "all", "off"] as const;

type Category = (typeof CATEGORIES)[number];
type Mode = (typeof MODES)[number];

export type SubagentExtensionLoading = Partial<Record<Category, {
  mode: Mode;
  /** Fixed selection, including an explicit empty selection. */
  include?: string[];
  /** Dynamic selection: all eligible IDs except these. Mutually exclusive with include. */
  exclude?: string[];
}>>;

type SelectionIds = readonly string[] | ReadonlySet<string>;

function hasId(ids: SelectionIds, id: string): boolean {
  return "has" in ids ? ids.has(id) : ids.includes(id);
}

/** Selection is independent of loading mode, including while a category is off. */
export function isSubagentExtensionSelected(
  rule: { include?: SelectionIds; exclude?: SelectionIds }, id: string,
): boolean {
  return (rule.include === undefined || hasId(rule.include, id)) && (rule.exclude === undefined || !hasId(rule.exclude, id));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Keep the definition format flat: this field is an inline JSON object. */
export function parseExtensionLoading(
  raw: string | string[] | undefined,
  errors: string[],
): SubagentExtensionLoading | undefined {
  if (raw === undefined) return undefined;
  const invalidObject = "`extensionLoading` must be an inline JSON object with skills, mcp or plugins keys";
  let value: unknown;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      // A malformed option must not fall back to legacy extension visibility.
    }
  }
  if (!isObject(value) || Object.keys(value).some((key) => !CATEGORIES.some((category) => category === key))) {
    errors.push(invalidObject);
    return undefined;
  }
  const result: SubagentExtensionLoading = {};
  for (const category of CATEGORIES) {
    if (!Object.hasOwn(value, category)) continue;
    const rule = value[category];
    const mode = isObject(rule) && MODES.find((candidate) => candidate === rule.mode);
    if (!isObject(rule) || !mode || Object.keys(rule).some((key) => key !== "mode" && key !== "include" && key !== "exclude")) {
      errors.push(`\`extensionLoading.${category}\` must have a mode of follow, auto, all or off`);
      continue;
    }
    if (Object.hasOwn(rule, "include") && Object.hasOwn(rule, "exclude")) {
      errors.push(`extensionLoading.${category} cannot specify both include and exclude`);
      continue;
    }
    const key = Object.hasOwn(rule, "exclude") ? "exclude" : "include";
    const ids = rule[key];
    if (!Object.hasOwn(rule, key)) result[category] = { mode };
    else if (Array.isArray(ids) && ids.every(isId)) result[category] = { mode, [key]: ids };
    else errors.push(`extensionLoading.${category}.${key} must be an array of non-empty catalog IDs`);
  }
  return Object.keys(result).length > 0 ? result : undefined;
}
