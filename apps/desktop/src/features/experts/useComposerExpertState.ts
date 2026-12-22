/**
 * Narrowly-subscribed Session Expert & Host Task Slot state for Composer.
 *
 * Extracted from `Composer.tsx` to keep its selectors granular (P-M1),
 * fail-closed on `allowedBaseModes` when an Expert resolution is still loading
 * or failed, and govern interrupted confirmation visibility (M2).
 */
import { useMemo } from "react";
import {
  isGoalPhaseTerminal,
  normalizeBaseMode,
  type BaseMode,
  type ExpertBaseModePolicy,
  type ExpertCatalogEntry,
  type ExpertConfirmationRequest,
  type ExpertResolutionStatus,
  type Mode,
  type SessionExpertBinding,
  type SessionGoal,
  type SessionSummary,
} from "@pi-desktop/shared";
import type { ComposerTaskKind } from "../chat/composer/task-chip";
import { useExpertsStore } from "./experts-store";

/**
 * Resolve the effective allowed Base Modes for the active session or unsent draft.
 * Fails CLOSED when a bound Expert's resolution is still loading or unavailable:
 * falls back to the matching catalog entry's `baseModes` or `[activeBaseMode]`,
 * never `undefined` (which would re-enable restricted modes).
 */
export function resolveAllowedBaseModes(input: {
  activeSession?: Pick<SessionSummary, "mode" | "expert"> | null;
  resolution?: ExpertResolutionStatus | null;
  draftSelectedExpert?: SessionExpertBinding | null;
  draftBaseMode: BaseMode;
  catalog: readonly ExpertCatalogEntry[];
}): ExpertBaseModePolicy | undefined {
  const { activeSession, resolution, draftSelectedExpert, draftBaseMode, catalog } = input;
  if (activeSession) {
    if (!activeSession.expert) return undefined;
    if (resolution && resolution.status !== "unavailable") {
      return resolution.baseModes;
    }
    const catalogMatch = catalog.find(
      (entry) =>
        entry.pluginId === activeSession.expert?.pluginId &&
        entry.expertId === activeSession.expert?.expertId,
    );
    if (catalogMatch?.baseModes) return catalogMatch.baseModes;
    return { allowed: [normalizeBaseMode(activeSession.mode)] };
  }
  if (!draftSelectedExpert) return undefined;
  const catalogMatch = catalog.find(
    (entry) =>
      entry.pluginId === draftSelectedExpert.pluginId &&
      entry.expertId === draftSelectedExpert.expertId,
  );
  if (catalogMatch?.baseModes) return catalogMatch.baseModes;
  return { allowed: [normalizeBaseMode(draftBaseMode)] };
}

/**
 * Choose which confirmation card (if any) to display above the Composer:
 * - Any `pending` confirmation always takes precedence.
 * - An `interrupted` confirmation surfaces ONLY when it is the newest
 *   confirmation for the session and has not been dismissed by the user.
 */
export function selectVisibleExpertConfirmation(
  confirmations: readonly ExpertConfirmationRequest[] | undefined,
  dismissedIds: readonly string[] | undefined,
): ExpertConfirmationRequest | undefined {
  if (!confirmations || confirmations.length === 0) return undefined;
  const pending = confirmations.find((c) => c.status === "pending");
  if (pending) return pending;
  const newest = confirmations[0];
  if (
    newest &&
    newest.status === "interrupted" &&
    !(dismissedIds && dismissedIds.includes(newest.confirmationId))
  ) {
    return newest;
  }
  return undefined;
}

/** Determine whether the active session currently occupies the Host Task Slot. */
export function resolveSessionTaskSlotKind(
  session: Pick<SessionSummary, "mode" | "task"> | undefined | null,
  durableGoal: Pick<SessionGoal, "status"> | null | undefined,
): ComposerTaskKind | null {
  if (!session) return null;
  if (session.task?.kind === "plan" || session.mode === "plan") return "plan";
  if (
    (session.task?.kind === "goal" && !isGoalPhaseTerminal(session.task.phase)) ||
    session.mode === "goal" ||
    (durableGoal && (durableGoal.status === "active" || durableGoal.status === "paused"))
  ) {
    return "goal";
  }
  return null;
}

export function useComposerExpertState({
  activeSessionId,
  activeSession,
  durableGoal,
  draftMode,
  defaultMode,
}: {
  activeSessionId: string | null | undefined;
  activeSession: SessionSummary | undefined;
  durableGoal: SessionGoal | null;
  draftMode: Mode | undefined;
  defaultMode: Mode | undefined;
}) {
  const isDraft = !activeSession;
  const draftActive = useExpertsStore((s) => (isDraft ? s.draft.active : false));
  const draftBaseMode = useExpertsStore((s) => (isDraft ? s.draft.baseMode : "agent"));
  const draftSelectedExpert = useExpertsStore((s) => (isDraft ? s.draft.selectedExpert : null));
  const expertResolution = useExpertsStore((s) =>
    activeSessionId ? s.resolutions[activeSessionId] : undefined,
  );
  const expertConfirmations = useExpertsStore((s) =>
    activeSessionId ? s.confirmationsBySession[activeSessionId] : undefined,
  );
  const dismissedInterruptedIds = useExpertsStore((s) =>
    activeSessionId ? s.dismissedInterruptedBySession[activeSessionId] : undefined,
  );

  const targetBinding = activeSession ? activeSession.expert ?? null : draftSelectedExpert;
  const catalogBaseModes = useExpertsStore((s) =>
    targetBinding
      ? s.catalog.find(
          (entry) =>
            entry.pluginId === targetBinding.pluginId &&
            entry.expertId === targetBinding.expertId,
        )?.baseModes
      : undefined,
  );

  const activeExpertConfirmation = useMemo(
    () => selectVisibleExpertConfirmation(expertConfirmations, dismissedInterruptedIds),
    [expertConfirmations, dismissedInterruptedIds],
  );
  const expertConfirmationPending = useMemo(
    () => expertConfirmations?.some((c) => c.status === "pending") === true,
    [expertConfirmations],
  );
  const expertUnavailable = expertResolution?.status === "unavailable";

  const allowedBaseModes = useMemo<ExpertBaseModePolicy | undefined>(() => {
    if (activeSession) {
      if (!activeSession.expert) return undefined;
      if (expertResolution && expertResolution.status !== "unavailable") {
        return expertResolution.baseModes;
      }
      return catalogBaseModes ?? { allowed: [normalizeBaseMode(activeSession.mode)] };
    }
    if (!draftSelectedExpert) return undefined;
    return catalogBaseModes ?? { allowed: [normalizeBaseMode(draftBaseMode)] };
  }, [activeSession, expertResolution, catalogBaseModes, draftSelectedExpert, draftBaseMode]);

  const mode: Mode = activeSession
    ? activeSession.mode
    : (draftMode ?? (draftActive || draftSelectedExpert ? draftBaseMode : defaultMode) ?? "agent");

  const sessionTaskKind = useMemo(
    () => resolveSessionTaskSlotKind(activeSession, durableGoal),
    [activeSession, durableGoal],
  );

  return {
    activeExpertConfirmation,
    expertConfirmationPending,
    expertUnavailable,
    allowedBaseModes,
    mode,
    sessionTaskKind,
  };
}
