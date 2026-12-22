/**
 * Selected Session Expert chip in the bottom-left composer toolbar
 * (placed immediately to the right of the Permission picker).
 *
 * - Displays ONLY avatar (image or monogram fallback) + name (max 5 chars).
 * - Hovering (or keyboard focusing) reveals a rich portaled Expert Hover Card
 *   with full name, version, plugin origin, description, and supported modes.
 * - Unsent New Task Draft: hovering also reveals the `×` button to remove the
 *   summoned Expert.
 * - Narrow/small composer width (`<= 560px`): hides the name so only the avatar
 *   shows at rest; hovering reveals both `×` (on Draft) and the Expert Card.
 * - Persisted session with a bound Expert: shows the same compact avatar + name
 *   in read-only locked mode (no `×`, since the Expert locks after first send).
 * - Hidden on remote workspaces in v1 (D9).
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { TFunction } from "i18next";
import type { SessionExpertBinding } from "@pi-desktop/shared";
import { IconX } from "../../components/icons";
import { ExpertAvatar, expertAvatarInitial } from "./ExpertAvatar";
import { ExpertHoverCard, type ExpertCardStatus } from "./ExpertHoverCard";
import { useExpertsStore } from "./experts-store";

export { expertAvatarInitial };
export const EXPERT_CHIP_MAX_CHARS = 5;

const HOVER_OPEN_DELAY_MS = 110;
const HOVER_CLOSE_DELAY_MS = 160;

/** Clamp an Expert display label to at most 5 characters for the toolbar chip. */
export function formatExpertChipName(label: string, maxChars = EXPERT_CHIP_MAX_CHARS): string {
  const trimmed = label.trim();
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  return `${chars.slice(0, maxChars).join("").trimEnd()}…`;
}

