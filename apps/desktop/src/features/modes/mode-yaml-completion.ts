import { BUILTIN_MODE_IDS, isModeId, MODE_GUIDANCE, MODE_GUIDANCE_CONDITIONS, MODE_ICONS, MODE_OVERLAYS } from "@pi-desktop/shared";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";

const ROOT = ["version", "id", "label", "description", "entry", "ui", "objective", "budget", "artifacts", "stages", "prompts", "returnTo", "subagents", "includeGlobalSubagents", "disabledSkills"];
const STAGE = ["permission", "prompt", "inputs", "guidance", "output", "gates", "next", "objective", "budget", "roundReplyFallback"];
const KEYS: Record<string, readonly string[]> = {
  root: ROOT,
  ui: ["icon", "overlays"],
  stage: STAGE,
  budget: ["maxTurns", "maxTokens"],
  artifact: ["storage", "path", "headings", "template"],
  next: ["onPass", "onUnmet", "onInterrupt"],
  onPass: ["all", "stage", "start", "approval"],
  onUnmet: ["all", "stage", "start", "approval"],
  guidance: MODE_GUIDANCE_CONDITIONS,
  gates: ["id", "require", "check", "approve"],
  check: ["name", "artifact"],
  require: ["id", "artifact"],
  approve: ["id", "artifact"],
};

export type ModeYamlCompletion = { label: string; insert: string };
export type ModeYamlCompletions = { from: number; to: number; options: ModeYamlCompletion[] };

const blockKey = /^( *)(?:-\s+)?([\w-]+)\s*:(?:\s|$)(.*)$/;

