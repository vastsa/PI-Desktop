import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { formatCompactTokenCount, type MessageUsage } from "@pi-desktop/shared";
import { placeTurnUsage } from "../../../lib/context-inspector-position";
import { Button } from "../../../components/ui";
import { IconChevronDown } from "../../../components/icons";
import { UsageDetails } from "../context-usage/UsageDetails";
import {
  turnUsageBreakdown,
  type TurnUsageBreakdown,
} from "../../../lib/context-usage";
import { portalToBody } from "../../../lib/portal-visibility";
import {
  subscriptionProviderIds,
  summarizeUsageCost,
  turnProviderCosts,
  usageCostView,
} from "../../../lib/usage-cost";
import { useAppStore } from "../../../stores/app-store";
import { usageCostText } from "../context-usage/usage-cost-text";

type Phase = "closed" | "pending" | "open" | "grace" | "exiting";

type CompositionSegment = {
  key: "cache" | "input" | "output" | "write";
  tokens: number;
};

function compositionSegments(
  breakdown: TurnUsageBreakdown,
): CompositionSegment[] {
  const segments: CompositionSegment[] = [
    { key: "cache", tokens: breakdown.cacheReadTokens },
    { key: "input", tokens: breakdown.inputTokens },
    { key: "output", tokens: breakdown.outputTokens },
    { key: "write", tokens: breakdown.cacheWriteTokens },
  ];
  return segments.filter((segment) => segment.tokens > 0);
}

/**
 * One proportional bar for the turn composition. Segments with no tokens are
 * omitted rather than painted at zero width; `flex-basis: 0` makes the inline
 * grow factor their only width input.
 */
function CompositionBar({ breakdown }: { breakdown: TurnUsageBreakdown }) {
  return (
    <span className="turn-usage-bar" aria-hidden="true">
      {compositionSegments(breakdown).map((segment) => (
        <span
          key={segment.key}
          className={`turn-usage-seg ${segment.key}`}
          style={{ flexGrow: segment.tokens }}
        />
      ))}
    </span>
  );
}

/**
 * Completed-turn usage capsule: speed and total stay visible, while the
 * composition and exact counts live in a hover/focus popover.
 *
 * The popover is pointer-open rather than click-toggled, so it leaves a short
 * grace window while the pointer crosses the gap between the capsule and the
 * panel. It portals to the body and clamps to `.main-pane` for the same reason
 * as the composer context inspector: the work panel's native surfaces compose
 * above every renderer layer.
 */
