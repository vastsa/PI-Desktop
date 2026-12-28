import { SubagentStopButton } from "./SubagentStopButton";
import { FoldedScriptEffects } from "./ScriptActivityRow";
import { sameScriptCalls } from "../../../lib/script-activity";
import { activityGroupStartsOpen } from "../../../lib/activity-group-folding";
import { activityTimingInputs, cachedVisibleActivityItems } from "../../../lib/transcript-activity-summary";
import { reuseReferences } from "../../../lib/transcript-summary";
import { ActivityItems } from "./ActivityItems";
import { DisclosureScope, disclosureKey } from "./disclosure";
import { ProcessActivityGroup } from "./ProcessActivityGroup";
import {
  memo,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  AgentActivity,
  AgentActivityAgent,
  ProposalKind,
} from "@pi-desktop/shared";
import {
  PROVIDER_RETRY_MAX_RETRIES,
  resolveSubagentStyle,
} from "@pi-desktop/shared";
import type {
  AssistantActivityItem,
} from "../../../lib/assistant-turns";
import {
  subagentRunsEqual,
} from "../../../lib/assistant-turns";
import {
  collectDelegationStatuses,
  collectDelegationTimings,
  delegationTimingBounds,
  isDelegationActivityItem,
  subagentOutcome,
  summarizeSubagentActivity,
  type SubagentOutcome,
  type SubagentTiming,
} from "../../../lib/subagent-topology";
import {
  formatToolDuration,
  getToolAction,
} from "../../../lib/tool-display";
import { IconChevronRight, IconCircleAlert, IconSparkles, IconWorkflow } from "../../../components/icons";
import {
  DisclosureCollapseRail,
  TOOL_RUNNING_KEYS,
  useAutomaticDisclosure,
} from "./shared";
import { TranscriptSearchContext } from "../../../lib/transcript-search-context";
import { useAppStore } from "../../../stores/app-store";
import { resolveShowThinking } from "../../../lib/thinking-visibility";
import {
  resolveAutoCollapseThinking,
} from "../../../lib/transcript-folding";

type Translate = (key: string, options?: Record<string, unknown>) => string;

type ActivityItem = AssistantActivityItem;

function waitingSubagentActionLabel(
  agent: AgentActivityAgent,
  t: Translate,
): string {
  if (agent.lastPhase === "thinking") return t("chat.thinking");
  if (agent.lastPhase === "waiting-model") return t("chat.waitingForModel");
  if (agent.lastToolName) {
    return t(TOOL_RUNNING_KEYS[getToolAction(agent.lastToolName)]);
  }
  return "";
}

function waitingSubagentsLabel(
  activity: Extract<AgentActivity, { phase: "waiting-subagents" }>,
  t: Translate,
): string {
  const agents = activity.agents ?? [];
  if (agents.length === 1) {
    const action = waitingSubagentActionLabel(agents[0], t);
    const named = t("chat.waitingForSubagentNamed", { name: agents[0].name });
    return action ? `${named} · ${action}` : named;
  }
  const base = t("chat.waitingForSubagents", { count: activity.subagentCount });
  if (agents.length === 0) return base;
  const details = agents
    .map((agent) => {
      const action = waitingSubagentActionLabel(agent, t);
      return action ? `${agent.name} ${action}` : agent.name;
    })
    .join(", ");
  return `${base} · ${details}`;
}

function retryDelaySeconds(
  activity: Extract<AgentActivity, { phase: "retrying" }>,
  now: number,
): number {
  const delayMs = activity.retryDelayMs ?? 0;
  const elapsedMs = Math.max(0, now - activity.since);
  return Math.max(0, Math.ceil((delayMs - elapsedMs) / 1000));
}

