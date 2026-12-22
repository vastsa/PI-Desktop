import type { Dispatch, SetStateAction } from "react";
import type { TFunction } from "i18next";
import { BASE_MODE_IDS, normalizeBaseMode, type BaseMode, type ExpertBaseModePolicy, type Mode } from "@pi-desktop/shared";
import { AnchoredMenu } from "../../../components/settings/AnchoredMenu";
import { TooltipButton } from "../../../components/ui";
import { IconCheck, IconChevronDown } from "../../../components/icons";
import { useModesStore } from "../../modes/modes-store";
import {
  modeDisplayLabel,
  type UserModePickerEntry,
} from "../../modes/mode-picker-model";
import { ModeIcon } from "./ComposerModeIcon";
import "../../../styles/modes.css";

/**
 * Orthogonal Base Mode picker (`Agent | PTC`, D4 & D7).
 * Plan and Goal are exclusive Host Tasks started via `/plan` and `/goal`,
 * never Base Modes; custom `~/.pi/modes` are retired in favor of Session Experts.
 */
export function ComposerModePicker({
  t,
  mode,
  planningLive,
  open,
  setOpen,
  controlsBlocked,
  allowedBaseModes,
  onCloseOtherMenus,
  onSelect,
}: {
  t: TFunction;
  mode: Mode;
  planningLive: boolean;
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
  controlsBlocked: boolean;
  allowedBaseModes?: ExpertBaseModePolicy | null;
  onCloseOtherMenus: () => void;
  onSelect: (mode: BaseMode) => void | Promise<void>;
}) {
  const catalog = useModesStore((state) => state.catalog);
  const effectiveBaseMode: BaseMode = normalizeBaseMode(mode);
  const label = modeDisplayLabel(t, effectiveBaseMode, catalog);
  const planningCopy = t("plan.planning");
  return (
    <AnchoredMenu
      className="composer-mode"
      open={open}
      onClose={() => setOpen(false)}
      menuClassName="composer-mode-menu"
      label={t("settings.mode")}
      role="menu"
      align="start"
      side="top"
      trigger={(ref) => (
        <TooltipButton
          ref={ref}
          type="button"
          className={`icon-btn mode-chip composer-mode-chip ${open ? "active" : ""}`}
          data-mode={effectiveBaseMode}
          data-planning={planningLive ? "true" : undefined}
          tooltip={planningLive ? planningCopy : effectiveBaseMode === "ptc" ? t("settings.modePtcDesc") : t("settings.mode")}
          ariaLabel={
            planningLive
              ? `${t("settings.mode")}: ${label}. ${planningCopy}`
              : `${t("settings.mode")}: ${label}`
          }
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={controlsBlocked}
          onClick={() => {
            onCloseOtherMenus();
            setOpen((current) => !current);
          }}
        >
          <span className="composer-mode-chip-face" key={effectiveBaseMode}>
            <ModeIcon mode={effectiveBaseMode} staged={false} />
            <span className="composer-mode-chip-label text-sm">{label}</span>
          </span>
          <IconChevronDown
            size={12}
            aria-hidden="true"
            className="composer-mode-chip-caret"
          />
        </TooltipButton>
      )}
    >
      {BASE_MODE_IDS.map((candidate) => {
        const restricted = Boolean(
          allowedBaseModes &&
            allowedBaseModes.allowed.length > 0 &&
            !allowedBaseModes.allowed.includes(candidate),
        );
        return (
          <button
            key={candidate}
            type="button"
            role="menuitemradio"
            aria-checked={effectiveBaseMode === candidate}
            title={
              restricted
                ? t("experts.baseModeRestricted")
                : candidate === "ptc"
                  ? t("settings.modePtcDesc")
                  : undefined
            }
            disabled={controlsBlocked || restricted}
            className={`composer-plus-item ${effectiveBaseMode === candidate ? "active" : ""}`}
            onClick={async () => {
              setOpen(false);
              await onSelect(candidate);
            }}
          >
            <span className="flex-1 text-left">{modeDisplayLabel(t, candidate, catalog)}</span>
            {effectiveBaseMode === candidate ? <IconCheck size={13} /> : null}
          </button>
        );
      })}
    </AnchoredMenu>
  );
}

/**
 * The user's modes under the builtins. Labels are shown as written; the
 * description is the tooltip. An unavailable mode stays visible but cannot be
 * chosen, and its first diagnostic says why.
 */
export function ComposerUserModeItems({
  t,
  mode,
  entries,
  controlsBlocked,
  onPick,
}: {
  t: TFunction;
  mode: Mode;
  entries: readonly UserModePickerEntry[];
  controlsBlocked: boolean;
  onPick: (mode: Mode) => void | Promise<void>;
}) {
  if (entries.length === 0) return null;
  return (
    <>
      <div className="composer-menu-separator" role="separator" />
      <div className="composer-mode-menu-group" aria-hidden="true">
        {t("modes.picker.custom")}
      </div>
      {entries.map((entry) => {
        const unavailable = !entry.available;
        const title = unavailable
          ? entry.reason
            ? `${t("modes.picker.unavailable")}: ${entry.reason}`
            : t("modes.picker.unavailable")
          : entry.description || undefined;
        return (
          <button
            key={entry.id}
            type="button"
            role="menuitemradio"
            aria-checked={mode === entry.id}
            // Not `disabled`: a disabled button shows no tooltip, and the
            // tooltip is where the diagnostic is read.
            aria-disabled={unavailable || undefined}
            disabled={controlsBlocked}
            title={title}
            data-mode-id={entry.id}
            className={`composer-plus-item ${mode === entry.id ? "active" : ""}`}
            onClick={() => {
              if (unavailable) return;
              void onPick(entry.id);
            }}
          >
            <span className="composer-mode-item-label flex-1 text-left">{entry.label}</span>
            {unavailable ? (
              <span className="composer-mode-item-note">{t("modes.picker.unavailable")}</span>
            ) : mode === entry.id ? (
              <IconCheck size={13} />
            ) : null}
          </button>
        );
      })}
    </>
  );
}
