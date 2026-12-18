import type { ModeDefinition, ModeRunResult } from "@pi-desktop/shared";
import type { ModeSkillCatalog } from "./mode-skills";

type ModeReader = { call<T>(method: string, params?: unknown): Promise<T> };

export function hasSavedPtcMode({ run, ptcSnapshot }: ModeRunResult): boolean {
  if (ptcSnapshot !== undefined && (!ptcSnapshot || ptcSnapshot.id !== "ptc" ||
      ptcSnapshot.source !== "user" || !Array.isArray(ptcSnapshot.stages))) {
    throw Object.assign(new Error("Invalid saved PTC mode"), { errorCode: "MODE_SNAPSHOT_INVALID" });
  }
  return ptcSnapshot !== undefined || (run?.modeId === "ptc" && !run.composition);
}

type LegacyResources = {
  state: ModeRunResult;
  bundle: ModeDefinition["bundle"];
  skills?: ModeSkillCatalog;
};

export async function legacyPtcResources(
  host: ModeReader | null | undefined,
  catalog: ModeSkillCatalog | undefined,
  mode: string,
  sessionId?: string,
): Promise<LegacyResources | undefined> {
  if (mode !== "ptc" || !sessionId) return undefined;
  if (!host) throw new Error("Host unavailable while resolving the saved PTC mode");
  const state = await host.call<ModeRunResult>("modes.get", { sessionId, includePtcSnapshot: true });
  return savedPtcResources(state, catalog);
}

export async function savedPtcResources(
  state: ModeRunResult, catalog: ModeSkillCatalog | undefined,
): Promise<LegacyResources | undefined> {
  if (!hasSavedPtcMode(state)) return undefined;
  const saved = state.ptcSnapshot;
  if (saved && saved.bundle === undefined) return { state, bundle: undefined };
  const match = saved && await catalog?.legacyPtcBundle?.(saved);
  if (!match) return { state, bundle: { subagents: [], includeGlobalSubagents: false, disabledSkills: [] } };
  return {
    state,
    bundle: match.bundle,
    skills: { definition: async () => ({ bundle: match.bundle }), skillsDirectory: match.skillsDirectory },
  };
}
