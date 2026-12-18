import { modeRecipeSource, parseComposedModeDefinition, type BUILTIN_MODE_IDS } from "@pi-desktop/shared";
import { parse } from "yaml";

type BuiltinModeId = (typeof BUILTIN_MODE_IDS)[number];
const labels: Record<BuiltinModeId, string> = { agent: "Agent", ptc: "PTC", plan: "Plan", goal: "Goal" };

export function composedBuiltin(id: BuiltinModeId) {
  const source = modeRecipeSource(id, { id, label: labels[id] });
  const parsed = parseComposedModeDefinition(parse(source), "", { source: "builtin" });
  if (!parsed.ok) throw new Error(`Invalid shipped mode ${id}: ${parsed.errors.join("; ")}`);
  return { ...parsed, source };
}
