/**
 * Bottom-left `+` drop-up menu for the Composer.
 *
 * Surfaces three capabilities in one upward popover:
 * 1. Summon Expert (unsent local New Task Drafts only; lists each enabled
 *    plugin's `latest` Expert, never historical versions).
 * 2. Upload files (triggers `pickAndAttach`).
 * 3. Task mode selection (`Plan` / `Goal` — NOT Base Mode Agent/PTC), which
 *    pins/toggles the fixed row-1 col-1 leading chip without moving the caret.
 */
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import type { TFunction } from "i18next";
import { resolveBaseModeForExpert, type ExpertCatalogEntry } from "@pi-desktop/shared";
import { AnchoredMenu } from "../../../components/settings/AnchoredMenu";
import { TooltipButton } from "../../../components/ui";
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconFileText,
  IconListChecks,
  IconPlus,
  IconSparkles,
  IconTarget,
} from "../../../components/icons";
import { useAppStore } from "../../../stores/app-store";
import { ExpertAvatar } from "../../experts/ExpertAvatar";
import { useExpertsStore } from "../../experts/experts-store";
import type { ComposerTaskKind } from "./task-chip";

export type ComposerPlusMenuProps = {
  t: TFunction;
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
  controlsBlocked: boolean;
  attachmentsAllowed: boolean;
  pasting: boolean;
  sessionId?: string | null;
  projectPath?: string | null;
  remoteWorkspace?: boolean;
  activeTaskKind: ComposerTaskKind | null;
  onCloseOtherMenus: () => void;
  onUploadFiles: () => void | Promise<void>;
  onToggleTaskChip: (taskKind: ComposerTaskKind) => void;
};

