import {
  isModeId, MODE_LIMITS, type ModeInput, type ModeStageComposition, type ModeStageObjective,
} from "./mode-definition.js";

export function isMapping(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === "object" && Object.getPrototypeOf(raw) === Object.prototype;
}

export function mapping(raw: unknown, at: string, keys: readonly string[] | null, errors: string[]): Record<string, unknown> {
  if (!isMapping(raw)) {
    errors.push(`${at}: expected a map`);
    return {};
  }
  if (keys) for (const key of Object.keys(raw)) {
    if (!keys.includes(key)) errors.push(`${at ? `${at}.` : ""}${key}: unknown key`);
  }
  return raw;
}

/** Composed stage IDs alone accept camelCase; never widen persisted or legacy IDs. */
export function normalizeStageId(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !/^[a-z][A-Za-z0-9-]{0,39}$/.test(raw)) return undefined;
  const id = raw.replace(/(?<!-)[A-Z]/g, (letter) => `-${letter}`).toLowerCase();
  return isModeId(id) ? id : undefined;
}

function artifactRef(raw: unknown): `artifact:${string}` | `approved:${string}` | undefined {
  if (typeof raw === "string") {
    if (raw.startsWith("artifact:") && isModeId(raw.slice(9))) return `artifact:${raw.slice(9)}`;
    if (raw.startsWith("approved:") && isModeId(raw.slice(9))) return `approved:${raw.slice(9)}`;
  } else if (isMapping(raw)) {
    const entries = Object.entries(raw);
    if (entries.length === 1) {
      const [[key, id]] = entries;
      if ((key === "artifact" || key === "approved") && isModeId(id)) return `${key}:${id}`;
    }
  }
  return undefined;
}

function readSelection<T extends string>(
  raw: unknown, at: string, errors: string[], select: (entry: unknown) => T | undefined,
): T[] {
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length > 32) {
    errors.push(`${at}: expected at most 32 entries`);
    return [];
  }
  const entries = new Set<T>();
  for (const [index, entry] of list.entries()) {
    const field = Array.isArray(raw) ? `${at}[${index}]` : at;
    const value = select(entry);
    if (value === undefined) errors.push(`${field}: unknown or invalid value`);
    else if (entries.has(value)) errors.push(`${field}: duplicate value`);
    else entries.add(value);
  }
  return [...entries];
}

export function readInputs(raw: unknown, at: string, errors: string[]): ModeInput[] {
  if (raw === undefined) return ["request"];
  return readSelection(raw, at, errors, (value) =>
    value === "request" || value === "objective" || value === "history" ? value : artifactRef(value));
}

export function readOutputs(raw: unknown, at: string, errors: string[]): ModeStageComposition["output"] {
  const outputs = raw === undefined ? [] : readSelection(raw, at, errors, (value) => {
    if (value === "reply" || value === "history") return value;
    const ref = artifactRef(value);
    return ref?.startsWith("artifact:") ? ref : undefined;
  });
  return {
    artifacts: outputs.filter((value) => value.startsWith("artifact:")).map((value) => value.slice(9)),
    history: outputs.includes("history"), reply: outputs.includes("reply"),
  };
}

export function readStageObjective(raw: unknown, at: string, errors: string[]): ModeStageObjective | undefined {
  if (raw === undefined || raw === "fromRequest") return raw;
  const ref = artifactRef(raw);
  if (ref) return ref;
  if (isMapping(raw) && Object.keys(raw).length === 1 && typeof raw.text === "string" && raw.text.trim()) {
    if (new TextEncoder().encode(raw.text).length > MODE_LIMITS.promptBytes) {
      errors.push(`${at}.text: larger than ${MODE_LIMITS.promptBytes} bytes`);
    }
    return { text: raw.text.trim() };
  }
  errors.push(`${at}: expected fromRequest, artifact:<id>, approved:<id> or nonempty {text}`);
  return undefined;
}

export function checkArtifactInput(
  value: ModeInput | ModeStageObjective, at: string, artifacts: ReadonlySet<string>, snapshots: ReadonlyMap<string, string>, errors: string[],
): void {
  if (typeof value !== "string") return;
  const id = value.slice(9);
  if (value.startsWith("approved:") && !snapshots.has(id)) errors.push(`${at}: expected a snapshot artifact`);
  if (value.startsWith("artifact:") && (!artifacts.has(id) || snapshots.has(id))) errors.push(`${at}: expected a working artifact`);
}
