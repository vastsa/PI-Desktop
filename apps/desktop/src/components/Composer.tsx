import { isRemoteSession, sessionAllows, usesRemoteWorkspace } from "../lib/remote-session-safety";
import { inheritedSessionModelBinding } from "../lib/session-model";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  Mode,
  PermissionMode,
} from "@pi-desktop/shared";
import {
  KEYBOARD_SHORTCUTS,
  imageGenerationBindings,
  initialThinkingLevelForBinding,
  initialThinkingLevelForUnmatchedModel,
  isImageOnlyChatModel,
  isLocalEngineBaseUrl,
  keybindingDisplayParts,
  normalizeLargePasteThreshold,
  resolveKeybinding,
  type ShortcutPlatform,
} from "@pi-desktop/shared";
import { useAppStore } from "../stores/app-store";
import { latestTurnContextInspector } from "../lib/latest-turn-context";
import { api } from "../lib/api";
import { isActivePlanExecution, isSessionInPlanDrafting, pendingRevisionPlan } from "../lib/plan-mode-state";
import { headAsk, queuedAskCount } from "../lib/pending-asks";
import type { QueuedPrompt } from "../lib/queued-prompts";
import { composerModelDisplayName, sameComposerModelId } from "../lib/composer-models";
import { sessionFastModeActive } from "../lib/fast-mode-command";
import {
  resolveComposerThinkingProvider,
} from "../lib/session-thinking";
import { ComposerAutocomplete } from "./ComposerAutocomplete";
import { AskToolCard } from "./AskToolCard";
import { ExitWritingPlan, PlanApprovalBar } from "./PlanApprovalBar";
import { TaskDock } from "./TaskDock";
import { BackgroundContinuationPause } from "../features/chat/background-tasks/BackgroundContinuationPause";
import { ModeRunStatusBar } from "../features/modes/ModeRunStatusBar";
import { useSessionModeRun } from "../features/modes/use-session-mode-run";
import { GoalBar, useSessionGoal } from "../features/goals/GoalBar";
import { ExpertUnavailableBanner } from "../features/experts/ExpertUnavailableBanner";
import { ExpertConfirmationCard } from "../features/experts/ExpertConfirmationCard";
import { useComposerExpertState } from "../features/experts/useComposerExpertState";
import {
  COMPOSER_MAX_VISIBLE_ROWS,
  COMPOSER_MIN_HEIGHT_PX,
  cssPixels,
  isPermissionMode,
  isThinkingLevel,
  thinkingLevelForProvider,
  thinkingProviderForModel,
  type ComposerPrefill,
} from "../features/chat/composer/model";
import { editorSelectionRange } from "../features/chat/composer/editor";
import { useComposerAttachments } from "../features/chat/composer/hooks/useComposerAttachments";
import { useComposerCompletions } from "../features/chat/composer/hooks/useComposerCompletions";
import { useComposerDraft } from "../features/chat/composer/hooks/useComposerDraft";
import { useComposerTaskChip } from "../features/chat/composer/hooks/useComposerTaskChip";
import { stripTaskChipFromDraft } from "../features/chat/composer/task-chip";
import { useComposerInputHistory } from "../features/chat/composer/hooks/useComposerInputHistory";
import { usePluginComposerBridge } from "../features/chat/composer/hooks/usePluginComposerBridge";
import { useComposerSuggestion } from "../features/chat/composer/hooks/useComposerSuggestion";
import { useComposerSubmit } from "../features/chat/composer/hooks/useComposerSubmit";
import { useComposerTransforms } from "../features/chat/composer/hooks/useComposerTransforms";
import { ComposerInput } from "../features/chat/composer/ComposerInput";
import { useComposerModelMenu } from "../features/chat/composer/hooks/useComposerModelMenu";
import { useVoiceInput } from "../features/voice/useVoiceInput";
import { ComposerToolbar } from "../features/chat/composer/ComposerToolbar";
import { ComposerStatus } from "../features/chat/composer/ComposerStatus";
import { useComposerPlaceholder } from "../hooks/useComposerPlaceholder";

const EMPTY_QUEUED_PROMPTS: QueuedPrompt[] = [];

export {
  THINKING_LEVELS,
  thinkingLevelForProvider,
  thinkingProviderForModel,
  type ComposerPrefill,
} from "../features/chat/composer/model";