export function ComposerPlusMenu({
  t,
  open,
  setOpen,
  controlsBlocked,
  attachmentsAllowed,
  pasting,
  sessionId,
  projectPath,
  remoteWorkspace,
  activeTaskKind,
  onCloseOtherMenus,
  onUploadFiles,
  onToggleTaskChip,
}: ComposerPlusMenuProps) {
  const [view, setView] = useState<"main" | "experts">("main");
  const catalog = useExpertsStore((s) => s.catalog);
  const draft = useExpertsStore((s) => s.draft);
  const refreshCatalog = useExpertsStore((s) => s.refreshCatalog);
  const setDraftExpert = useExpertsStore((s) => s.setDraftExpert);

  const isDraft = !sessionId || draft.active;
  const canSummonExpert = !remoteWorkspace && isDraft && catalog.length > 0;

  useEffect(() => {
    if (!open) setView("main");
  }, [open]);

  useEffect(() => {
    if (remoteWorkspace || !isDraft) return;
    void refreshCatalog(projectPath ?? null);
  }, [isDraft, projectPath, remoteWorkspace, refreshCatalog, open]);

  const selectedEntry = draft.selectedExpert
    ? catalog.find(
        (entry) =>
          entry.pluginId === draft.selectedExpert?.pluginId &&
          entry.expertId === draft.selectedExpert?.expertId,
      )
    : undefined;

  const selectExpert = (entry: ExpertCatalogEntry | null) => {
    setDraftExpert(entry);
    if (entry) {
      const draftConfig = useAppStore.getState().draftConfiguration;
      const preferred =
        entry.baseModes.preferred && entry.baseModes.allowed.includes(entry.baseModes.preferred)
          ? entry.baseModes.preferred
          : undefined;
      const targetBaseMode =
        preferred ??
        resolveBaseModeForExpert(
          draftConfig?.mode === "ptc" ? "ptc" : "agent",
          entry.baseModes,
        );
      if (draftConfig && targetBaseMode !== draftConfig.mode) {
        useAppStore.setState({
          draftConfiguration: { ...draftConfig, mode: targetBaseMode },
        });
      }
    }
    setOpen(false);
  };

  return (
    <AnchoredMenu
      className="composer-plus"
      open={open}
      onClose={() => setOpen(false)}
      menuClassName="composer-plus-menu"
      label={t("experts.plusMenuLabel")}
      role="menu"
      align="start"
      side="top"
      initialFocus="none"
      restoreFocus={false}
      trigger={(ref) => (
        <TooltipButton
          ref={ref}
          type="button"
          className={`icon-btn icon-btn-square ${open ? "active" : ""}`}
          tooltip={t("experts.plusMenuLabel")}
          ariaLabel={t("experts.plusMenuLabel")}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={controlsBlocked || pasting}
          data-testid="composer-plus-trigger"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onCloseOtherMenus();
            setOpen((current) => !current);
          }}
        >
          <IconPlus size={15} aria-hidden="true" />
        </TooltipButton>
      )}
    >
      <div data-testid="composer-plus-menu">
        {view === "experts" && canSummonExpert ? (
          <>
            <button
              type="button"
              className="composer-menu-back"
              data-testid="composer-plus-back"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setView("main")}
            >
              <IconChevronLeft size={13} aria-hidden="true" />
              <span>{t("experts.summonExpert")}</span>
            </button>
            <div className="composer-menu-separator" role="separator" />
            <button
              type="button"
              role="menuitemradio"
              aria-checked={!selectedEntry}
              data-expert-option="none"
              className={`composer-plus-item ${!selectedEntry ? "active" : ""}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => selectExpert(null)}
            >
              <span className="flex-1 text-left">{t("experts.none")}</span>
              {!selectedEntry ? <IconCheck size={13} aria-hidden="true" /> : null}
            </button>
            {catalog.map((entry) => {
              const active =
                selectedEntry?.pluginId === entry.pluginId &&
                selectedEntry?.expertId === entry.expertId;
              return (
                <button
                  key={`${entry.pluginId}:${entry.expertId}`}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  title={entry.description || entry.pluginName}
                  data-expert-option={`${entry.pluginId}:${entry.expertId}`}
                  className={`composer-plus-item ${active ? "active" : ""}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectExpert(entry)}
                >
                  <ExpertAvatar
                    label={entry.label}
                    avatarUrl={entry.avatarUrl}
                    size={18}
                    className="composer-expert-menu-avatar"
                  />
                  <span className="flex-1 text-left truncate">
                    <span>{entry.label}</span>
                    <span className="ml-1.5 text-xs opacity-60">v{entry.latestVersion}</span>
                  </span>
                  {active ? <IconCheck size={13} aria-hidden="true" /> : null}
                </button>
              );
            })}
          </>
        ) : (
          <>
            {canSummonExpert ? (
              <button
                type="button"
                role="menuitem"
                className="composer-plus-item"
                data-testid="composer-plus-summon-expert"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setView("experts")}
              >
                <IconSparkles size={14} aria-hidden="true" />
                <span className="flex-1 text-left">{t("experts.summonExpert")}</span>
                {selectedEntry ? (
                  <span className="composer-plus-menu-meta">{selectedEntry.label}</span>
                ) : null}
                <IconChevronRight size={13} aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              role="menuitem"
              className="composer-plus-item"
              data-testid="composer-plus-upload"
              disabled={!attachmentsAllowed || pasting}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setOpen(false);
                void onUploadFiles();
              }}
            >
              <IconFileText size={14} aria-hidden="true" />
              <span className="flex-1 text-left">{t("chat.addFiles")}</span>
            </button>
            <div className="composer-menu-separator" role="separator" />
            <div className="composer-plus-menu-section" aria-hidden="true">
              {t("experts.taskModeSection")}
            </div>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={activeTaskKind === "plan"}
              className={`composer-plus-item ${activeTaskKind === "plan" ? "active" : ""}`}
              data-testid="composer-plus-task-plan"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setOpen(false);
                onToggleTaskChip("plan");
              }}
            >
              <IconListChecks size={14} aria-hidden="true" />
              <span className="flex-1 text-left">{t("settings.modePlan")}</span>
              <span className="composer-plus-menu-meta">/plan</span>
              {activeTaskKind === "plan" ? <IconCheck size={13} aria-hidden="true" /> : null}
            </button>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={activeTaskKind === "goal"}
              className={`composer-plus-item ${activeTaskKind === "goal" ? "active" : ""}`}
              data-testid="composer-plus-task-goal"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setOpen(false);
                onToggleTaskChip("goal");
              }}
            >
              <IconTarget size={14} aria-hidden="true" />
              <span className="flex-1 text-left">{t("settings.modeGoal")}</span>
              <span className="composer-plus-menu-meta">/goal</span>
              {activeTaskKind === "goal" ? <IconCheck size={13} aria-hidden="true" /> : null}
            </button>
          </>
        )}
      </div>
    </AnchoredMenu>
  );
}
