import type { PluginManifest } from "./index.js";
import type { PluginLocalizedString } from "./localized-string.js";
import { PLUGIN_SLOT_DEFINITIONS, type PluginSlotPosition, slotRegistrationRefusal } from "./renderer.js";

type Label = string | PluginLocalizedString;
export type PluginUiSlot = {
  id: string;
  slot: "userAction" | "assistantAction" | "composerControl";
  position: PluginSlotPosition;
  title: Label;
  order?: number;
  command?: string;
  items?: { title: Label; command: string }[];
  tone?: "neutral" | "success" | "warning" | "error";
};

export type PluginRendererActivation = {
  slot: "toolCard" | "blockRenderer" | "composerTrigger";
  key: string;
};

function record(value: unknown, allowed: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => allowed.includes(key));
}

function text(value: unknown): boolean {
  return typeof value === "string" && Boolean(value.trim()) && new TextEncoder().encode(value).length <= 128 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function label(value: unknown): boolean {
  return text(value) || (record(value, ["en", "zh-CN"]) && text(value.en) && text(value["zh-CN"]));
}

export function validateUiSlots(manifest: Partial<PluginManifest>): string | undefined {
  const contributes = manifest.contributes;
  if (!contributes) return;
  const slots = contributes.uiSlots;
  if (slots !== undefined) {
    const invalid = "invalid contributes.uiSlots";
    if (!Array.isArray(slots) || slots.length > 32) return invalid;
    const commands = new Set(contributes.commands?.map((command) => command.id));
    const owned = (value: unknown) => typeof value === "string" && !!value.trim() && commands.has(value) &&
      !value.startsWith("builtin.") && !value.startsWith("extension:");
    const ids = new Set<string>();
    for (const entry of slots) {
      if (!record(entry, ["id", "slot", "position", "title", "command", "items", "order", "tone"]) ||
          typeof entry.id !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(entry.id) || ids.has(entry.id) ||
          typeof entry.slot !== "string" || PLUGIN_SLOT_DEFINITIONS[entry.slot]?.placement !== "sides" ||
          (entry.position !== "left" && entry.position !== "right") || !label(entry.title)) return invalid;
      ids.add(entry.id);
      if (entry.order !== undefined && (!Number.isSafeInteger(entry.order) || Math.abs(entry.order) > 1000)) return invalid;
      if (entry.command !== undefined && !owned(entry.command)) return invalid;
      if (entry.tone !== undefined && (entry.command !== undefined || entry.items !== undefined ||
          !["neutral", "success", "warning", "error"].includes(entry.tone))) return invalid;
      if (entry.items !== undefined && (entry.command !== undefined || !Array.isArray(entry.items) ||
          !entry.items.length || entry.items.length > 12 || entry.items.some((item) =>
            !record(item, ["title", "command"]) || !label(item.title) || !owned(item.command)))) return invalid;
    }
  }
  const activation = contributes.rendererActivation;
  if (activation === undefined) return;
  const invalid = "invalid contributes.rendererActivation";
  if (!manifest.renderer || !Array.isArray(activation) || !activation.length || activation.length > 32) return invalid;
  const tools = contributes.agentTools?.map((tool) => tool.name) ?? [];
  const seen = new Set<string>();
  for (const event of activation) {
    if (!record(event, ["slot", "key"]) || typeof event.slot !== "string" || typeof event.key !== "string" || !text(event.key)) return invalid;
    const { slot, key } = event;
    const id = `${slot}:${key}`;
    if (seen.has(id)) return invalid;
    seen.add(id);
    const component = () => null;
    const registration = slot === "toolCard" ? { slot, component, toolName: key }
      : slot === "blockRenderer" && key === key.trim().toLowerCase() ? { slot, component, language: key }
        : slot === "composerTrigger" && ["@", "#", "/"].includes(key) ? { slot, trigger: key, items: () => [] } : null;
    if (slotRegistrationRefusal(manifest.id ?? "", registration, tools)) return invalid;
  }
}