export function runActivityLabel(
  activity: AgentActivity,
  t: Translate,
  now = Date.now(),
): string {
  switch (activity.phase) {
    case "starting":
      return t("chat.startingTurn");
    case "waiting-model":
      return t("chat.waitingForModel");
    case "preparing":
      return t("chat.preparingNextRequest");
    case "waiting-tool-stop":
      return t("chat.waitingForToolStop");
    case "steering-pending":
      return activity.toolName ? t("chat.steeringWaitingTool", { tool: activity.toolName }) : t("chat.steeringWaitingReply");
    case "compacting":
      return t("chat.compactingContext");
    case "recovering":
      return t("chat.recoveringTurn");
    case "retrying": {
      const label = t(activity.infinite ? "chat.retryingModelInfinite" : "chat.retryingModel", {
        delaySeconds: retryDelaySeconds(activity, now),
        attempt: activity.attempt,
        maxAttempts: PROVIDER_RETRY_MAX_RETRIES,
      });
      const minutes = activity.outageSince === undefined
        ? 0 : Math.floor((now - activity.outageSince) / 60_000);
      return minutes > 0 ? `${label} · ${t("chat.retryElapsedMinutes", { minutes })}` : label;
    }
    case "waiting-subagents":
      return waitingSubagentsLabel(activity, t);
    case "expert-checking":
      return t("chat.expertChecking", {
        expert: activity.expertLabel ?? "",
      });
    case "expert-revising":
      return t("chat.expertRevising", {
        expert: activity.expertLabel ?? "",
        count: activity.revisionCount,
      });
  }
}

type ActivityGroupProps = {
  items: ActivityItem[];
  embedded?: boolean;
  isActive: boolean;
  /** The owning assistant turn is still running. */
  turnActive: boolean;
  endedAt?: string;
  /** Current runtime wait phase, when the group owns the live turn tail. */
  runtimeActivity?: AgentActivity;
  /** Delegation statuses from the entire assistant turn (cross-activity-part). */
  turnDelegationStatuses?: ReadonlyMap<string, SubagentOutcome>;
  /** Delegation timings from the entire assistant turn (cross-activity-part). */
  turnDelegationTimings?: ReadonlyMap<string, SubagentTiming>;
};

/** Whether two activity items render identically, delegate rows included. */
export function activityItemsEqual(
  previous: ActivityItem,
  next: ActivityItem,
): boolean {
  if (previous === next) return true;
  if (previous.kind !== next.kind || previous.message !== next.message) {
    return false;
  }
  if (previous.kind === "tool" && next.kind === "tool") {
    return sameScriptCalls(previous.nested, next.nested) && subagentRunsEqual(previous.delegate, next.delegate);
  }
  if (previous.kind === "hostedSearch" && next.kind === "hostedSearch") {
    return previous.round === next.round;
  }
  return true;
}

function activityGroupPropsEqual(
  previous: ActivityGroupProps,
  next: ActivityGroupProps,
) {
  if (
    previous.embedded !== next.embedded ||
    previous.isActive !== next.isActive ||
    previous.turnActive !== next.turnActive ||
    previous.endedAt !== next.endedAt ||
    previous.runtimeActivity !== next.runtimeActivity ||
    previous.items.length !== next.items.length
  ) {
    return false;
  }
  if (
    previous.items !== next.items &&
    !previous.items.every((item, index) =>
      activityItemsEqual(item, next.items[index]),
    )
  ) {
    return false;
  }
  // Only Task groups consume the turn-wide delegation maps. Ordinary completed
  // work must retain its render boundary when another group's tools update.
  return (
    (previous.turnDelegationStatuses === next.turnDelegationStatuses &&
      previous.turnDelegationTimings === next.turnDelegationTimings) ||
    !previous.items.some(isDelegationActivityItem)
  );
}