export function Composer({
  variant = "docked",
  prefill,
}: {
  variant?: "home" | "docked";
  prefill?: ComposerPrefill | null;
}) {
  const { t } = useTranslation();
  const sendPrompt = useAppStore((s) => s.sendPrompt);
  const sendPlanRevision = useAppStore((s) => s.sendPlanRevision);
  const steerPrompt = useAppStore((s) => s.steerPrompt);
  const removeQueuedPrompt = useAppStore((s) => s.removeQueuedPrompt);
  const moveQueuedPrompt = useAppStore((s) => s.moveQueuedPrompt);
  const editQueuedPrompt = useAppStore((s) => s.editQueuedPrompt);
  const sendQueuedNow = useAppStore((s) => s.sendQueuedNow);
  const abort = useAppStore((s) => s.abort);
  const isRunning = useAppStore((s) => s.isRunning);
  const agentStatus = useAppStore((s) =>
    s.activeSessionId ? s.agentStatuses[s.activeSessionId] : undefined,
  );
  const planningState = useAppStore((s) =>
    s.activeSessionId ? s.planningStates[s.activeSessionId] : undefined,
  );
  const settings = useAppStore((s) => s.settings);
  const plugins = useAppStore((s) => s.plugins);
  const imageGenerationCandidates = useMemo(
    () => imageGenerationBindings(settings?.imageGenerationModels, settings?.imageGeneration),
    [settings?.imageGenerationModels, settings?.imageGeneration],
  );
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const durableGoal = useSessionGoal(activeSessionId);
  const activeModeRun = useSessionModeRun(activeSessionId);
  const activeSessionSummary = sessions.find(
    (session) => session.id === activeSessionId,
  );
  const capabilitySession = activeSessionSummary ?? (activeSessionId?.startsWith("remote:") ? { id: activeSessionId } : undefined);
  const composerTransforms = useMemo(
    () =>
      (sessionAllows(capabilitySession, "canUseLocalTools") ? plugins : [])
        .filter((plugin) => plugin.enabled && plugin.status === "ready")
        .flatMap((plugin) => plugin.composerTransforms ?? []),
    [plugins, activeSessionSummary, activeSessionId],
  );
  const remoteSession = isRemoteSession(capabilitySession);
  const localToolsAllowed = sessionAllows(capabilitySession, "canUseLocalTools");
  const attachmentsAllowed = sessionAllows(capabilitySession, "canAttach");
  const promptAllowed = sessionAllows(capabilitySession, "canPrompt");
  const nativeSession = activeSessionSummary?.source === "pi-native";
  const nativeReadOnly =
    nativeSession && activeSessionSummary.capabilities?.canPrompt !== true;
  const nativeInputBlocked = nativeReadOnly || !promptAllowed || ((nativeSession || remoteSession) && isRunning);
  const localWorkspacePath = useAppStore((s) => s.workspace?.path ?? "");
  const workspaceRemote = useAppStore((s) => Boolean(s.workspace?.remote));
  const workspacePath = remoteSession ? "" : localWorkspacePath;
  const providers = useAppStore((s) => s.providers);
  const providerModels = useAppStore((s) => s.providerModels);
  const liveContextWindows = useAppStore((s) => s.liveContextWindows);
  const setLiveContextWindow = useAppStore((s) => s.setLiveContextWindow);
  const liveMessages = useAppStore((s) => s.messages);
  const sessionCompactions = useAppStore((s) =>
    s.activeSessionId ? s.sessionCompactions[s.activeSessionId] : undefined,
  );
  // One inspector in the composer toolbar, always the newest turn with usage.
  const composerContextUsage = useMemo(
    () =>
      latestTurnContextInspector(
        liveMessages,
        providerModels,
        providers,
        sessionCompactions,
        activeSessionSummary,
        liveContextWindows,
      ),
    [liveMessages, providerModels, providers, sessionCompactions, activeSessionSummary, liveContextWindows],
  );
  const loadProviderModels = useAppStore((s) => s.loadProviderModels);
  useEffect(() => {
    return api.onProviderContextChanged(({ providerId, modelId, contextWindow, baseUrl, probeStartedAt }) => {
      setLiveContextWindow(providerId, modelId, contextWindow, { baseUrl, probeStartedAt });
    });
  }, [setLiveContextWindow]);
  useEffect(() => {
    const providerId = activeSessionSummary?.providerId;
    const provider = providers.find((candidate) => candidate.id === providerId);
    if (!providerId || !provider) return;
    if (!isLocalEngineBaseUrl(provider.baseUrl)) return;
    void loadProviderModels(providerId);
  }, [activeSessionSummary?.providerId, activeSessionSummary?.modelId, loadProviderModels, providers]);
  const configureActiveSession = useAppStore((s) => s.configureActiveSession);
  const showToast = useAppStore((s) => s.showToast);
  const composerPrefill = useAppStore((s) => s.composerPrefill);
  const clearComposerPrefill = useAppStore((s) => s.clearComposerPrefill);
  const planCheckpoint = useAppStore((s) =>
    s.activeSessionId ? s.planCheckpoints[s.activeSessionId] : undefined,
  );
  const pendingPlan = useAppStore((s) =>
    s.activeSessionId ? s.pendingPlans[s.activeSessionId] : undefined,
  );
  const approvalPending = planCheckpoint?.status === "pending";
  const revisionPlan = pendingRevisionPlan(activeSessionSummary, planCheckpoint, pendingPlan);
  const approvalBlocksInput = approvalPending && !revisionPlan;
  const pendingAsk = useAppStore((s) =>
    headAsk(s.pendingAsks, s.activeSessionId),
  );
  const queuedAsks = useAppStore((s) =>
    queuedAskCount(s.pendingAsks, s.activeSessionId),
  );
  const queuedPrompts = useAppStore((s) =>
    s.activeSessionId
      ? s.queuedPrompts[s.activeSessionId] ?? EMPTY_QUEUED_PROMPTS
      : EMPTY_QUEUED_PROMPTS,
  );

  const [plusOpen, setPlusOpen] = useState(false);
  const [modeOpen, setModeOpen] = useState(false);
  const [permissionOpen, setPermissionOpen] = useState(false);
  const composerTransformInvalidateRef = useRef<() => void>(() => {});
  const composerShellRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const publishedDockHeightRef = useRef(-1);

  const invalidateComposerTransforms = () => {
    composerTransformInvalidateRef.current();
  };

  const draft = useComposerDraft({
    variant,
    activeSessionId,
    workspacePath,
    sessions,
    composerPrefill,
    clearComposerPrefill,
    prefill,
    t,
    invalidateComposerTransforms,
    inputBlocked: approvalBlocksInput || nativeInputBlocked,
  });
  const {
    ref,
    draftKey,
    referenceSessionId,
    value,
    setValue,
    valueRef,
    cursor,
    setCursor,
    composing,
    setComposing,
    inputFocused,
    setInputFocused,
    activeFileReferences,
    fileReferencesRef,
    applyEditorDraft,
    snapshotReferences,
    draftSnapshot,
    draftRevision,
    clearDraftForKey,
    restoreDraftForKey,
    persistDraft,
    commitEditorDom,
    readLiveDraft,
    insertNewlineInEditor,
    handleInput,
  } = draft;
  const taskChip = useComposerTaskChip({
    draft,
    t,
    invalidateComposerTransforms,
  });
  const inputHistory = useComposerInputHistory({
    draftKey,
    referenceSessionId,
    draft,
  });

  const largePasteThreshold = normalizeLargePasteThreshold(
    settings?.largePasteThreshold,
  );
  const attachments = useComposerAttachments({
    invalidateComposerTransforms,
    inputBlocked: approvalBlocksInput || nativeSession,
    attachmentsAllowed: attachmentsAllowed && !approvalPending,
    activeSessionId,
    draftKey,
    largePasteThreshold,
    largePasteAsFile: !usesRemoteWorkspace(activeSessionSummary, activeSessionId, workspaceRemote),
    t,
    draft: {
      ref,
      valueRef,
      fileReferencesRef: draft.fileReferencesRef,
      applyEditorDraft,
      snapshotReferences,
      commitEditorDom,
    },
  });
  const {
    pasting,
    dropTargetActive,
    droppedDirectories,
    pickAndAttach,
    copySelection,
    pasteClipboardFiles,
    onComposerDragEnter,
    onComposerDragOver,
    onComposerDragLeave,
    onComposerDrop,
    openDroppedFolderAsProject,
    insertDroppedDirectoryPaths,
    dismissDroppedDirectories,
  } = attachments;
  const executionActive = isActivePlanExecution(planCheckpoint);
  const runActive = isRunning || executionActive;
  const inputBlocked = approvalBlocksInput || pasting || nativeInputBlocked;
  const controlsBlocked = approvalPending || nativeSession || !sessionAllows(capabilitySession, "canConfigureModel");
  // SubmitPlan terminates its turn. Wait for its terminal event before starting the revision.
  const sendBlocked = inputBlocked || (Boolean(revisionPlan) && isRunning);
  // Edit returns one queued row to the composer. The row is removed and its
  // captured draft becomes the input, so the input must be empty first: the
  // live read is the only current source (the draft cache is not per keystroke).
  const handleEditQueuedPrompt = (id: string) => {
    if (readLiveDraft().trim() || activeFileReferences.length) {
      showToast(t("chat.editQueuedPromptBusy"), { variant: "info" });
      return;
    }
    editQueuedPrompt(id);
  };
  const waitingForFirstResponse =
    isRunning && agentStatus?.activity?.phase === "waiting-model";
  // A plugin suggestion takes the place of ordinary guidance (ADR 0333).
  const pluginSuggestion = useComposerSuggestion();
  const suggestion = approvalPending ? null : pluginSuggestion;
  const composerPlaceholder = useComposerPlaceholder({
    activeSessionId,
    running: isRunning,
    allowIdleRotation: value.length === 0 && !composing && !revisionPlan && !suggestion,
    messages: liveMessages,
    waitingForFirstResponse,
  });
  const shortcutDefinition = KEYBOARD_SHORTCUTS.find(
    (shortcut) => shortcut.id === "openPluginLauncher",
  );
  const shortcutPlatform = (window.piDesktop?.platform ?? "darwin") as ShortcutPlatform;
  const shortcutBinding = shortcutDefinition
    ? resolveKeybinding(shortcutDefinition, settings?.keybindings, shortcutPlatform)
    : null;
  const shortcutLabel = shortcutBinding
    ? keybindingDisplayParts(shortcutBinding, shortcutPlatform).join(
        shortcutPlatform === "darwin" ? "" : "+",
      )
    : t("settings.shortcutUnbound");
  const compactHintKeys = [
    "chat.placeholderPluginShortcut",
    "chat.placeholderPluginPurpose",
    "chat.placeholderFunctionalHint",
  ] as const;
  const compactHintKey = compactHintKeys[composerPlaceholder.compactIndex % compactHintKeys.length];
  const compactHintText = t(compactHintKey, { shortcut: shortcutLabel });
  const runtimeMetrics = composerPlaceholder.metrics;
  const placeholderText = revisionPlan
    ? t("plan.revisionPrompt")
    : isRunning
      ? runtimeMetrics?.ttftMs === undefined
        ? t("chat.placeholderRuntimeWaiting")
        : runtimeMetrics.tps === undefined
          ? t("chat.placeholderRuntimeMetricsTpsWaiting", {
              seconds: (runtimeMetrics.ttftMs / 1000).toFixed(1),
            })
          : t(
              runtimeMetrics.estimated
                ? "chat.placeholderRuntimeMetricsEstimated"
                : "chat.placeholderRuntimeMetrics",
              {
                seconds: (runtimeMetrics.ttftMs / 1000).toFixed(1),
                tps: runtimeMetrics.tps,
              },
            )
      : compactHintText;
  const placeholderRotationKey = `${variant}-${composerPlaceholder.compactIndex}-${placeholderText}`;
  const textareaMetricsRef = useRef<{ lineHeight: number; verticalChrome: number } | null>(null);
  const appliedHeightRef = useRef<number | null>(null);
  const appliedOverflowRef = useRef<string | null>(null);
  useEffect(() => {
    textareaMetricsRef.current = null;
    appliedHeightRef.current = null;
    appliedOverflowRef.current = null;
  }, [variant]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let metrics = textareaMetricsRef.current;
    if (!metrics) {
      const style = window.getComputedStyle(el);
      metrics = {
        lineHeight: cssPixels(style.lineHeight) || COMPOSER_MIN_HEIGHT_PX,
        verticalChrome:
          cssPixels(style.paddingTop) +
          cssPixels(style.paddingBottom) +
          cssPixels(style.borderTopWidth) +
          cssPixels(style.borderBottomWidth),
      };
      textareaMetricsRef.current = metrics;
    }
    const maxHeight = Math.ceil(
      metrics.lineHeight * COMPOSER_MAX_VISIBLE_ROWS + metrics.verticalChrome,
    );
    const applied =
      appliedHeightRef.current !== null &&
      el.style.height === `${appliedHeightRef.current}px`
        ? appliedHeightRef.current
        : null;
    let content = applied === null ? -1 : el.scrollHeight;
    if (
      applied === null ||
      (content <= el.clientHeight && applied > COMPOSER_MIN_HEIGHT_PX)
    ) {
      el.style.height = "auto";
      content = el.scrollHeight;
    }
    const next = Math.max(COMPOSER_MIN_HEIGHT_PX, Math.min(content, maxHeight));
    const overflowY = content > maxHeight ? "auto" : "hidden";
    if (appliedHeightRef.current !== next || el.style.height !== `${next}px`) {
      el.style.height = `${next}px`;
      appliedHeightRef.current = next;
    }
    if (appliedOverflowRef.current !== overflowY) {
      el.style.overflowY = overflowY;
      appliedOverflowRef.current = overflowY;
    }
  }, [value]);


  const activeSession = activeSessionSummary;
  const draftConfiguration = useAppStore((s) => s.draftConfiguration);
  const {
    activeExpertConfirmation,
    expertConfirmationPending,
    expertUnavailable,
    allowedBaseModes,
    mode,
    sessionTaskKind,
  } = useComposerExpertState({
    activeSessionId,
    activeSession,
    durableGoal,
    draftMode: draftConfiguration?.mode,
    defaultMode: settings?.defaultMode,
  });
  // Only the builtin Plan negotiates a proposal; Goal runs as a staged mode.
  const planningLive =
    isRunning &&
    planningState === "planning" &&
    (mode === "plan" || isSessionInPlanDrafting(activeSession));
  // Permission mode (D115/D132): inherited sessions still resolve through the
  // global setting, but the composer presents only the effective mode.
  const globalPermissionMode: PermissionMode =
    settings?.defaultPermissionMode ?? "ask";
  const sessionPermissionMode: PermissionMode = activeSession
    ? isPermissionMode(activeSession.permissionMode)
      ? activeSession.permissionMode
      : "inherit"
    : isPermissionMode(draftConfiguration?.permissionMode)
      ? draftConfiguration.permissionMode
      : "inherit";
  const effectivePermissionMode: Exclude<PermissionMode, "inherit"> =
    sessionPermissionMode === "inherit"
      ? (globalPermissionMode as Exclude<PermissionMode, "inherit">)
      : sessionPermissionMode;
  const composerPermissionMode: Exclude<PermissionMode, "inherit"> =
    mode === "goal" ? "auto" : effectivePermissionMode;
  const recentModels = useAppStore((s) => s.recentModels);
  const selectedModel = remoteSession ? { providerId: activeSession?.providerId, modelId: activeSession?.modelId } : inheritedSessionModelBinding({
    draft: activeSession ?? draftConfiguration,
    settings,
    providers,
    recentModels,
    // Discovery metadata decides image-only exclusion, matching the model
    // menu and canSend below (#2253).
    discovered: providers.flatMap((candidate) => providerModels[candidate.id] ?? []),
  });
  const provider = providers.find(candidate => candidate.id === selectedModel.providerId);
  const modelId = selectedModel.modelId;
  const selectedModelCatalog = provider ? providerModels[provider.id] : undefined;
  const catalogThinkingProvider = thinkingProviderForModel(
    provider,
    modelId,
    selectedModelCatalog,
  );
  const thinkingProvider = resolveComposerThinkingProvider({
    provider,
    modelId,
    activeSession,
    catalogThinkingProvider,
  });
  const selectedBinding = provider?.models.find((candidate) =>
    sameComposerModelId(candidate.id, modelId ?? ""),
  );
  const selectedModelInfo = selectedModelCatalog?.find((candidate) =>
    sameComposerModelId(candidate.modelId, modelId ?? ""),
  );
  // A draft without a session starts at the selected model's stored default
  // thinking level, clamped onto that binding's enabled ladder.
  const draftThinkingLevel = selectedModelInfo?.catalogSource === "models.dev"
    ? initialThinkingLevelForBinding(
        selectedBinding,
        thinkingProvider?.supportedThinkingLevels,
      )
    : initialThinkingLevelForUnmatchedModel(
        selectedBinding,
        thinkingProvider?.supportedThinkingLevels,
      );
  const sessionThinkingLevel =
    activeSession?.thinkingLevel ??
    (!activeSession ? draftConfiguration?.thinkingLevel : undefined) ??
    draftThinkingLevel;
  const configuredThinkingLevel = isThinkingLevel(sessionThinkingLevel)
    ? sessionThinkingLevel
    : "off";
  const thinkingLevel = thinkingLevelForProvider(
    thinkingProvider,
    configuredThinkingLevel,
  );
  const thinkingLabel = thinkingLevel;
  const modelLabel = modelId
    ? composerModelDisplayName(provider, modelId)
    : t("chat.model");
  const modelMenu = useComposerModelMenu({
    configureActiveSession,
    mode,
    activeSessionId,
    provider,
    modelId,
    thinkingProvider,
    thinkingLevel,
    controlsBlocked,
  });
  const modelReady = remoteSession ? promptAllowed : nativeSession
    ? activeSessionSummary.capabilities?.canPrompt === true
    : !!provider &&
      provider.enabled &&
      !!modelId &&
      // Same eligibility session launch enforces: the discovered/catalog row's
      // output modalities decide, so canSend and launch cannot disagree (#2253).
      !isImageOnlyChatModel(
        imageGenerationCandidates,
        provider.id,
        modelId,
        selectedModelInfo,
      ) &&
      (provider.hasSecret || provider.authKind === "none");
  const enterToSend = settings?.enterToSend ?? true;
  const nonTaskReferences = activeFileReferences.filter((reference) => reference.kind !== "task");
  const draftBodyWithoutTaskChip = stripTaskChipFromDraft(value, activeFileReferences).value;
  const hasDraftContent = Boolean(draftBodyWithoutTaskChip.trim() || nonTaskReferences.length);

  useEffect(() => {
    if (!controlsBlocked) return;
    setPlusOpen(false);
    setModeOpen(false);
    setPermissionOpen(false);
  }, [controlsBlocked]);

  const composerTransformController = useComposerTransforms({
    transforms: composerTransforms,
    value,
    draftKey,
    activeSessionId,
    providerId: provider?.id,
    modelId,
    sendBlocked,
    activeFileReferences,
    draft: { ref, setValue, setCursor },
    showToast,
  });
  composerTransformInvalidateRef.current = composerTransformController.invalidate;

  const submitController = useComposerSubmit({
    value,
    draftKey,
    activeSessionId,
    modelReady,
    invalidateComposerTransforms,
    sendBlocked: sendBlocked || expertUnavailable,
    localCommandsAllowed: localToolsAllowed && !approvalPending && !expertUnavailable,
    steeringAllowed: sessionAllows(capabilitySession, "canSteer") && !expertConfirmationPending,
    expertConfirmationPending,
    pasting,
    activeFileReferences,
    t,
    sendPrompt: revisionPlan ? (content, draft) => sendPlanRevision(revisionPlan, content, draft) : sendPrompt,
    steerPrompt,
    sendQueuedNow,
    queuedPrompts,
    showToast,
    onActivateTaskChip: taskChip.activateTaskChip,
    recordHistory: inputHistory.record,
    draft: {
      ref,
      draftSnapshot,
      draftRevision,
      clearDraftForKey,
      restoreDraftForKey,
    },
  });
  const { submit } = submitController;

  // Both submit entry points (the composer's Enter and the toolbar's Send)
  // leave history browsing before the draft is cleared.
  const submitFromComposer = (steering?: boolean) => {
    inputHistory.exitBrowsing();
    return submit(revisionPlan ? false : steering);
  };

  // Keep the legacy listener for already-started or IPC-owned Dictation, but
  // the Composer no longer exposes a Dictation control or overlay.
  useVoiceInput({
    enabled: localToolsAllowed && import.meta.env.DEV && !!settings?.voice?.enabled,
    onTranscriptionComplete: (text) => {
      const current = readLiveDraft();
      if (!current.trim()) {
        applyEditorDraft(text, fileReferencesRef.current, text.length);
      } else {
        const next = current + " " + text;
        applyEditorDraft(next, fileReferencesRef.current, next.length);
      }
    },
  });
  const completions = useComposerCompletions({
    value,
    cursor,
    composing,
    enabled: !inputBlocked && !approvalPending && localToolsAllowed,
    agentsEnabled: mode !== "plan" && mode !== "goal",
    agentMode: mode,
    referenceSessionId,
    fileReferencesRef,
    applyEditorDraft,
    handleInput,
    invalidateComposerTransforms,
    onActivateTaskChip: taskChip.activateTaskChip,
  });

  // Plugin draft and attachment actions reach this composer while it takes input.
  usePluginComposerBridge({ ...draft, inputBlocked: inputBlocked || approvalPending, enabled: localToolsAllowed });

  // Keep the transcript's bottom reserve in sync with the composer's real
  // height (it grows with multi-line input) so the last message sits just
  // above the box instead of far below it.
  useEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    // Setting a custom property on documentElement invalidates style for the
    // whole document, so an unchanged dock height must not be republished.
    const publish = () => {
      const h = Math.round(el.getBoundingClientRect().height);
      if (h === publishedDockHeightRef.current) return;
      publishedDockHeightRef.current = h;
      document.documentElement.style.setProperty(
        "--composer-dock-height",
        `${h}px`,
      );
    };
    publish();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => ro.disconnect();
  }, [variant]);

  return (
    <div
      ref={dockRef}
      className={`composer-dock composer-dock-${variant}`}
      data-composer-dock={variant}
    >
      <div className="composer-stack">
        {/* The task tabs and continuation controls are local-session only. */}
        {activeSessionId && localToolsAllowed ? <TaskDock sessionId={activeSessionId} /> : null}
        {activeSessionId && localToolsAllowed ? <BackgroundContinuationPause key={activeSessionId} sessionId={activeSessionId} blocked={runActive || approvalPending} /> : null}
        {/* The durable goal sits above the run that carries it: the goal is the
            longer-lived thing, the run reports on this execution of it. */}
        {activeSessionId ? <GoalBar sessionId={activeSessionId} currentRun={activeModeRun} /> : null}
        {activeSessionId && (!durableGoal || activeModeRun?.modeId !== "goal") ? <ModeRunStatusBar sessionId={activeSessionId} /> : null}
        {planCheckpoint?.status === "pending" ? (
          <PlanApprovalBar proposal={planCheckpoint} />
        ) : activeSessionId && !runActive && localToolsAllowed && activeSession?.task?.kind === "plan" && activeSession.task.phase === "writing" ? (
          <ExitWritingPlan key={activeSessionId} sessionId={activeSessionId} />
        ) : null}
        {pendingAsk ? (
          <AskToolCard key={pendingAsk.requestId} request={pendingAsk} queued={queuedAsks} />
        ) : null}
        <ExpertUnavailableBanner t={t} sessionId={activeSessionId} />
        {activeExpertConfirmation ? (
          <ExpertConfirmationCard
            key={activeExpertConfirmation.confirmationId}
            t={t}
            confirmation={activeExpertConfirmation}
          />
        ) : null}
        {nativeReadOnly ? (
          <div className="composer-status" role="status">
            Native Pi session is read-only: {activeSessionSummary?.readOnlyReason ?? "continuation unavailable"}.
          </div>
        ) : null}
        <ComposerStatus
          t={t}
          queuedPrompts={queuedPrompts}
          removeQueuedPrompt={removeQueuedPrompt}
          moveQueuedPrompt={moveQueuedPrompt}
          editQueuedPrompt={handleEditQueuedPrompt}
          sendQueuedNow={sendQueuedNow}
          approvalPending={approvalPending}
          droppedDirectories={droppedDirectories}
          openDroppedFolderAsProject={openDroppedFolderAsProject}
          insertDroppedDirectoryPaths={insertDroppedDirectoryPaths}
          dismissDroppedDirectories={dismissDroppedDirectories}
        />
        <div
          ref={composerShellRef}
          className={`composer-shell${inputBlocked ? " is-gated" : ""}${
            dropTargetActive ? " is-drop-target" : ""
          }`}
          onDragEnter={onComposerDragEnter}
          onDragOver={onComposerDragOver}
          onDragLeave={onComposerDragLeave}
          onDrop={onComposerDrop}
        >
          {inputFocused ? (
            <ComposerAutocomplete
              anchorRef={composerShellRef}
              ac={completions.ac}
              onAccept={completions.acceptCompletion}
            />
          ) : null}
          <ComposerInput
            imagePreview={draft.imagePreview}
            directoryReferences={activeFileReferences.filter((reference) => reference.kind === "directory")}
            onRemoveDirectory={draft.removeDirectoryReference}
            inputRef={ref}
            value={value}
            placeholderText={placeholderText}
            placeholderKey={placeholderRotationKey}
            placeholderRotating={!isRunning && !revisionPlan}
            placeholderIndex={composerPlaceholder.compactIndex}
            inputBlocked={inputBlocked}
            pasting={pasting}
            enterToSend={enterToSend}
            runActive={runActive}
            composerAc={completions.ac}
            suggestion={suggestion}
            onCopy={copySelection}
            onPaste={pasteClipboardFiles}
            onAcceptCompletion={completions.acceptCompletion}
            onSubmit={(steering) => void submitFromComposer(steering)}
            onInsertNewline={insertNewlineInEditor}
            onInput={(source, caret, composing) => {
              inputHistory.exitBrowsing();
              completions.handleInput(source, caret, composing);
            }}
            onHistoryNavigate={inputHistory.navigate}
            onBackspaceLeadingTaskChip={taskChip.handleBackspaceLeadingTaskChip}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={(event) => {
              setComposing(false);
              draft.updateCursor(editorSelectionRange(event.currentTarget).start);
            }}
            // A dropped compositionend must not freeze the menu forever (#929).
            onSettledInput={() => draft.setComposing(false)}
            onFocus={() => setInputFocused(true)}
            onBlur={() => {
              setInputFocused(false);
              persistDraft();
            }}
          />
          <ComposerToolbar
            t={t}
            mode={mode}
            planningLive={planningLive}
            providerId={provider?.id}
            modelId={modelId}
            thinkingLevel={thinkingLevel}
            composerPermissionMode={composerPermissionMode}
            plusOpen={plusOpen}
            setPlusOpen={setPlusOpen}
            activeTaskKind={taskChip.activeTaskKind}
            sessionTaskKind={sessionTaskKind}
            onToggleTaskChip={taskChip.toggleTaskChip}
            modeOpen={modeOpen}
            setModeOpen={setModeOpen}
            permissionOpen={permissionOpen}
            setPermissionOpen={setPermissionOpen}
            controlsBlocked={controlsBlocked}
            localToolsAllowed={localToolsAllowed}
            attachmentsAllowed={attachmentsAllowed}
            boundExpert={activeSession?.expert ?? null}
            allowedBaseModes={allowedBaseModes}
            projectPath={activeSession?.projectPath ?? workspacePath}
            remoteWorkspace={usesRemoteWorkspace(activeSessionSummary, activeSessionId, workspaceRemote)}
            stopAllowed={sessionAllows(capabilitySession, "canStop")}
            pasting={pasting}
            pickAndAttach={pickAndAttach}
            configureActiveSession={configureActiveSession}
            showToast={showToast}
            modelMenu={modelMenu}
            modelLabel={modelLabel}
            thinkingLabel={thinkingLabel}
            modelFastMode={sessionFastModeActive(provider, modelId, activeSession ?? draftConfiguration)}
            contextUsage={composerContextUsage ?? null}
            value={value}
            modelReady={modelReady}
            revisingPlan={Boolean(revisionPlan)}
            sendBlocked={sendBlocked || expertUnavailable}
            composerTransforms={composerTransforms}
            activeTransformKey={composerTransformController.activeTransformKey}
            undoTransform={composerTransformController.undo?.transform ?? null}
            runComposerTransform={composerTransformController.run}
            undoComposerTransform={composerTransformController.undoLast}
            runActive={runActive}
            hasDraftContent={hasDraftContent}
            abort={abort}
            submit={submitFromComposer}
            workSessionId={activeSessionId ?? undefined}
            workSessionLabel={activeSessionSummary?.title}
          />
        </div>
      </div>
    </div>
  );
}
