import { modeRecipeSource, type ModeBundleContents } from "@pi-desktop/shared";

export const MODE_STARTERS = ["blank", "agent", "ptc", "plan", "goal"] as const;
export type ModeStarter = (typeof MODE_STARTERS)[number];

export function workflowStarterDraft(starter: ModeStarter, input: { id: string; label: string; description?: string }): ModeBundleContents {
  return { source: modeRecipeSource(starter, input), prompt: "", agents: {} };
}
