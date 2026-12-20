import { ModelSwitchIndicator } from "./ModelSwitchIndicator";
import type { Dispatch, SetStateAction } from "react";
import type { TFunction } from "i18next";
import {
  keybindingDisplayParts,
  type Mode,
  type PermissionMode,
  type ShortcutPlatform,
  type SessionThinkingLevel,
  type PluginComposerTransformMeta,
} from "@pi-desktop/shared";
import { type AppState, useAppStore } from "../../../stores/app-store";
import { ComposerModePicker } from "./ComposerModePicker";
import { modeErrorCode, modeErrorMessage } from "../../modes/mode-run-model";
import { refreshModeRun } from "../../modes/modes-sync";
import { useModesStore } from "../../modes/modes-store";
import { ComposerPermissionPicker } from "./ComposerPermissionPicker";
import { ContextUsageInspector } from "../../../components/ContextUsageInspector";
import { ComposerControlSlots } from "./ComposerControlSlots";
import { TooltipButton } from "../../../components/ui";
import {
  IconArrowUp,
  IconPlus,
  IconSparkles,
  IconStop,
  IconUndo2,
} from "../../../components/icons";
import { LiveVoiceControls } from "../../voice/live/LiveVoiceControls";
import { ComputerUseIndicator } from "../../computer-use/ComputerUseIndicator";
import { ComposerModelPicker } from "./ComposerModelPicker";
import type { useComposerModelMenu } from "./hooks/useComposerModelMenu";
import { useLiveSubagentsPassive, useLiveSubagentsStore } from "../subagents/live-subagents-store";

function interruptStageTarget(sessionId: string | undefined) {
  const runs = sessionId ? useModesStore.getState().runs[sessionId] ?? [] : [];
  const run = runs.find((row) => row.activeTurnId) ?? runs.find((row) => row.state === "running" && !row.workflowDecision);
  return run?.composition ? {
    runId: run.id, stageId: run.stageId, expectedRevision: run.revision,
    ...(run.activeTurnId ? { turnId: run.activeTurnId } : {}),
  } : undefined;
}

type ModelMenuController = ReturnType<typeof useComposerModelMenu>;
type ContextUsage = Parameters<typeof ContextUsageInspector>[0];

export type ComposerToolbarProps = {
  t: TFunction;
  mode: Mode;
  modePending?: boolean;
  planningLive: boolean;
  providerId?: string;
  modelId?: string;
  thinkingLevel: SessionThinkingLevel;
  composerPermissionMode: Exclude<PermissionMode, "inherit">;
  modeOpen: boolean;
  setModeOpen: Dispatch<SetStateAction<boolean>>;
  permissionOpen: boolean;
  setPermissionOpen: Dispatch<SetStateAction<boolean>>;
  controlsBlocked: boolean;
  localToolsAllowed?: boolean;
  attachmentsAllowed?: boolean;
  stopAllowed?: boolean;
  pasting: boolean;
  pickAndAttach: () => Promise<void>;
  configureActiveSession: AppState["configureActiveSession"];
  showToast: AppState["showToast"];
  modelMenu: ModelMenuController;
  modelLabel: string;
  thinkingLabel: string;
  /** The selected model asks for OpenAI's priority tier (ADR 0334). */
  modelFastMode?: boolean;
  contextUsage: ContextUsage | null;
  value: string;
  modelReady: boolean;
  revisingPlan?: boolean;
  sendBlocked: boolean;
  composerTransforms: PluginComposerTransformMeta[];
  activeTransformKey: string | null;
  undoTransform: PluginComposerTransformMeta | null;
  runComposerTransform: (transform: PluginComposerTransformMeta) => Promise<void>;
  undoComposerTransform: () => void;
  runActive: boolean;
  hasDraftContent: boolean;
  abort: AppState["abort"];
  submit: () => Promise<void>;
  workSessionId?: string;
  workSessionLabel?: string;
};

