import type { PluginLocalizedString } from "./localized-string.js";

const rowStyles = ["compact", "collaboration", "fileChange", "activity", "checklist", "keyValue"] as const;
type ContextCardRowStyle = typeof rowStyles[number];

export type PluginContextCardContrib = {
  id: string;
  title: string | PluginLocalizedString;
  previewCount?: number;
  layout?: "inlineList";
  maxVisibleRows?: number;
  rowStyle?: ContextCardRowStyle;
  onAction?: string;
  order?: number;
};

export type PluginContextCardItem = {
  id: string;
  title: string;
  detail?: string;
  status?: "running" | "completed" | "failed" | "idle";
  onSelect?: string;
  additions?: number;
  deletions?: number;
  value?: string;
};

export type PluginContextCardInput = { id: string; sessionId: string; locale: string };
export type PluginContextCardActionInput = PluginContextCardInput & { action: string; itemId?: string };
export type PluginContextCardHooks = {
  onContextCardItems?: (input: PluginContextCardInput) => PluginContextCardItem[] | Promise<PluginContextCardItem[]>;
  onContextCardAction?: (input: PluginContextCardActionInput) => void | Promise<void>;
};

const token = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const itemId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const encoder = new TextEncoder();
const fields = ["id", "title", "previewCount", "order", "onAction", "layout", "maxVisibleRows", "rowStyle"];
const rowFields = ["id", "title", "detail", "status", "onSelect", "additions", "deletions", "value"];
function isStatus(value: unknown): value is NonNullable<PluginContextCardItem["status"]> {
  return value === "running" || value === "completed" || value === "failed" || value === "idle";
}

function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).every((key) => {
    if (typeof key !== "string" || !keys.includes(key)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable === true && "value" in descriptor;
  });
}

function boundedText(value: unknown, bytes: number): value is string {
  return typeof value === "string" && value.length <= bytes && encoder.encode(value).length <= bytes;
}
function title(value: unknown): value is string {
  return boundedText(value, 256) && !!value.trim() && !/[\x00-\x1f\x7f]/u.test(value);
}
function integer(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}
export function validateContextCardDeclarations(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 8) return "contributes.contextCards must be an array of at most 8 groups";
  const seen = new Set<string>();
  for (const group of value) {
    if (!record(group, fields) || typeof group.id !== "string" || !token.test(group.id) || seen.has(group.id)) {
      return "contributes.contextCards requires strict groups with unique, valid ids";
    }
    seen.add(group.id);
    if (!title(group.title) && !(record(group.title, ["en", "zh-CN", "ru"])
        && title(group.title.en) && title(group.title["zh-CN"])
        && (!("ru" in group.title) || title(group.title.ru)))) {
      return "contributes.contextCards requires a bounded title or en/zh-CN titles";
    }
    if (("previewCount" in group && !integer(group.previewCount, 1, 10)) ||
        ("order" in group && !integer(group.order, -10_000, 10_000)) ||
        ("onAction" in group && !(typeof group.onAction === "string" && token.test(group.onAction)))) {
      return "invalid context card previewCount, order or onAction";
    }
    if (("layout" in group && group.layout !== "inlineList") ||
        (("maxVisibleRows" in group || "rowStyle" in group) && group.layout !== "inlineList") ||
        ("rowStyle" in group && !rowStyles.some(style => style === group.rowStyle)) ||
        ("maxVisibleRows" in group && !(typeof group.maxVisibleRows === "number" && integer(group.maxVisibleRows * 2, 6, 16)))) {
      return "invalid context card layout, maxVisibleRows or rowStyle";
    }
  }
  return undefined;
}

/** Validate and copy before leaving the child process, then again on host admission. */
export function parseContextCardItems(value: unknown): PluginContextCardItem[] {
  const invalid = () => Object.assign(new Error("Invalid context card items"), { code: "PLUGIN_INVALID_RESULT" });
  if (!Array.isArray(value) || value.length > 100 || Reflect.ownKeys(value).length !== value.length + 1) throw invalid();
  const seen = new Set<string>();
  const rows: PluginContextCardItem[] = [];
  for (let i = 0; i < value.length; i++) {
    const slot = Object.getOwnPropertyDescriptor(value, i);
    if (!slot?.enumerable || !("value" in slot)) throw invalid();
    const row: unknown = slot.value;
    if (!record(row, rowFields)) throw invalid();
    const { id, title: label, detail, status, onSelect, additions, deletions, value: displayValue } = row;
    if (typeof id !== "string" || !itemId.test(id) || seen.has(id) || !title(label) ||
        ("detail" in row && !boundedText(detail, 1024)) ||
        ("status" in row && !isStatus(status)) ||
        ("additions" in row && !integer(additions, 0, Number.MAX_SAFE_INTEGER)) ||
        ("deletions" in row && !integer(deletions, 0, Number.MAX_SAFE_INTEGER)) ||
        ("value" in row && !boundedText(displayValue, 256)) ||
        ("onSelect" in row && !(typeof onSelect === "string" && token.test(onSelect)))) throw invalid();
    seen.add(id);
    rows.push({
      id, title: label, ...(typeof detail === "string" && { detail }),
      ...(isStatus(status) && { status }), ...(typeof onSelect === "string" && { onSelect }),
      ...(typeof additions === "number" && { additions }), ...(typeof deletions === "number" && { deletions }),
      ...(typeof displayValue === "string" && { value: displayValue }),
    });
  }
  if (encoder.encode(JSON.stringify(rows)).length > 64 * 1024) throw invalid();
  return rows;
}
