import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { portalToBody } from "../lib/portal-visibility";
import { useTranslation } from "react-i18next";
import {
  formatCompactTokenCount,
  type MessageUsage,
  type UiMessage,
} from "@pi-desktop/shared";
import { useAppStore } from "../stores/app-store";
import { formatToolDuration } from "../lib/tool-display";
import { SegmentedControl, TooltipButton } from "./ui";
import { UsageDetails } from "../features/chat/context-usage/UsageDetails";
import {
  aggregateToolTokenUsage,
  composerContextUsage,
  calculateTokenRate,
  contextOccupancyTokens,
  autoCompactLine,
  contextUsageLevel,
  contextUsageView,
  resolveContextUsageDisplay,
} from "../lib/context-usage";
import {
  placeContextInspector,
  type ContextInspectorPlacement,
} from "../lib/context-inspector-position";
import { useSessionTiming } from "../features/chat/context-usage/useSessionTiming";
import { ContextCostKpis } from "../features/chat/context-usage/ContextCostKpis";

const CONTEXT_RING_RADIUS = 9;
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS;

export function ContextUsageInspector({
  usage,
  turnUsage,
  legacyUsage,
  contextWindow,
  contextWindowEstimated = false,
  ceilingContextWindow,
  contextWindowPercent,
  inputLimit,
  tools,
  responseDurationMs,
  responseOutputTokens,
  responseOutputEstimated = false,
  compactedContextTokens,
}: {
  usage: MessageUsage;
  turnUsage: MessageUsage;
  legacyUsage?: MessageUsage[];
  contextWindow: number;
  contextWindowEstimated?: boolean;
  ceilingContextWindow?: number;
  contextWindowPercent?: number;
  inputLimit?: number;
  tools: UiMessage[];
  responseDurationMs?: number;
  responseOutputTokens?: number;
  responseOutputEstimated?: boolean;
  compactedContextTokens?: number;
}) {
  const { t } = useTranslation();
  const panelId = useId();
  // The transcript shows one row per compaction; the inspector adds what those
  // rows cannot — how much of the model context the newest summary occupies.
  const compaction = useAppStore((state) =>
    state.activeSessionId
      ? state.sessionCompactions[state.activeSessionId]?.at(-1)
      : undefined,
  );
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [popoverPosition, setPopoverPosition] =
    useState<ContextInspectorPlacement | null>(null);
  const sessionId = useAppStore((state) => state.activeSessionId);
  const session = useAppStore((state) =>
    state.sessions.find((candidate) => candidate.id === state.activeSessionId),
  );
  const sessionMessages = useAppStore((state) => state.messages);
  const sessionHistory = useAppStore((state) =>
    state.activeSessionId
      ? state.sessionHistory[state.activeSessionId]
      : undefined,
  );
  const isSessionRunning = useAppStore((state) =>
    state.activeSessionId
      ? state.runningSessions[state.activeSessionId] ?? state.isRunning
      : false,
  );
  const modelRequestActivity = useAppStore((state) =>
    state.activeSessionId
      ? state.agentStatuses[state.activeSessionId]?.activity
      : undefined,
  );
  const sessionTiming = useSessionTiming({
    enabled: open,
    session,
    sessionId,
    messages: sessionMessages,
    history: sessionHistory,
    isRunning: isSessionRunning,
    modelRequestActivity,
  });
  const context = composerContextUsage({
    usage,
    contextWindow,
    compactedContextTokens,
  });
  // The display preference flips the leading figure only; capacity colors
  // still follow remaining space so the warning state keeps one meaning.
  const usageDisplay = useAppStore((state) =>
    resolveContextUsageDisplay(state.settings?.contextUsageDisplay),
  );
  const display = contextUsageView(context, usageDisplay);
  const threshold = useAppStore(state => ceilingContextWindow ? autoCompactLine(inputLimit ?? contextWindow,
    state.settings?.contextStrategy, state.settings?.contextCompaction?.enabled) : undefined);
  const turnTotal = contextOccupancyTokens(turnUsage);
  const throughput = calculateTokenRate(
    responseOutputTokens ?? turnUsage.outputTokens,
    responseDurationMs,
    responseOutputEstimated ? undefined : turnUsage,
  );
  const formatTimingValue = (durationMs?: number, percent?: number) => {
    if (sessionTiming.historyStatus === "loading") return t("common.loading");
    if (sessionTiming.historyStatus === "error" || durationMs === undefined) {
      return t("chat.usageTimingUnavailable");
    }
    return `${formatToolDuration(durationMs / 1_000)}${
      percent === undefined ? "" : ` · ${percent}%`
    }`;
  };
  const timingBreakdown = sessionTiming.breakdown;
  const networkRequestValue = formatTimingValue(
    timingBreakdown?.networkRequestMs,
    timingBreakdown?.networkRequestPercent,
  );
  const modelResponseValue = formatTimingValue(
    timingBreakdown?.modelResponseMs,
    timingBreakdown?.modelResponsePercent,
  );
  const toolCallValue = formatTimingValue(
    timingBreakdown?.toolCallMs,
    timingBreakdown?.toolCallPercent,
  );
  const otherTimeValue = formatTimingValue(
    timingBreakdown?.otherMs,
    timingBreakdown?.otherPercent,
  );
  // Only claim a closed 100% split when the loaded span is settled and the
  // rows below carry percentages that close it.
  const timingCovered =
    sessionTiming.historyStatus === "ready" && timingBreakdown?.otherPercent !== undefined;
  const toolRows = aggregateToolTokenUsage(tools);
  const toolTotal = toolRows.reduce(
    (total, row) => total + row.totalTokens,
    0,
  );
  const level = contextUsageLevel(
    (context.remainingTokens * 100) / (context.usedTokens + context.remainingTokens),
  );
  // One accessible sentence serves both display modes: the localized `state`
  // phrase carries "remaining"/"used", so the key stays literal for the
  // tooltip contract while `percent`/`count` stay numeric.
  const ariaArguments = {
    percent: display.percent,
    count: formatCompactTokenCount(display.tokens),
    state:
      display.display === "used"
        ? t("chat.usageContextAriaUsed")
        : t("chat.usageContextAriaRemaining"),
  };

  const closeInspector = useCallback(() => {
    setOpen(false);
    setPopoverPosition(null);
  }, []);

  // The panel is click-toggled rather than hover-opened: reading the token
  // breakdown takes long enough that a pointer leaving the trigger should not
  // dismiss it.
  const toggleInspector = useCallback(() => {
    setOpen((previous) => {
      if (previous) setPopoverPosition(null);
      return !previous;
    });
  }, []);

  const updatePopoverPosition = useCallback(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;

    const triggerRect = trigger.getBoundingClientRect();
    const triggerVisible =
      triggerRect.bottom > 0 && triggerRect.top < window.innerHeight;
    if (!triggerVisible) {
      setOpen(false);
      setPopoverPosition(null);
      return;
    }
    const popoverRect = popover.getBoundingClientRect();
    // Clamp against the conversation pane rather than the viewport: the pane
    // ends where the work panel begins, and the panel's native browser/plugin
    // surfaces composite above every renderer layer, so whatever part of the
    // popover crosses that edge is covered whatever z-index it carries (D357).
    const paneRect = trigger.closest(".main-pane")?.getBoundingClientRect();
    const placement = placeContextInspector({
      trigger: {
        left: triggerRect.left,
        top: triggerRect.top,
        bottom: triggerRect.bottom,
      },
      popover: { width: popoverRect.width, height: popoverRect.height },
      pane: paneRect ? { left: paneRect.left, right: paneRect.right } : null,
      viewport: { width: window.innerWidth, height: window.innerHeight },
    });
    if (!placement) {
      setOpen(false);
      setPopoverPosition(null);
      return;
    }

    setPopoverPosition((previous) =>
      previous?.top === placement.top &&
      previous.left === placement.left &&
      previous.maxWidth === placement.maxWidth
        ? previous
        : placement,
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(updatePopoverPosition);
    return () => window.cancelAnimationFrame(frame);
  }, [
    compaction,
    context.usedTokens,
    contextWindow,
    open,
    toolRows.length,
    toolTotal,
    turnTotal,
    throughput,
    updatePopoverPosition,
  ]);

  useEffect(() => {
    if (!open) return;
    const handleViewportChange = () => updatePopoverPosition();
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);
    return () => {
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [open, updatePopoverPosition]);

  useEffect(() => {
    if (!open || !popoverRef.current || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(updatePopoverPosition);
    observer.observe(popoverRef.current);
    return () => observer.disconnect();
  }, [open, updatePopoverPosition]);

  // Sidebar toggle/resize, work-panel open/resize, and the panel's entrance
  // animation all move the pane's right edge without emitting a window resize
  // or a scroll event (#246). A stale clamp would leave part of the popover
  // under the panel's native surfaces, so the open popover observes the pane
  // and re-runs placement whenever its box changes.
  useEffect(() => {
    if (!open || typeof ResizeObserver === "undefined") return;
    const pane = triggerRef.current?.closest(".main-pane");
    if (!pane) return;
    const observer = new ResizeObserver(updatePopoverPosition);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [open, updatePopoverPosition]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        triggerRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return;
      }
      closeInspector();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      closeInspector();
      triggerRef.current?.focus();
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [closeInspector, open]);

  const popover = open ? (
    <div
      ref={popoverRef}
      className={`context-inspector-popover${popoverPosition ? " is-open" : ""}`}
      id={panelId}
      role="dialog"
      aria-label={t("chat.usageContextLabel")}
      style={
        popoverPosition
          ? {
              top: `${popoverPosition.top}px`,
              left: `${popoverPosition.left}px`,
              maxWidth: `${popoverPosition.maxWidth}px`,
            }
          : undefined
      }
    >
      <div className="context-inspector-heading">
        <strong className="context-inspector-heading-value">
          {display.display === "used"
            ? t("chat.usageContextSpent", {
                count: formatCompactTokenCount(display.tokens),
              })
            : t("chat.usageContextLeft", {
                count: formatCompactTokenCount(display.tokens),
              })}
        </strong>
        <strong className="context-inspector-heading-percent">
          {display.percent}%
        </strong>
      </div>
      <div className="context-capacity-track" aria-hidden="true">
        <span style={{ width: `${Math.min(context.usedPercent, 100)}%` }} />
        {threshold && <i data-threshold={threshold} style={{ left: `${100 * threshold / contextWindow}%` }} />}
      </div>
      <div className="context-inspector-window" aria-label={t("chat.usageContextWindow")}>
        <strong>
          {t("chat.usageContextTokens", {
            used: formatCompactTokenCount(context.usedTokens),
            window: `${contextWindowEstimated ? "≈ " : ""}${formatCompactTokenCount(contextWindow)}${contextWindowPercent ? ` (${contextWindowPercent}%)` : ""}`,
          })}
        </strong>
        {ceilingContextWindow ? (
          <span className="context-inspector-ceiling">
            {t("chat.contextCeiling")} {formatCompactTokenCount(ceilingContextWindow)}
          </span>
        ) : null}
      </div>
      {threshold && <div className="context-inspector-summary-row context-inspector-compact-row" data-compaction-due={context.usedTokens >= threshold || undefined}>
        <span>{t(context.usedTokens >= threshold ? "chat.contextCompactNext" : "chat.contextCompactAt")}</span>
        <strong>{formatCompactTokenCount(threshold)}</strong>
      </div>}
      <div className="context-inspector-kpis">
        <div>
          <span>{t("chat.usageTurnTotal")}</span>
          <strong>{formatCompactTokenCount(turnTotal)}</strong>
        </div>
        <div>
          <span>{t("chat.usageThroughputLabel")}</span>
          <strong>
            {throughput === undefined
              ? t("chat.usageThroughputUnavailable")
              : t(
                  responseOutputEstimated
                    ? "chat.usageThroughputEstimated"
                    : "chat.usageThroughput",
                  {
                    count: formatCompactTokenCount(throughput),
                  },
                )}
          </strong>
        </div>
      </div>
      <ContextCostKpis
        open={open}
        sessionId={sessionId ?? undefined}
        turnUsage={turnUsage}
        legacyUsage={legacyUsage}
        refreshKey={`${session?.updatedAt ?? ""}:${isSessionRunning}:${turnUsage.totalTokens}:${turnUsage.cost?.total ?? ""}`}
      />
      <ContextStatistics key={sessionId} request={usage} turn={turnUsage} session={sessionTiming.usage}
        loading={sessionTiming.historyStatus === "loading"} />
      {sessionTiming.timing ? (
        <div
          className="context-inspector-summary"
          aria-busy={sessionTiming.historyStatus === "loading"}
        >
          {timingCovered && timingBreakdown ? (
            <div className="context-timing-bar" aria-hidden="true">
              {(timingBreakdown.networkRequestPercent ?? 0) > 0 ? (
                <span data-tone="network" style={{ flexGrow: timingBreakdown.networkRequestPercent }} />
              ) : null}
              {(timingBreakdown.modelResponsePercent ?? 0) > 0 ? (
                <span data-tone="model" style={{ flexGrow: timingBreakdown.modelResponsePercent }} />
              ) : null}
              {(timingBreakdown.toolCallPercent ?? 0) > 0 ? (
                <span data-tone="tool" style={{ flexGrow: timingBreakdown.toolCallPercent }} />
              ) : null}
              {(timingBreakdown.otherPercent ?? 0) > 0 ? (
                <span data-tone="other" style={{ flexGrow: timingBreakdown.otherPercent }} />
              ) : null}
            </div>
          ) : null}
          <div className="context-inspector-summary-row">
            <strong>{t("chat.usageSessionTime")}</strong>
            <span className="context-inspector-summary-values">
              {formatToolDuration(sessionTiming.timing.elapsedMs / 1_000)}{timingCovered ? " · 100%" : ""}
            </span>
          </div>
          <div className="context-inspector-summary-row">
            <strong title={t("chat.usageNetworkRequestHelp")}>
              {t("chat.usageNetworkRequest")}
            </strong>
            <span className="context-inspector-summary-values">
              {networkRequestValue}
            </span>
          </div>
          <div className="context-inspector-summary-row">
            <strong title={t("chat.usageModelResponseHelp")}>
              {t("chat.usageModelResponse")}
            </strong>
            <span className="context-inspector-summary-values">
              {modelResponseValue}
            </span>
          </div>
          <div className="context-inspector-summary-row">
            <strong title={t("chat.usageToolCallsHelp")}>
              {t("chat.usageToolCalls")}
            </strong>
            <span className="context-inspector-summary-values">
              {toolCallValue}
            </span>
          </div>
          {timingCovered && timingBreakdown?.otherMs !== undefined ? (
            <div className="context-inspector-summary-row">
              <strong title={t("chat.usageOtherTimeHelp")}>
                {t("chat.usageOtherTime")}
              </strong>
              <span className="context-inspector-summary-values">
                {otherTimeValue}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="context-inspector-summary">
        <div className="context-inspector-summary-row">
          <strong>{t("chat.usageTools")}</strong>
          <span className="context-inspector-summary-values">
            {toolRows.length > 0
              ? t("chat.usageToolsSummary", {
                  count: toolRows.length,
                  calls: tools.length,
                  tokens: formatCompactTokenCount(toolTotal),
                })
              : t("chat.usageNoTools")}
          </span>
        </div>
      </div>
      {compaction ? (
        <div className="context-inspector-compaction">
          <span>
            {t("chat.usageCompaction", { times: compaction.generation })}
          </span>
          <strong title={compaction.summarized && !compaction.fallback && compaction.summary?.trim() ? compaction.summary : undefined}>~{formatCompactTokenCount(compaction.summaryTokens)}</strong>
        </div>
      ) : null}
    </div>
  ) : null;

  return (
    <div
      className="context-inspector"
      data-level={level}
      data-open={open ? "true" : "false"}
    >
      <TooltipButton
        ref={triggerRef}
        type="button"
        className="context-inspector-trigger"
        tooltip={t("chat.usageContextAria", ariaArguments)}
        ariaLabel={t("chat.usageContextAria", ariaArguments)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={toggleInspector}
      >
        <svg
          className="context-inspector-ring"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <circle
            className="context-inspector-ring-track"
            cx="12"
            cy="12"
            r={CONTEXT_RING_RADIUS}
          />
          <circle
            className="context-inspector-ring-progress"
            cx="12"
            cy="12"
            r={CONTEXT_RING_RADIUS}
            strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
            strokeDashoffset={
              CONTEXT_RING_CIRCUMFERENCE * (1 - display.ratio)
            }
          />
        </svg>
        <span className="context-inspector-ring-value">
          {display.percent}%
        </span>
      </TooltipButton>
      {popover && typeof document !== "undefined"
        ? portalToBody(popover)
        : null}
    </div>
  );
}

function ContextStatistics({ request, turn, session, loading }: {
  request: MessageUsage;
  turn: MessageUsage;
  session?: MessageUsage;
  loading: boolean;
}) {
  const { t } = useTranslation();
  const [scope, setScope] = useState<"request" | "turn" | "session">("session");
  const selected = { request, turn, session }[scope];
  return (
    <div className="context-statistics">
      <SegmentedControl value={scope} onChange={setScope} label={t("chat.usageProviderUsage")}
        options={[
          { value: "request", label: t("chat.usageLastRequest") },
          { value: "turn", label: t("chat.usageTurn") },
          { value: "session", label: t("chat.usageSession") },
        ]} />
      {selected ? <UsageDetails key={scope} usage={selected} /> : (
        <div role="status" aria-busy={loading}>
          {t(loading ? "common.loading" : "chat.usageTimingUnavailable")}
        </div>
      )}
    </div>
  );
}