export const ActivityGroup = memo(function ActivityGroup({
  items,
  embedded: _embedded = false,
  isActive,
  turnActive,
  endedAt,
  runtimeActivity,
  turnDelegationStatuses,
  turnDelegationTimings,
}: ActivityGroupProps) {
  const showThinking = useAppStore((state) => resolveShowThinking(state.settings));
  const hideThinking = !showThinking;
  const collapseThinking = useAppStore((state) => resolveAutoCollapseThinking(state.settings));
  const { t } = useTranslation();
  const detailsId = useId();
  const subagentStyle = useAppStore((state) => resolveSubagentStyle(state.settings));
  const inlineTopology = subagentStyle === "transcript";
  const delegateCards = subagentStyle === "rows";
  const rawDelegateItems = useMemo(() => inlineTopology ? items.filter(isDelegationActivityItem) : [], [inlineTopology, items]);
  const delegatesRef = useRef(rawDelegateItems);
  const delegateItems = reuseReferences(delegatesRef.current, rawDelegateItems);
  delegatesRef.current = delegateItems;
  const rawTools = useMemo(() => items.flatMap((item) => item.kind === "tool" ? [item.message] : []), [items]);
  const toolsRef = useRef(rawTools);
  const tools = reuseReferences(toolsRef.current, rawTools);
  toolsRef.current = tools;
  const delegationItems = useMemo(() => tools.map((message) => ({ kind: "tool" as const, message })), [tools]);
  // A lone delegate receives the same topology treatment as fan-out in transcript mode.
  const hasSubagentTopology = delegateItems.length > 0;
  // `Task` rows only ever say "running"; the turn's TaskWait/TaskList/TaskStop
  // rows carry how each delegate actually ended (ADR 0089). When the lifecycle
  // tool is in a different activity part (the agent emitted text between Task
  // and TaskWait), the turn-level statuses computed by the parent give us the
  // cross-part view we need.
  const delegationStatuses = useMemo(() => turnDelegationStatuses ?? collectDelegationStatuses(delegationItems), [turnDelegationStatuses, delegationItems]);
  const delegationTimings = useMemo(() => turnDelegationTimings ?? collectDelegationTimings(delegationItems), [turnDelegationTimings, delegationItems]);
  const subagentSummary = useMemo(() => summarizeSubagentActivity(
    delegateItems,
    delegationStatuses,
  ), [delegateItems, delegationStatuses]);
  // Parent tools after a Task fan-out live in a later activity part (D319), so
  // this card is not the turn's live tail while its delegates are still running.
  const topologyLive = hasSubagentTopology && subagentSummary.running > 0;
  // A later segment can render before a parallel tool or search has finished.
  // Ignore stale ordinary running rows once their owning turn is no longer live.
  const runningOperation = turnActive && items.some((item) =>
    (item.kind === "tool" && item.message.toolStatus === "running") ||
    (item.kind === "hostedSearch" && item.round.status === "searching"),
  );
  // Single cards sit in an ordinary group; it stays open while any of them
  // still runs, the same way the topology card does.
  const cardsLive = delegateCards && items.some((item) =>
    isDelegationActivityItem(item) && subagentOutcome(item.message, delegationStatuses) === "running");
  const live = isActive || topologyLive || cardsLive;
  const searchTarget = useContext(TranscriptSearchContext);
  const revealRequest = useMemo(() => searchTarget && items.some((item) => item.message.id === searchTarget.messageId
    || (item.kind === "tool" && item.nested?.some(row => row.id === searchTarget.messageId)))
    ? searchTarget.requestId : undefined, [items, searchTarget]);
  const visibleItems = useMemo(() => cachedVisibleActivityItems(items, hideThinking, isActive), [items, hideThinking, isActive]);
  const first = items[0];
  // Groups frame their rows; each tool or search payload keeps its own
  // disclosure, so leaving a group open never reveals tool details.
  const automaticallyOpen = activityGroupStartsOpen({ live, runningOperation });
  const disclosure = useAutomaticDisclosure(
    automaticallyOpen,
    revealRequest,
    disclosureKey("activity", first?.message.id ?? "", first?.kind ?? "", first?.kind === "hostedSearch" ? first.round.id : ""),
  );
  const { open, toggle: toggleDisclosure, collapse: collapseDisclosure, claim: claimDisclosure, titleRef } = disclosure;
  // A subagent card is its own disclosure, so it reads the same parent gate the
  // group does: below a collapsed whole-turn process it stays shut, and
  // reopening the process restores the card's own choice.
  const cardShut = hasSubagentTopology && !open;
  const [now, setNow] = useState(Date.now);
  const [finishedAt, setFinishedAt] = useState<number | null>(null);
  const wasActiveRef = useRef(live);
  const timingInputs = useMemo(() => activityTimingInputs(items), [items]);
  const topologyTiming = useMemo(() => hasSubagentTopology
    ? delegationTimingBounds(delegateItems, delegationTimings) : null,
  [hasSubagentTopology, delegateItems, delegationTimings]);
  const startedAt = topologyTiming?.startedAt ?? (timingInputs.startedAt || now);
  const fallbackEnd = Math.max(startedAt, timingInputs.recordedEnd, startedAt + timingInputs.missingStartDuration);
  const completedAt =
    topologyTiming?.completedAt ??
    (Date.parse(endedAt || "") ||
      finishedAt ||
      (wasActiveRef.current ? now : fallbackEnd));
  const elapsedSeconds = Math.max(
    0,
    Math.floor(((live ? now : completedAt) - startedAt) / 1000),
  );
  const elapsed = formatToolDuration(elapsedSeconds);
  const lastItem = items[items.length - 1];
  const thinkingNow =
    isActive &&
    lastItem?.kind === "thinking" &&
    lastItem.message.status === "streaming";
  const onlyThinking = useMemo(() => items.every((item) => item.kind === "thinking"), [items]);
  const label = hasSubagentTopology
    ? t(
        topologyLive
          ? "chat.subagentsWorking"
          : subagentSummary.finished < subagentSummary.total
            ? "chat.subagentStatus.unconfirmed"
            : subagentSummary.issues > 0
              ? "chat.subagentsFinishedWithIssues"
              : subagentSummary.warnings > 0
                ? "chat.subagentsFinishedWithWarnings"
                : "chat.subagentsFinished",
        // A card is now drawn for a lone delegation too, so the aggregate line
        // has to be able to say "Subagent working" and not only the plural.
        { count: subagentSummary.total },
      )
    : isActive
      ? t(thinkingNow || onlyThinking ? "chat.thinkingFor" : "chat.processingFor", {
          time: elapsed,
        })
      : onlyThinking
        ? elapsedSeconds > 0
          ? t("chat.thoughtFor", { time: elapsed })
          : // History reloads keep no end timestamp for pure-thinking groups.
            t("chat.thinking", { defaultValue: "Thinking" })
        : t("chat.processedFor", { time: elapsed });
  // The header states outcome, counts and elapsed time; it never echoes the item
  // it is working on. A shell command or a search query can be arbitrarily long,
  // and repeating it here pushed the counts off the row while adding nothing a
  // reader cannot get by opening the item.

  useEffect(() => {
    if (wasActiveRef.current && !live) setFinishedAt(Date.now());
    wasActiveRef.current = live;
    if (!live) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [live]);

  const renderedItems = <ActivityItems
    items={items}
    isActive={isActive}
    live={live}
    delegateItems={delegateItems}
    delegateCards={delegateCards}
    delegationStatuses={delegationStatuses}
    delegationTimings={delegationTimings}
    collapseThinking={collapseThinking}
    onUserInteraction={claimDisclosure}
  />;

  if (!hasSubagentTopology) {
    return (
      <ProcessActivityGroup items={visibleItems} active={isActive} disclosure={disclosure}>
        {renderedItems}
      </ProcessActivityGroup>
    );
  }

  return (
    <div
      className={`tool-activity-group ${hasSubagentTopology ? "has-subagents" : ""} ${
        open ? "open" : ""
      } ${live ? "active" : ""}${
        runtimeActivity ? ` phase-${runtimeActivity.phase}` : ""
      }`}
    >
      <div className="subagent-activity-header">
      <button
        ref={titleRef}
        className="tool-activity-header"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={toggleDisclosure}
      >
        <span className="tool-activity-icon" aria-hidden>
          {hasSubagentTopology ? (
            <IconWorkflow size={15} />
          ) : (
            <IconSparkles size={14} />
          )}
        </span>
        <span className={`tool-activity-label ${live ? "running" : ""}`}>
          {label}
        </span>
        {live ? <span className="activity-marker" aria-hidden /> : null}
        {hasSubagentTopology ? (
          <span className="subagent-activity-metrics">
            {t("chat.subagentCount", { count: subagentSummary.total })}
            <span aria-hidden> · </span>
            {t("chat.subagentFinishedCount", {
              finished: subagentSummary.finished,
              total: subagentSummary.total,
            })}
            <span aria-hidden> · </span>
            {elapsed}
          </span>
        ) : items.length > 1 ? (
          <span className="tool-activity-count">
            {t("chat.processingSteps", { count: items.length })}
          </span>
        ) : null}
        {!open && <FoldedScriptEffects items={items} />}
        <span className="tool-activity-caret" aria-hidden>
          <IconChevronRight size={12} />
        </span>
      </button>
      <SubagentStopButton running={topologyLive} />
      </div>
      <div
        ref={disclosure.bodyRef}
        {...disclosure.bodyEvents}
        id={detailsId}
        className="tool-activity-collapse"
        aria-hidden={!open || cardShut}
        inert={!open || cardShut}
        hidden={cardShut}
      >
        {open ? (
          <div className="tool-activity-collapse-inner">
            <div className="tool-activity-body">
              <DisclosureCollapseRail
                label={t("chat.collapseActivityGroup")}
                onCollapse={collapseDisclosure}
              />
              <DisclosureScope disclosure={disclosure}>{renderedItems}</DisclosureScope>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}, activityGroupPropsEqual);

/** Keep the running turn visible when no more specific runtime phase is known. */
export function WorkingIndicator({ startedAt }: { startedAt?: number } = {}) {
  const { t } = useTranslation();
  const [elapsed, setElapsed] = useState(0);
  const startedAtRef = useRef(startedAt ?? Date.now());

  useEffect(() => {
    startedAtRef.current = startedAt ?? Date.now();
    const updateElapsed = () => {
      setElapsed(Math.floor((Date.now() - startedAtRef.current) / 1000));
    };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  return (
    <div
      className="working-indicator"
      data-testid="working-indicator"
      role="status"
      aria-live="polite"
    >
      <span className="working-indicator-mark" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span className="working-indicator-label">{t("chat.running")}</span>
      {elapsed > 0 ? (
        <span className="working-elapsed" aria-hidden="true">
          {formatToolDuration(elapsed)}
        </span>
      ) : null}
    </div>
  );
}

export function RunActivityIndicator({ activity }: { activity: AgentActivity }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  const retryErrorDetailsId = useId();
  const retryReasonRef = useRef<HTMLSpanElement | null>(null);
  const retryPlateRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (activity.phase === "steering-pending") return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activity.phase, activity.since]);

  const elapsed = formatToolDuration(
    Math.max(0, Math.floor((now - activity.since) / 1000)),
  );
  const label = runActivityLabel(activity, t as Translate, now);
  const retryError = activity.phase === "retrying" ? activity.error : undefined;
  const retryTiming: string[] = [];
  if (activity.phase === "retrying" && retryError) {
    if (activity.outageSince !== undefined) {
      retryTiming.push(t("chat.retryElapsed", {
        duration: formatToolDuration((now - activity.outageSince) / 1000),
      }));
    }
    if (activity.lastAttemptMs !== undefined) {
      const ms = activity.lastAttemptMs;
      retryTiming.push(t("chat.retryLastAttempt", {
        duration: ms < 1000 ? `${Math.round(ms)} ms` : formatToolDuration(ms / 1000),
      }));
    }
  }

  // The plate hangs off the tail row inside `.thread-scroll`, whose
  // `overflow: auto` clips it, and the conversation bar paints over the same
  // band from a higher stacking level. The room depends on where the row sits
  // in the viewport, which no window-based rule can know: a short transcript
  // leaves the row mid-window, and a long provider message still lost its first
  // lines (ADR 0196). Measure the room the row actually leaves - the plate is
  // anchored 8px above the trigger, so its own bottom edge starts that room -
  // and let the remainder scroll.
  useEffect(() => {
    if (!retryError) return;
    const reason = retryReasonRef.current;
    const plate = retryPlateRef.current;
    if (!reason || !plate) return;
    const measure = () => {
      const toolbarHeight =
        Number.parseFloat(
          getComputedStyle(reason).getPropertyValue("--ds-toolbar-height"),
        ) || 0;
      // The plate is anchored 8px above the trigger, so its own bottom edge
      // starts the room - but the resting state carries a 4px downward
      // translate the revealed state drops. Measure the settled edge, or the
      // cap comes out 4px too generous and the top slides under the bar.
      const resting = getComputedStyle(plate).transform;
      const offset = resting === "none" ? 0 : new DOMMatrixReadOnly(resting).m42;
      const settledBottom = plate.getBoundingClientRect().bottom - offset;
      const room = Math.floor(settledBottom - toolbarHeight);
      // The heading stays readable: only the message body scrolls inside the
      // plate, which keeps the plate's own rounded corner away from a
      // scrollbar (Chromium does not clip one to the radius).
      const bodyText = plate.querySelector<HTMLElement>(
        ".run-activity-error-message",
      );
      const chrome = bodyText
        ? bodyText.getBoundingClientRect().top -
          plate.getBoundingClientRect().top +
          (Number.parseFloat(getComputedStyle(plate).paddingBottom) || 0)
        : 0;
      plate.style.setProperty(
        "--run-activity-error-max-height",
        `${Math.max(0, room)}px`,
      );
      plate.style.setProperty(
        "--run-activity-error-body-max-height",
        `${Math.max(0, Math.floor(room - chrome))}px`,
      );
    };
    measure();
    window.addEventListener("resize", measure);
    const scroller = reason.closest(".thread-scroll");
    scroller?.addEventListener("scroll", measure, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(document.documentElement);
    return () => {
      window.removeEventListener("resize", measure);
      scroller?.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [retryError]);
  const retryErrorSummary = retryError
    ? (() => {
        const key = `errors.${retryError.code}`;
        const localized = t(key);
        return localized === key ? t("chat.responseFailed") : localized;
      })()
    : undefined;
  const retryLabel = retryError
    ? `${label}: ${retryErrorSummary}: ${retryError.message}`
    : label;
  const labelContent = retryError ? (
    <span
      ref={retryReasonRef}
      className="run-activity-retry-reason"
      tabIndex={0}
      aria-describedby={retryErrorDetailsId}
      aria-label={retryLabel}
    >
      <span className="working-indicator-label">{label}</span>
      <span
        id={retryErrorDetailsId}
        ref={retryPlateRef}
        className="run-activity-error-popover message-error"
        role="tooltip"
      >
        <span className="message-error-heading">
          <span className="message-error-icon" aria-hidden>
            <IconCircleAlert size={16} />
          </span>
          <span className="message-error-copy">
            <strong>{retryErrorSummary}</strong>
            <code>
              {retryError.code}
              {/* The transport errno names the failing layer (ENOTFOUND, a
                  TLS code, a dropped socket) while the localized summary
                  cannot; it is a technical token in the same style as the
                  code beside it, so it needs no translation (issue #234). */}
              {retryError.networkCode ? ` · ${retryError.networkCode}` : ""}
              {retryError.providerStatus !== undefined
                ? ` · HTTP ${retryError.providerStatus}`
                : ""}
            </code>
          </span>
        </span>
        <span className="run-activity-error-message selectable">
          {retryTiming.length > 0 && <>{retryTiming.join(" · ")}<br /></>}
          {retryError.message}
        </span>
      </span>
    </span>
  ) : (
    <span className="working-indicator-label">{label}</span>
  );

  return (
    <div
      className="working-indicator run-activity-indicator"
      data-phase={activity.phase}
      data-testid="run-activity-indicator"
      role="status"
      aria-live="polite"
    >
      <span className="working-indicator-mark" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      {labelContent}
      {activity.phase !== "steering-pending" && activity.phase !== "retrying" && (
        <span className="working-elapsed" aria-hidden="true">{elapsed}</span>
      )}
    </div>
  );
}

export function PlanningIndicator({ kind }: { kind: ProposalKind }) {
  const { t } = useTranslation();
  return (
    <div
      className="planning-state-indicator"
      role="status"
      aria-live="polite"
      data-kind={kind}
      data-testid="planning-indicator"
    >
      <span className="working-indicator-mark" aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <span>{t(`${kind}.planning`)}</span>
    </div>
  );
}
