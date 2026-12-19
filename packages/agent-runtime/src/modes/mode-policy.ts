/**
 * Tool policy level of a turn (ADR mode-definitions).
 *
 * Mirrors host-core `sessions::tool_policy`, which stays authoritative: an
 * open run's stage permission, else the session definition's permission,
 * else the builtin mapping. Any id without a definition other than `agent` or `ptc`
 * fails closed to `contract`, the Plan hard deny.
 */
import { isAgentLikeMode, modeStage, type Mode, type ModeDefinition, type ModePermission, type ModeStage, type ModeTurnContext } from "@pi-desktop/shared";

/** Only the historical simple PTC mode infers execution from the id. */
export function modeExecution({ modeId, definition, modeTurn }: ModePolicyInput): ModeStage["execution"] {
  const own = ownModeDefinition(modeId, definition);
  if (own?.legacyPtc) return "direct";
  if (own?.composition) return modeTurn ? modeStage(own, modeTurn.stageId)?.execution : undefined;
  return modeId === "ptc" && !own?.stages.length ? "ptc" : undefined;
}

export type ModePolicyInput = {
  modeId: Mode;
  /** Definition the session runs; ignored unless its id is `modeId`. */
  definition?: ModeDefinition;
  /** Trusted per-turn run context; present only for a claimed run turn. */
  modeTurn?: ModeTurnContext;
};

/** The definition that belongs to `modeId`, if the caller supplied one. */
export function ownModeDefinition(modeId: Mode, definition: ModeDefinition | undefined): ModeDefinition | undefined {
  return definition && definition.id === modeId ? definition : undefined;
}

export function modePolicyLevel({ modeId, definition, modeTurn }: ModePolicyInput): ModePermission {
  const own = ownModeDefinition(modeId, definition);
  if (own && modeTurn) return modeStage(own, modeTurn.stageId)?.permission ?? "contract";
  if (own) return own.permission;
  return isAgentLikeMode(modeId) ? "agent" : "contract";
}

/**
 * Computer use and scheduled-task tools belong to the builtin Agent and PTC modes, not to every agent-level mode or stage; the Host gates them the
 * same way.
 */
export function offersAgentModeOnlyTools(modeId: Mode): boolean {
  return isAgentLikeMode(modeId);
}

/** Clarification is an in-turn interaction, not a workspace operation or an approval. */
export function canClarifyDraft(stage: ModeStage | undefined): boolean {
  return stage?.permission === "contract" && stage.composition?.output.reply !== undefined
    && stage.exit.some(gate => gate.kind === "approve");
}