export function ComposerExpertPicker({
  t,
  sessionId,
  boundExpert,
  remoteWorkspace,
  controlsBlocked,
}: {
  t: TFunction;
  sessionId?: string | null;
  boundExpert?: SessionExpertBinding | null;
  projectPath?: string | null;
  remoteWorkspace?: boolean;
  controlsBlocked: boolean;
  onCloseOtherMenus?: () => void;
}) {
  const isDraft = !sessionId;
  const resolution = useExpertsStore((s) =>
    sessionId ? s.resolutions[sessionId] : undefined,
  );
  const draftSelectedExpert = useExpertsStore((s) =>
    isDraft ? s.draft.selectedExpert : null,
  );
  const targetExpert = isDraft ? draftSelectedExpert : boundExpert;
  const catalogMatch = useExpertsStore((s) =>
    targetExpert
      ? s.catalog.find(
          (entry) =>
            entry.pluginId === targetExpert.pluginId &&
            entry.expertId === targetExpert.expertId,
        )
      : undefined,
  );
  const setDraftExpert = useExpertsStore((s) => s.setDraftExpert);

  const cardId = useId();
  const chipRef = useRef<HTMLSpanElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [cardOpen, setCardOpen] = useState(false);

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleOpen = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (cardOpen || openTimerRef.current !== null) return;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      setCardOpen(true);
    }, HOVER_OPEN_DELAY_MS);
  }, [cardOpen]);

  const scheduleClose = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) return;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setCardOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  }, []);

  const keepCardOpen = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setCardOpen(true);
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  useEffect(() => {
    setCardOpen(false);
    clearTimers();
  }, [
    sessionId,
    draftSelectedExpert?.pluginId,
    draftSelectedExpert?.expertId,
    boundExpert?.pluginId,
    boundExpert?.expertId,
    clearTimers,
  ]);

  useEffect(() => {
    if (!cardOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        clearTimers();
        setCardOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cardOpen, clearTimers]);

  if (remoteWorkspace) return null;

  // Persisted session: locked read-only Expert chip (avatar + name, no remove `×`).
  if (!isDraft) {
    if (!boundExpert) return null;
    const resolvedOk = resolution && resolution.status !== "unavailable" ? resolution : undefined;
    const fullLabel = resolvedOk?.label ?? catalogMatch?.label ?? boundExpert.expertId;
    const version = resolvedOk?.version ?? boundExpert.boundVersion;
    const unavailable = resolution?.status === "unavailable";
    const cardStatus: ExpertCardStatus = unavailable
      ? "unavailable"
      : resolution?.status === "upgraded"
        ? "upgraded"
        : "locked";
    const shortName = formatExpertChipName(fullLabel);
    const avatarUrl = resolvedOk?.avatarUrl ?? catalogMatch?.avatarUrl;
    const description = resolvedOk?.description ?? catalogMatch?.description;
    const pluginName = resolvedOk?.pluginName ?? catalogMatch?.pluginName;
    const baseModes = resolvedOk?.baseModes ?? catalogMatch?.baseModes;

    return (
      <>
        <span
          ref={chipRef}
          role="button"
          tabIndex={0}
          className={`composer-expert-chip is-locked${unavailable ? " is-unavailable" : ""}`}
          aria-label={t("experts.lockedTooltip", { label: fullLabel, version })}
          aria-describedby={cardOpen ? cardId : undefined}
          data-testid="composer-expert-locked"
          onMouseEnter={scheduleOpen}
          onMouseLeave={scheduleClose}
          onFocus={keepCardOpen}
          onBlur={scheduleClose}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              clearTimers();
              setCardOpen((open) => !open);
            }
          }}
        >
          <ExpertAvatar
            label={fullLabel}
            avatarUrl={avatarUrl}
            size={18}
            unavailable={unavailable}
            className="composer-expert-chip-avatar"
          />
          <span className="composer-expert-chip-name" data-testid="composer-expert-chip-name">
            {shortName}
          </span>
        </span>
        <ExpertHoverCard
          t={t}
          id={cardId}
          open={cardOpen}
          anchorRef={chipRef}
          label={fullLabel}
          version={version}
          fromVersion={resolution?.status === "upgraded" ? resolution.fromVersion : undefined}
          pluginName={pluginName}
          pluginId={boundExpert.pluginId}
          expertId={boundExpert.expertId}
          description={description}
          avatarUrl={avatarUrl}
          status={cardStatus}
          baseModes={baseModes}
          unavailableReason={resolution?.status === "unavailable" ? resolution.reason : undefined}
          onMouseEnter={keepCardOpen}
          onMouseLeave={scheduleClose}
        />
      </>
    );
  }

  // Unsent New Task Draft: only render when an Expert has been summoned via `+`.
  const selected = draftSelectedExpert;
  if (!selected) return null;

  const fullLabel = catalogMatch?.label ?? selected.expertId;
  const version = catalogMatch?.latestVersion ?? selected.boundVersion;
  const shortName = formatExpertChipName(fullLabel);
  const avatarUrl = catalogMatch?.avatarUrl;

  return (
    <>
      <span
        ref={chipRef}
        className="composer-expert-chip is-removable"
        aria-label={`${fullLabel} v${version} — ${t("experts.pickerTooltip")}`}
        aria-describedby={cardOpen ? cardId : undefined}
        data-testid="composer-expert-draft-badge"
        onMouseEnter={scheduleOpen}
        onMouseLeave={scheduleClose}
        onFocus={keepCardOpen}
        onBlur={scheduleClose}
      >
        <ExpertAvatar
          label={fullLabel}
          avatarUrl={avatarUrl}
          size={18}
          className="composer-expert-chip-avatar"
        />
        <span className="composer-expert-chip-name" data-testid="composer-expert-chip-name">
          {shortName}
        </span>
        <button
          type="button"
          className="composer-expert-chip-remove"
          aria-label={t("experts.clearExpert")}
          title={t("experts.clearExpert")}
          disabled={controlsBlocked}
          data-testid="composer-expert-draft-clear"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            clearTimers();
            setCardOpen(false);
            setDraftExpert(null);
          }}
        >
          <IconX size={11} aria-hidden="true" />
        </button>
      </span>
      <ExpertHoverCard
        t={t}
        id={cardId}
        open={cardOpen}
        anchorRef={chipRef}
        label={fullLabel}
        version={version}
        pluginName={catalogMatch?.pluginName}
        pluginId={selected.pluginId}
        expertId={selected.expertId}
        description={catalogMatch?.description}
        avatarUrl={avatarUrl}
        status="draft"
        baseModes={catalogMatch?.baseModes}
        onMouseEnter={keepCardOpen}
        onMouseLeave={scheduleClose}
      />
    </>
  );
}
