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
import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type SetStateAction,
} from "react";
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

const EMPTY_CATALOG: ExpertCatalogEntry[] = [];

export type ComposerPlusMenuProps = {
  t: TFunction;
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
  controlsBlocked: boolean;
  attachmentsAllowed: boolean;
  pasting: boolean;
  runActive?: boolean;
  sessionId?: string | null;
  projectPath?: string | null;
  remoteWorkspace?: boolean;
  activeTaskKind: ComposerTaskKind | null;
  sessionTaskKind?: ComposerTaskKind | null;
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
  runActive = false,
  sessionId,
  remoteWorkspace,
  activeTaskKind,
  sessionTaskKind = null,
  onCloseOtherMenus,
  onUploadFiles,
  onToggleTaskChip,
}: ComposerPlusMenuProps) {
  const [view, setView] = useState<"main" | "experts">("main");
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const triggerButtonRef = useRef<HTMLButtonElement | null>(null);
  const menuBodyRef = useRef<HTMLDivElement | null>(null);
  const pendingSubmenuFocusRef = useRef<"experts" | "main" | null>(null);

  const isDraft = !sessionId;
  const catalog = useExpertsStore((s) =>
    isDraft && !remoteWorkspace ? s.catalog : EMPTY_CATALOG,
  );
  const selectedExpert = useExpertsStore((s) =>
    isDraft ? s.draft.selectedExpert : null,
  );
  const setDraftExpert = useExpertsStore((s) => s.setDraftExpert);

  const canSummonExpert = !remoteWorkspace && isDraft && catalog.length > 0;

  useEffect(() => {
    if (!open) {
      setView("main");
      pendingSubmenuFocusRef.current = null;
      return;
    }
    const targetView = pendingSubmenuFocusRef.current;
    if (!targetView || targetView !== view) return;
    pendingSubmenuFocusRef.current = null;
    const frame = window.requestAnimationFrame(() => {
      const container = menuBodyRef.current;
      if (!container) return;
      if (targetView === "experts") {
        const target =
          container.querySelector<HTMLButtonElement>(
            '[role="menuitemradio"][aria-checked="true"]:not(:disabled)',
          ) ??
          container.querySelector<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ??
          container.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
        target?.focus();
      } else {
        container
          .querySelector<HTMLButtonElement>('[data-testid="composer-plus-summon-expert"]:not(:disabled)')
          ?.focus();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, view]);

  const selectedEntry = selectedExpert
    ? catalog.find(
        (entry) =>
          entry.pluginId === selectedExpert.pluginId &&
          entry.expertId === selectedExpert.expertId,
      )
    : undefined;

  const planDisabled = Boolean(
    runActive || (sessionTaskKind === "goal" && activeTaskKind !== "plan"),
  );
  const goalDisabled = Boolean(
    runActive ||
      ((sessionTaskKind === "plan" || sessionTaskKind === "goal") &&
        activeTaskKind !== "goal"),
  );
  const planTitle = runActive
    ? t("experts.taskSlotBusyHint")
    : sessionTaskKind === "goal" && activeTaskKind !== "plan"
      ? t("errors.TASK_SLOT_OCCUPIED")
      : undefined;
  const goalTitle = runActive
    ? t("experts.taskSlotBusyHint")
    : (sessionTaskKind === "plan" || sessionTaskKind === "goal") && activeTaskKind !== "goal"
      ? t("errors.TASK_SLOT_OCCUPIED")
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

  const openExpertsSubmenu = (focusIntoSubmenu: boolean) => {
    if (!canSummonExpert) return;
    if (focusIntoSubmenu) pendingSubmenuFocusRef.current = "experts";
    setView("experts");
  };

  const closeExpertsSubmenu = (focusBackToTrigger: boolean) => {
    if (focusBackToTrigger) pendingSubmenuFocusRef.current = "main";
    setView("main");
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setKeyboardOpen(true);
      setOpen(false);
      triggerButtonRef.current?.focus();
      return;
    }
    if (event.key === "ArrowRight") {
      if (
        view === "main" &&
        canSummonExpert &&
        (event.target as HTMLElement | null)?.closest('[data-testid="composer-plus-summon-expert"]')
      ) {
        event.preventDefault();
        openExpertsSubmenu(true);
      }
      return;
    }
    if (event.key === "ArrowLeft") {
      if (view === "experts") {
        event.preventDefault();
        closeExpertsSubmenu(true);
      }
      return;
    }
    if (!(["ArrowDown", "ArrowUp", "Home", "End"] as string[]).includes(event.key)) {
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)',
      ),
    );
    if (!items.length) return;
    event.preventDefault();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = current;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else if (event.key === "ArrowDown") {
      next = current < 0 ? 0 : (current + 1) % items.length;
    } else if (event.key === "ArrowUp") {
      next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
    }
    items[next]?.focus();
  };

  return (
    <AnchoredMenu
      className="composer-plus"
      open={open}
      onClose={() => setOpen(false)}
      anchorRef={triggerButtonRef}
      menuClassName="composer-plus-menu"
      label={t("experts.plusMenuLabel")}
      role="menu"
      align="start"
      side="top"
      initialFocus={keyboardOpen ? "selected" : "none"}
      restoreFocus={keyboardOpen}
      onMenuKeyDown={onMenuKeyDown}
      trigger={() => (
        <TooltipButton
          ref={triggerButtonRef}
          type="button"
          className={`icon-btn icon-btn-square ${open ? "active" : ""}`}
          tooltip={t("experts.plusMenuLabel")}
          ariaLabel={t("experts.plusMenuLabel")}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={controlsBlocked || pasting}
          data-testid="composer-plus-trigger"
          onMouseDown={(event) => {
            event.preventDefault();
            setKeyboardOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              onCloseOtherMenus();
              setKeyboardOpen(true);
              setOpen(true);
            }
          }}
          onClick={(event) => {
            setKeyboardOpen(event.detail === 0);
            onCloseOtherMenus();
            setOpen((current) => !current);
          }}
        >
          <IconPlus size={15} aria-hidden="true" />
        </TooltipButton>
      )}
    >
      <div ref={menuBodyRef} data-testid="composer-plus-menu">
        {view === "experts" && canSummonExpert ? (
          <>
            <button
              type="button"
              role="menuitem"
              className="composer-menu-back"
              data-testid="composer-plus-back"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => closeExpertsSubmenu(event.detail === 0 || keyboardOpen)}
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
                aria-haspopup="menu"
                aria-expanded={false}
                className="composer-plus-item"
                data-testid="composer-plus-summon-expert"
                onMouseDown={(event) => event.preventDefault()}
                onClick={(event) => openExpertsSubmenu(event.detail === 0 || keyboardOpen)}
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
                setKeyboardOpen(false);
                setOpen(false);
                void onUploadFiles();
              }}
            >
              <IconFileText size={14} aria-hidden="true" />
              <span className="flex-1 text-left">{t("chat.addFiles")}</span>
            </button>
            {!remoteWorkspace ? (
              <>
                <div className="composer-menu-separator" role="separator" />
                <div className="composer-plus-menu-section" aria-hidden="true">
                  {t("experts.taskModeSection")}
                </div>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={activeTaskKind === "plan"}
                  disabled={planDisabled}
                  title={planTitle}
                  className={`composer-plus-item ${activeTaskKind === "plan" ? "active" : ""}`}
                  data-testid="composer-plus-task-plan"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setKeyboardOpen(false);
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
                  disabled={goalDisabled}
                  title={goalTitle}
                  className={`composer-plus-item ${activeTaskKind === "goal" ? "active" : ""}`}
                  data-testid="composer-plus-task-goal"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setKeyboardOpen(false);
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
            ) : null}
          </>
        )}
      </div>
    </AnchoredMenu>
  );
}