/** Composer controls: mode, permission, model, plugin actions, and send/stop. */
export function ComposerToolbar({
  t,
  mode,
  modePending,
  planningLive,
  providerId,
  modelId,
  thinkingLevel,
  composerPermissionMode,
  modeOpen,
  setModeOpen,
  permissionOpen,
  setPermissionOpen,
  controlsBlocked,
  localToolsAllowed = true,
  attachmentsAllowed = true,
  stopAllowed = true,
  pasting,
  pickAndAttach,
  configureActiveSession,
  showToast,
  modelMenu,
  modelLabel,
  thinkingLabel,
  modelFastMode = false,
  contextUsage,
  value,
  modelReady,
  revisingPlan,
  sendBlocked,
  composerTransforms,
  activeTransformKey,
  undoTransform,
  runComposerTransform,
  undoComposerTransform,
  runActive,
  hasDraftContent,
  abort,
  submit,
  workSessionId,
}: ComposerToolbarProps) {
  const platform = (window.piDesktop?.platform ?? "darwin") as ShortcutPlatform;
  const steeringShortcut = keybindingDisplayParts("Alt+Enter", platform).join("+");
  return (
    <div className="composer-toolbar">
      <div className="composer-left">
        <div className="composer-plus">
          <TooltipButton
            type="button"
            className="icon-btn icon-btn-square"
            tooltip={t("chat.addFiles")}
            ariaLabel={t("chat.addFiles")}
            disabled={controlsBlocked || pasting || !attachmentsAllowed}
            onClick={() => {
              setPermissionOpen(false);
              void pickAndAttach();
            }}
          >
            <IconPlus size={15} aria-hidden="true" />
          </TooltipButton>
        </div>
        {localToolsAllowed ? <LiveVoiceControls t={t} workSessionId={workSessionId} /> : null}
        {localToolsAllowed ? (
          <ComputerUseIndicator sessionId={workSessionId ?? null} abort={abort} />
        ) : null}
        <ComposerModePicker
          t={t}
          mode={mode}
          modePending={modePending}
          planningLive={planningLive}
          open={modeOpen}
          setOpen={setModeOpen}
          controlsBlocked={controlsBlocked}
          onCloseOtherMenus={() => {
            modelMenu.setOpen(false);
            setPermissionOpen(false);
          }}
          onSelect={async (next) => {
            try {
              await configureActiveSession({
                mode: next,
                providerId,
                modelId,
                thinkingLevel,
              });
            } catch (error) {
              // MODE_RUN_ACTIVE / MODE_NOT_FOUND are named, not shown raw.
              showToast(modeErrorMessage(t, error), {
                variant: "error",
              });
            }
          }}
        />
        <ComposerPermissionPicker t={t} mode={mode}
          composerPermissionMode={composerPermissionMode}
          permissionOpen={permissionOpen} setPermissionOpen={setPermissionOpen}
          controlsBlocked={controlsBlocked}
          onCloseOtherMenus={() => {
            modelMenu.setOpen(false);
            setModeOpen(false);
          }}
          onSelect={async (candidate) => {
                try {
                  await configureActiveSession({
                    mode,
                    providerId,
                    modelId,
                    thinkingLevel,
                    permissionMode: candidate,
                  });
                } catch (error) {
                  showToast(error instanceof Error ? error.message : String(error), {
                    variant: "error",
                  });
                }
          }} />
        {localToolsAllowed ? <ComposerControlSlots side="left" /> : null}
      </div>

      <div className="composer-right">
        {localToolsAllowed ? <ComposerControlSlots side="right" /> : null}
        {contextUsage ? <ContextUsageInspector {...contextUsage} /> : null}
        <ModelSwitchIndicator sessionId={workSessionId} />
        <ComposerModelPicker
          t={t}
          controller={modelMenu}
          modelLabel={modelLabel}
          thinkingLabel={thinkingLabel}
          fastMode={modelFastMode}
          thinkingLevel={thinkingLevel}
          selectedProviderId={providerId}
          selectedModelId={modelId}
          controlsBlocked={controlsBlocked}
          onCloseOtherMenus={() => setPermissionOpen(false)}
          onOpenModelSettings={() => useAppStore.getState().setSettingsTab("agent")}
        />
        {composerTransforms.map((transform) => {
          const key = `${transform.pluginId}/${transform.id}`;
          const isActive = activeTransformKey === key;
          return (
          <TooltipButton
            key={key}
            type="button"
            className={`icon-btn icon-btn-square composer-plugin-transform-btn${isActive ? " is-loading" : ""}`}
            tooltip={transform.title}
            ariaLabel={transform.title}
            aria-busy={isActive}
            disabled={
              !value.trim() ||
              value.trim().startsWith("/") ||
              controlsBlocked ||
              sendBlocked ||
              pasting ||
              activeTransformKey !== null
            }
            onClick={() => void runComposerTransform(transform)}
          >
            {isActive ? <span className="tool-spinner" aria-hidden="true" /> : <IconSparkles size={15} aria-hidden="true" />}
          </TooltipButton>
          );
        })}
        {undoTransform ? (
          <TooltipButton
            type="button"
            className="icon-btn icon-btn-square composer-plugin-transform-undo"
            tooltip={undoTransform.undoTitle}
            ariaLabel={undoTransform.undoTitle}
            disabled={controlsBlocked}
            onClick={undoComposerTransform}
          >
            <IconUndo2 size={15} aria-hidden="true" />
          </TooltipButton>
        ) : null}
        <StopAllButton
          t={t}
          sessionId={workSessionId}
          stopAllowed={stopAllowed}
          abort={abort}
          showToast={showToast}
        />
        {runActive && !hasDraftContent ? (
          <TooltipButton
            type="button"
            className="stop-btn"
            tooltip={t("chat.stopGenerating")}
            ariaLabel={t("chat.stopGenerating")}
            disabled={!stopAllowed}
            onClick={() => void abort("turn", interruptStageTarget(workSessionId)).catch((error) => {
              if (workSessionId && modeErrorCode(error) === "MODE_REVISION_CONFLICT") {
                void refreshModeRun(workSessionId).catch((failure) => showToast(modeErrorMessage(t, failure), { variant: "error" }));
              }
              showToast(modeErrorMessage(t, error), { variant: "error" });
            })}
          >
            <IconStop size={14} />
          </TooltipButton>
        ) : revisingPlan ? (
          <TooltipButton
            type="button"
            className="btn btn-primary composer-plan-revision"
            tooltip={t("plan.sendRevision")}
            data-testid="send-plan-revision"
            disabled={!hasDraftContent || sendBlocked || !modelReady}
            onClick={() => void submit()}
          >
            <span>{t("plan.sendRevision")}</span>
            <IconArrowUp size={16} aria-hidden="true" />
          </TooltipButton>
        ) : (
          <TooltipButton
            type="button"
            className="send-btn"
            ariaLabel={modelReady ? t("chat.send") : t("settings.addProvider")}
            tooltip={
              runActive
                ? t("chat.sendWhileRunning", { shortcut: steeringShortcut })
                : modelReady
                  ? t("chat.send")
                  : t("settings.addProvider")
            }
            disabled={
              !hasDraftContent ||
              sendBlocked ||
              (!modelReady && !value.trim().startsWith("/"))
            }
            onClick={() => void submit()}
          >
            <IconArrowUp size={15} />
          </TooltipButton>
        )}
      </div>
    </div>
  );
}

