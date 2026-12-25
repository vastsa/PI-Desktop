import { MIN_ADJUSTABLE_CONTEXT_WINDOW, type LiveContextWindowEntry } from "@pi-desktop/shared";
import type { TFunction } from "i18next";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { autoCompactLine, type modelContextCapacity } from "../../../lib/context-usage";

export type ContextScrubOptions = {
  used: number;
  strategy?: string;
  enabled?: boolean;
  live: Record<string, LiveContextWindowEntry>;
  commit: (providerId: string, modelId: string, percent: number) => Promise<boolean>;
};

export const contextK = (tokens: number) => `${Number((tokens / 1000).toFixed(1))}K`;

export function ModelContextScrub({ t, capacity, options, providerId, modelId }: {
  t: TFunction;
  capacity: NonNullable<ReturnType<typeof modelContextCapacity>>;
  options: ContextScrubOptions;
  providerId: string;
  modelId: string;
}) {
  const { ceiling, percent, minPercent, effectiveWindow, capped, inputLimit } = capacity;
  const label = `${percent}% · ${contextK(effectiveWindow)}`;
  const threshold = autoCompactLine(inputLimit, options.strategy, options.enabled);
  const due = threshold !== undefined && options.used >= threshold;
  const critical = options.used >= inputLimit;
  const slider = useRef<HTMLSpanElement>(null);
  const drag = useRef<{ id: number; start: number; percent: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [adjusting, setAdjusting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hud = (dragging || adjusting) && slider.current?.closest(".composer-menu-root");
  const change = (value: number) => {
    const next = Math.max(minPercent, Math.min(100, value));
    if (next !== percent) void options.commit(providerId, modelId, next);
    if (!drag.current) {
      setAdjusting(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setAdjusting(false), 1000);
    }
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    const element = slider.current;
    const wheel = (event: WheelEvent) => {
      if (!event.deltaY || event.ctrlKey || drag.current) return;
      event.preventDefault();
      event.stopPropagation();
      change(percent - Math.sign(event.deltaY));
    };
    element?.addEventListener("wheel", wheel, { passive: false });
    return () => element?.removeEventListener("wheel", wheel);
  });
  const hint = due ? t("chat.contextCompactNext") : critical ? t("chat.contextOverLimit")
    : percent === minPercent ? t("chat.contextFloor") : undefined;
  return <>
    <span ref={slider} className="composer-model-option-ctx model-context-scrub" role="slider" tabIndex={0}
      aria-label={`${modelId} · ${t("chat.usageContextWindow")}`} title={t("chat.contextScrubHelp")}
      aria-valuemin={minPercent} aria-valuemax={100} aria-valuenow={percent}
      aria-valuetext={hint ? `${label} · ${hint}` : label} data-capped={capped || undefined}
      onPointerDown={event => {
        if (event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, start: event.clientX, percent };
        setAdjusting(false);
        setDragging(true);
      }}
      onPointerMove={event => {
        const pointer = drag.current;
        if (pointer?.id === event.pointerId) change(pointer.percent + Math.round((event.clientX - pointer.start) / 2.2));
      }}
      onLostPointerCapture={() => { drag.current = null; setDragging(false); }}
      onDoubleClick={() => change(100)}
      onKeyDown={event => {
        const step = event.shiftKey ? 5 : 1;
        const target = event.key === "Home" ? minPercent : event.key === "End" ? 100
          : event.key === "ArrowLeft" ? percent - step : event.key === "ArrowRight" ? percent + step : undefined;
        if (target === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        change(target);
      }}
    >{capped ? label : contextK(ceiling)}</span>
    {(dragging || capped) && <span className="model-context-track" aria-hidden="true" data-dragging={dragging || undefined}>
      <span style={{ width: `${percent}%` }} />
      {dragging && <>
        <i style={{ width: `${MIN_ADJUSTABLE_CONTEXT_WINDOW * 100 / ceiling}%` }} />
        <b style={{ left: `${Math.min(100, options.used * 100 / ceiling)}%` }} />
      </>}
    </span>}
    {hud && createPortal(<div className="model-context-hud" role="status" data-level={critical ? "critical" : due ? "warning" : undefined}>
      <strong>{label} / {contextK(ceiling)}</strong>{hint && <span>{hint}</span>}
    </div>, hud)}
  </>;
}
