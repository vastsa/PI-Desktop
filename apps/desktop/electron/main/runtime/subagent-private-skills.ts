import { join } from "node:path";
import type { LocalToolHandler, LocalToolResult } from "@pi-desktop/host-runtime";
import { SUBAGENT_SKILL_PREFIX, type SubagentPrivateSkill } from "@pi-desktop/shared";
import { formatSkillToolContent } from "../skill-document";
import { isBackgroundSubagentTurnActive } from "./background-subagent-registry";
import type { RuntimeState } from "./context";

/** Never retry a private lookup through a public, plugin or expert catalog. */
export async function readPrivateSubagentSkill(
  state: RuntimeState,
  sidecar: NonNullable<RuntimeState["sidecar"]>,
  input: Pick<Parameters<LocalToolHandler>[0], "sessionId" | "privateSkill" | "signal">,
  skillId: string,
): Promise<LocalToolResult> {
  const { privateSkill, sessionId, signal } = input;
  const host = state.host;
  const denied = { ok: false, isError: true, content: "Skill is not available to this delegate." };
  if (!host || !privateSkill) return denied;
  const { owner, turnId, delegationId } = privateSkill;
  const active = () => !signal.aborted && state.sidecar === sidecar && state.host === host &&
    isBackgroundSubagentTurnActive(state, sessionId, turnId, delegationId, owner);
  if (!active()) return denied;
  try {
    const { skill } = await host.call<{ skill: SubagentPrivateSkill & { body: string; baseDir: string } }>(
      "agents.readPrivateSkill", { id: owner, skillId },
    );
    if (!active() || skill?.id !== skillId) return denied;
    return { ok: true, content: formatSkillToolContent({ ...skill, location: join(skill.baseDir, "SKILL.md") }) };
  } catch {
    // An unavailable package must not disclose local paths or other skill names.
    return denied;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Management clients can inspect roles, not their private skill catalogs. */
export function publicSubagentResult(value: unknown): unknown {
  if (!record(value)) return value;
  const result = structuredClone(value);
  const roles = Array.isArray(result.subagents) ? result.subagents : [result.subagent];
  for (const role of roles) {
    if (!record(role)) continue;
    delete role.privateSkills;
    if (!record(role.extensionLoading)) continue;
    const rule = role.extensionLoading.skills;
    if (!record(rule)) continue;
    for (const key of ["include", "exclude"]) {
      const ids = rule[key];
      if (Array.isArray(ids)) rule[key] = ids.filter(id => typeof id === "string" && !id.startsWith(SUBAGENT_SKILL_PREFIX));
    }
  }
  return result;
}