function StopAllButton({
  t,
  sessionId,
  stopAllowed,
  abort,
  showToast,
}: {
  t: TFunction;
  sessionId?: string;
  stopAllowed?: boolean;
  abort: AppState["abort"];
  showToast: AppState["showToast"];
}) {
  const liveSubagents = useLiveSubagentsPassive(sessionId);
  const runningSubagents = liveSubagents.filter((item) => item.status === "running").length;
  const runningBash = useLiveSubagentsStore((state) =>
    sessionId ? (state.runningBashBySession[sessionId] ?? 0) : 0,
  );
  const backgroundCount = runningSubagents + runningBash;
  if (backgroundCount === 0) return null;

  return (
    <TooltipButton
      type="button"
      className="composer-stop-all-btn"
      tooltip={t("chat.stopAllTooltip")}
      ariaLabel={t("chat.stopAll")}
      disabled={!stopAllowed}
      onClick={() =>
        void abort("all", interruptStageTarget(sessionId)).catch((error) => {
          if (sessionId && modeErrorCode(error) === "MODE_REVISION_CONFLICT") {
            void refreshModeRun(sessionId).catch((failure) => showToast(modeErrorMessage(t, failure), { variant: "error" }));
          }
          showToast(modeErrorMessage(t, error), { variant: "error" });
        })
      }
    >
      <IconStop size={12} aria-hidden="true" />
      <span>{t("chat.stopAll")}</span>
    </TooltipButton>
  );
}
