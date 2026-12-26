/**
 * Portaled floating hover card anchored above the composer's selected Expert
 * chip. Displays the full untruncated Expert identity (image avatar, name,
 * version, plugin source, lifecycle status, description, and supported Base
 * Modes) in both normal and narrow/small-window layouts.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import type { ExpertBaseModePolicy, ExpertUnavailableReason } from "@pi-desktop/shared";
import { portalToBody } from "../../lib/portal-visibility";
import { ExpertAvatar } from "./ExpertAvatar";

const CARD_GAP = 8;
const VIEWPORT_MARGIN = 10;

export type ExpertCardStatus = "draft" | "locked" | "upgraded" | "unavailable";

export type ExpertHoverCardProps = {
  t: TFunction;
  id?: string;
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  label: string;
  version: string;
  fromVersion?: string;
  pluginName?: string;
  pluginId: string;
  expertId: string;
  description?: string;
  avatarUrl?: string;
  status: ExpertCardStatus;
  baseModes?: ExpertBaseModePolicy;
  unavailableReason?: ExpertUnavailableReason;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
};

export function ExpertHoverCard(props: ExpertHoverCardProps) {
  const { id, open, anchorRef, label, version, description, status, onMouseEnter, onMouseLeave } = props;
  const cardRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const measure = useCallback(() => {
    const anchor = anchorRef.current;
    const card = cardRef.current;
    if (!anchor || !card) return;
    const anchorRect = anchor.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    const cardWidth = cardRect.width || 288;
    const cardHeight = cardRect.height || 140;

    let left = anchorRect.left;
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - cardWidth - VIEWPORT_MARGIN);
    left = Math.min(Math.max(VIEWPORT_MARGIN, left), maxLeft);

    let top = anchorRect.top - cardHeight - CARD_GAP;
    if (top < VIEWPORT_MARGIN) {
      top = Math.max(
        VIEWPORT_MARGIN,
        Math.min(
          window.innerHeight - cardHeight - VIEWPORT_MARGIN,
          anchorRect.bottom + CARD_GAP,
        ),
      );
    }
    const nextTop = Math.max(VIEWPORT_MARGIN, Math.round(top));
    const nextLeft = Math.round(left);
    setPos((prev) =>
      prev && prev.top === nextTop && prev.left === nextLeft
        ? prev
        : { top: nextTop, left: nextLeft },
    );
  }, [anchorRef]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    measure();
  }, [open, measure, label, version, description, status]);

  useEffect(() => {
    if (!open) return;
    let frame: number | null = null;
    const reposition = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        measure();
      });
    };
    window.addEventListener("resize", reposition, { passive: true });
    window.addEventListener("scroll", reposition, { capture: true, passive: true });
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open, measure]);

  if (!open) return null;

  const unavailable = status === "unavailable";
  return portalToBody(
    <div
      ref={cardRef}
      id={id}
      role="tooltip"
      className={`composer-expert-hover-card${pos ? " is-open" : ""}${unavailable ? " is-unavailable" : ""}`}
      style={pos ? { top: `${pos.top}px`, left: `${pos.left}px` } : undefined}
      data-testid="composer-expert-card"
      data-expert-status={status}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <ExpertCardContent {...props} />
    </div>,
  );
}

/** Pure presentation, independent of portal positioning and hover ownership. */
export function ExpertCardContent({
  t,
  label,
  version,
  fromVersion,
  pluginName,
  pluginId,
  expertId,
  description,
  avatarUrl,
  status,
  baseModes,
  unavailableReason,
}: Omit<ExpertHoverCardProps, "id" | "open" | "anchorRef" | "onMouseEnter" | "onMouseLeave">) {
  const unavailable = status === "unavailable";
  const sourceLabel = pluginName || pluginId;
  const statusText =
    status === "draft"
      ? t("experts.cardDraftStatus")
      : status === "upgraded"
        ? t("experts.cardUpgradeStatus", { to: version })
        : status === "unavailable"
          ? t("experts.unavailableBadge")
          : t("experts.cardLockedStatus");

  const unavailableDetail =
    unavailableReason === "plugin_disabled"
      ? t("experts.unavailablePluginDisabled", { pluginId })
      : unavailableReason === "expert_removed"
        ? t("experts.unavailableRemoved", { pluginId, expertId })
        : t("experts.unavailablePluginUninstalled", { pluginId });

  const bodyText = unavailable
    ? unavailableDetail
    : description?.trim() || t("experts.cardNoDescription", { plugin: sourceLabel });

  const allowedModes = baseModes?.allowed ?? [];
  const versionText =
    status === "upgraded" && fromVersion ? `v${fromVersion} → v${version}` : `v${version}`;

  return (
    <>
      <div className="composer-expert-card-header">
        <ExpertAvatar
          label={label}
          avatarUrl={avatarUrl}
          size={36}
          unavailable={unavailable}
          className="composer-expert-card-avatar"
        />
        <div className="composer-expert-card-heading">
          <div className="composer-expert-card-title-row">
            <span className="composer-expert-card-name" data-testid="composer-expert-card-name">
              {label}
            </span>
            <span className="composer-expert-card-version" data-testid="composer-expert-card-version">
              {versionText}
            </span>
          </div>
          <div className="composer-expert-card-meta-row">
            <span className="composer-expert-card-plugin">
              {t("experts.cardFromPlugin", { plugin: sourceLabel })}
            </span>
            <span className={`composer-expert-card-status is-${status}`}>
              {statusText}
            </span>
          </div>
        </div>
      </div>

      <p className="composer-expert-card-desc" data-testid="composer-expert-card-desc">
        {bodyText}
      </p>

      {!unavailable && allowedModes.length > 0 ? (
        <div className="composer-expert-card-footer">
          <span className="composer-expert-card-modes-label">
            {t("experts.cardModesLabel")}
          </span>
          <div className="composer-expert-card-modes" data-testid="composer-expert-card-modes">
            {allowedModes.map((mode) => (
              <span
                key={mode}
                className={`composer-expert-card-mode-pill${baseModes?.preferred === mode ? " is-preferred" : ""}`}
              >
                {mode === "ptc" ? t("settings.modePtc") : t("settings.modeAgent")}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {status === "draft" ? (
        <div className="composer-expert-card-hint">{t("experts.cardDraftHint")}</div>
      ) : null}
    </>
  );
}