function blockPath(lines: string[], indent: number, sequenceItem: boolean): string[] | null {
  const path: string[] = [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = blockKey.exec(lines[i]!);
    if (!match) continue;
    const width = match[1]!.length;
    if (width > indent || (width === indent && !sequenceItem)) continue;
    // An indented literal/folded scalar is text, not an editable YAML key.
    if (/^\s*[|>]/.test(match[3]!)) return null;
    if (!/^\s*(?:#.*)?$/.test(match[3]!)) continue;
    path.unshift(match[2]!);
    indent = width;
    sequenceItem = false;
  }
  return path;
}

function mapKind(path: string[]) {
  if (!path.length) return "root";
  if (path.length === 2 && path[0] === "stages") return "stage";
  if (path.length === 2 && path[0] === "artifacts") return "artifact";
  return path.at(-1)!;
}

function namedEntries(source: string, key: string): string[] {
  const map = parseDocument(source).get(key, true);
  return isMap(map) ? map.items.flatMap(({ key: name }) =>
    isScalar(name) && typeof name.value === "string" ? [name.value] : []) : [];
}

function stageGateIds(source: string, stage: string | undefined): string[] {
  if (!stage) return [];
  const gates = parseDocument(source).getIn(["stages", stage, "gates"], true);
  if (!isSeq(gates)) return [];
  return gates.items.flatMap((gate) => {
    if (!isMap(gate)) return [];
    const id = gate.get("id") ?? ["require", "check", "approve"].map((action) => {
      const entry = gate.get(action, true);
      return isMap(entry) ? entry.get("id") : undefined;
    }).find((candidate) => typeof candidate === "string");
    return isModeId(id) ? [id] : [];
  });
}

function keysFor(kind: string, path: string[], source: string): readonly string[] {
  const keys = Object.hasOwn(KEYS, kind) ? KEYS[kind]! : [];
  return kind === "onPass" || kind === "onUnmet" ? [...keys, ...stageGateIds(source, path[1])] : keys;
}

function valuesFor(key: string, path: string[], source: string): readonly string[] {
  switch (key) {
    case "version": return ["3", "2", "1"];
    case "permission": return ["inspect", "work"];
    case "includeGlobalSubagents": case "roundReplyFallback": return ["false", "true"];
    case "icon": return MODE_ICONS;
    case "overlays": return MODE_OVERLAYS;
    case "entry": case "stage": return namedEntries(source, "stages");
    case "onPass": case "onUnmet": case "all": return ["finish", ...namedEntries(source, "stages"), ...(key === "onUnmet" || path.includes("onUnmet") ? ["wait"] : [])];
    case "onInterrupt": return ["pause", "stop"];
    case "start": return ["automatic", "manual"];
    case "approval": return ["none", "manual"];
    case "storage": return ["working", "snapshot"];
    case "maxTurns": case "maxTokens": return ["null"];
    case "objective": return path[0] === "stages" ? ["fromRequest", ...artifactRefs(source, true)] : ["fromRequest"];
    case "inputs": return ["request", "objective", "history", ...artifactRefs(source, true)];
    case "output": return ["reply", "history", ...artifactRefs(source, false)];
    case "artifact": case "approve": case "require": return namedEntries(source, "artifacts");
    case "name": return path.includes("check") ? ["check:nonempty", "check:evidence"] : [];
    case "prompt": return namedEntries(source, "prompts");
    case "returnTo": return BUILTIN_MODE_IDS;
    case "guidance": return [...MODE_GUIDANCE, ...namedEntries(source, "prompts")];
    default: {
      if (path.includes("guidance")) return namedEntries(source, "prompts");
      const branch = path.at(-1);
      return branch === "onPass" || branch === "onUnmet" ? valuesFor(branch, path, source) : [];
    }
  }
}

function artifactRefs(source: string, approved: boolean): string[] {
  const map = parseDocument(source).get("artifacts", true);
  if (!isMap(map)) return [];
  return map.items.flatMap(({ key, value }) => {
    if (!isScalar(key) || typeof key.value !== "string") return [];
    const snapshot = isMap(value) && value.get("storage") === "snapshot";
    return [approved && snapshot ? `approved:${key.value}` : `artifact:${key.value}`];
  });
}

/** A tolerant line-local completion model; the authoritative compiler validates on blur/save/simulation. */
export function modeYamlCompletions(source: string, caret: number): ModeYamlCompletions | null {
  const lineStart = source.lastIndexOf("\n", caret - 1) + 1;
  const before = source.slice(lineStart, caret);
  const prefix = /[\p{L}\p{N}_-]+(?::[\p{L}\p{N}_-]+)*:?$/u.exec(before)?.[0] ?? "";
  if (!prefix) return null;
  const from = caret - prefix.length;
  const rest = source.slice(caret).match(/^[\p{L}\p{N}_-]*(?::[\p{L}\p{N}_-]+)*/u)?.[0] ?? "";
  const to = caret + rest.length;
  const indent = /^ */.exec(before)![0].length;
  const sequence = /^ *-\s+/.test(before);
  const path = blockPath(source.slice(0, lineStart).split("\n"), indent, sequence);
  if (!path) return null;

  const lead = before.slice(0, -prefix.length).trim().replace(/^-\s*/, "");
  // A flow collection is open only until its closing token at the same depth.
  const frames: { key: string; open: string; segment: number }[] = [];
  let segment = 0;
  let quote: string | undefined;
  for (let i = 0; i < lead.length; i += 1) {
    const ch = lead[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\") i += 1;
      else if (quote === "'" && ch === "'" && lead[i + 1] === "'") i += 1;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "#" || ch === "|" || ch === ">") return null;
    if (ch === "[" || ch === "{") {
      const key = /^\s*([\w-]+)\s*:\s*$/.exec(lead.slice(segment, i))?.[1] ?? "";
      frames.push({ key, open: ch, segment });
      segment = i + 1;
    } else if (ch === ",") {
      segment = i + 1;
    } else if ((ch === "]" && frames.at(-1)?.open === "[") || (ch === "}" && frames.at(-1)?.open === "{")) {
      segment = frames.pop()!.segment;
    }
  }
  if (quote) return null;
  const flow = frames.at(-1);
  path.push(...frames.flatMap(({ key }) => key ? [key] : []));
  const head = lead.slice(segment).trim();
  const field = /^([\w-]+)\s*:$/.exec(head)?.[1];
  const valueKey = field ?? (flow?.open === "[" || (sequence && !flow && !head) ? path.at(-1) : undefined);
  const kind = mapKind(path);
  const asKey = !valueKey || (sequence && !head && !flow && kind === "gates");
  if (!field && head) return null;
  const options = [...new Set(asKey ? keysFor(kind, path, source) : valuesFor(valueKey!, path, source))]
    .filter((label) => label.toLowerCase().startsWith(prefix.toLowerCase()) && label !== prefix)
    .slice(0, 7)
    .map((label) => ({ label, insert: asKey && !/^\s*:/.test(source.slice(to)) ? `${label}: ` : label }));
  return options.length ? { from, to, options } : null;
}