export function TurnUsageCapsule({
  usage,
  legacyUsage,
  throughput,
  estimated = false,
}: {
  usage: MessageUsage;
  legacyUsage?: MessageUsage[];
  throughput?: number;
  /** Output tokens came from the interrupted-response estimate, not provider usage. */
  estimated?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>("closed");
  const [position, setPosition] = useState<ReturnType<typeof placeTurnUsage>>(null);
  const open = phase === "open" || phase === "grace";
  const mounted = open || phase === "exiting";
  const keyboardFocus = useRef(false);
  const hovered = useRef(false);

  const breakdown = turnUsageBreakdown(usage);
  const compactTotal = formatCompactTokenCount(breakdown.totalTokens);
  const speed =
    throughput === undefined
      ? t("chat.usageThroughputUnavailable")
      : t(
          estimated
            ? "chat.usageThroughputEstimated"
            : "chat.usageThroughput",
          {
            count: formatCompactTokenCount(throughput),
          },
        );
  const show = () => setPhase("open");
  const providers = useAppStore((state) => state.providers);
  const costView = useMemo(
    () => usageCostView(summarizeUsageCost(
      turnProviderCosts(usage, legacyUsage),
      subscriptionProviderIds(providers),
    )),
    [providers, usage, legacyUsage],
  );
  // Unpriced turns stay quiet: a dash on every local-model turn is noise.
  const cost = costView.kind === "unknown"
    ? undefined
    : usageCostText(costView, t, i18n.language);
  const inlineCost = costView.kind === "billed" ? cost : undefined;

  const dismiss = useCallback(() => {
    setPhase("closed");
    setPosition(null);
    keyboardFocus.current = false;
    hovered.current = false;
  }, []);

  const leave = () => {
    if (keyboardFocus.current || hovered.current) return;
    setPhase((current) => current === "pending" ? "closed" : current === "open" ? "grace" : current);
  };

  useEffect(() => {
    if (phase === "closed" || phase === "open") return;
    const timer = phase === "pending" ? window.setTimeout(() => setPhase("open"), 100)
      : phase === "grace" ? window.setTimeout(() => setPhase("exiting"), 140)
      : window.setTimeout(dismiss, window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 90);
    return () => window.clearTimeout(timer);
  }, [dismiss, phase]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const next = placeTurnUsage(trigger.getBoundingClientRect(),
      trigger.closest(".main-pane")?.getBoundingClientRect() ?? null,
      { width: window.innerWidth, height: window.innerHeight });
    if (next) setPosition(next);
    else dismiss();
  }, [dismiss]);

  useLayoutEffect(() => {
    if (!mounted) return;
    updatePosition();
    const pane = triggerRef.current?.closest(".main-pane");
    const observer = new ResizeObserver(updatePosition);
    if (pane) observer.observe(pane);
    const handleViewportChange = (event: Event) => {
      if (event.target !== popoverRef.current) updatePosition();
    };
    window.addEventListener("resize", handleViewportChange);
    window.addEventListener("scroll", handleViewportChange, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", handleViewportChange);
      window.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [mounted, updatePosition]);

  const active = phase !== "closed";
  useEffect(() => {
    if (!active) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!triggerRef.current?.contains(target) && !popoverRef.current?.contains(target)) dismiss();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (popoverRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
      dismiss();
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [active, dismiss]);

  const pointerLeave = () => {
    hovered.current = false;
    leave();
  };
  const blur = () => {
    keyboardFocus.current = false;
    leave();
  };
  const popover = mounted && position ? (
    <div
      ref={popoverRef}
      id={panelId}
      className="turn-usage-popover"
      role="dialog"
      aria-label={t("chat.usageTurnTotal")}
      data-exiting={!open}
      data-below={position.top !== undefined}
      style={position}
      onPointerEnter={() => { hovered.current = true; show(); }}
      onPointerLeave={pointerLeave}
      onFocus={(event) => { keyboardFocus.current = event.target.matches(":focus-visible"); show(); }}
      onBlur={blur}
    >
      <UsageDetails usage={usage} cost={cost} />
    </div>
  ) : null;

  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="ghost"
        className="turn-usage-capsule"
        data-open={open}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={t("chat.usageTurnAria", { speed, count: compactTotal }) +
          (inlineCost ? ` ${t("chat.usageCost")} ${inlineCost.text}` : "")}
        onPointerEnter={(event) => {
          if (event.pointerType === "touch") return;
          hovered.current = true;
          setPhase((current) => current === "closed" ? "pending" : "open");
        }}
        onPointerLeave={pointerLeave}
        onPointerCancel={pointerLeave}
        onFocus={(event) => {
          keyboardFocus.current = event.currentTarget.matches(":focus-visible");
          show();
        }}
        onBlur={blur}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp" || (event.key === "Tab" && !event.shiftKey)) {
            const details = popoverRef.current?.querySelector("button");
            if (details) { event.preventDefault(); details.focus(); }
          }
        }}
        onClick={show}
      >
        <TurnUsageSummary breakdown={breakdown} speed={speed} compactTotal={compactTotal} inlineCost={inlineCost?.text} />
      </Button>
      {popover && typeof document !== "undefined"
        ? portalToBody(popover)
        : null}
    </>
  );
}

export function TurnUsageSummary({ breakdown, speed, compactTotal, inlineCost }: {
  breakdown: TurnUsageBreakdown;
  speed: string;
  compactTotal: string;
  inlineCost?: string;
}) {
  return (
    <>
      <CompositionBar breakdown={breakdown} />
      <span className="turn-usage-speed">{speed}</span>
      <span className="turn-usage-separator" aria-hidden="true">
        ·
      </span>
      <span className="turn-usage-total">{compactTotal}</span>
      {inlineCost ? (
        <>
          <span className="turn-usage-separator" aria-hidden="true">
            ·
          </span>
          <span className="turn-usage-cost-value">{inlineCost}</span>
        </>
      ) : null}
      <IconChevronDown size={11} />
    </>
  );
}
