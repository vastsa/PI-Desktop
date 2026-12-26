import { MIN_ADJUSTABLE_CONTEXT_WINDOW, type LiveContextWindowEntry } from "@pi-desktop/shared";
import type { TFunction } from "i18next";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconGauge } from "../../../components/icons";
import { autoCompactLine, formatContextBudget, type modelContextCapacity } from "../../../lib/context-usage";

export type ContextScrubOptions = {
  used: number;
  strategy?: string;
  enabled?: boolean;
  live: Record<string, LiveContextWindowEntry>;
  commit: (providerId: string, modelId: string, percent: number) => Promise<boolean>;
};

type DragState = {
  id: number;
  start: number;
  startPercent: number;
  last: number | undefined;
  version: number;
  target: number;
  frame: number;
};

export function ModelContextScrub({ t, capacity, options, providerId, modelId }: {
  t: TFunction;
  capacity: NonNullable<ReturnType<typeof modelContextCapacity>>;
  options: ContextScrubOptions;
  providerId: string;
  modelId: string;
}) {
  const { ceiling, percent, minPercent, effectiveWindow, capped, inputLimit } = capacity;
  const windowValue = formatContextBudget(effectiveWindow);
  const ceilingValue = formatContextBudget(ceiling);
  const label = `${percent}% · ${windowValue}`;
  const threshold = autoCompactLine(inputLimit, options.strategy, options.enabled);
  const due = threshold !== undefined && options.used >= threshold;
  const critical = options.used >= inputLimit;
  const slider = useRef<HTMLSpanElement>(null);
  const drag = useRef<DragState | null>(null);
  const [dragging, setDragging] = useState(false);
  const [adjusting, setAdjusting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hud = (dragging || adjusting) && slider.current?.closest(".composer-menu-root");
  const change = (value: number) => {
    const next = Math.max(minPercent, Math.min(100, value));
    if (next === percent) return;
    void options.commit(providerId, modelId, next);
    if (!drag.current) {
      setAdjusting(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setAdjusting(false), 1000);
    }
  };
  const commitDrag = (pointer: DragState) => {
    if (pointer.target === pointer.last) return;
    const next = pointer.target;
    const version = ++pointer.version;
    pointer.last = next;
    void options.commit(providerId, modelId, next).then(saved => {
      if (!saved && pointer.version === version) pointer.last = undefined;
    });
  };
  const finishDrag = (pointerId?: number) => {
    const pointer = drag.current;
    if (!pointer || (pointerId !== undefined && pointer.id !== pointerId)) return;
    if (pointer.frame) {
      cancelAnimationFrame(pointer.frame);
      pointer.frame = 0;
    }
    commitDrag(pointer);
    drag.current = null;
    setDragging(false);
  };
  // Both faces and their widest-case ghosts share one value cell under the
  // permanent icon, so a digit change or the hover swap never reflows the
  // model name or row meta.
  const maxWindowChars = useMemo(() => {
    let widest = ceilingValue.length;
    for (let value = minPercent; value <= 100; value++) {
      const window = value === 100 ? ceiling : Math.round(ceiling * value / 100);
      widest = Math.max(widest, formatContextBudget(window).length);
    }
    return widest;
  }, [ceiling, ceilingValue, minPercent]);
  const windowStyle = { minWidth: `${maxWindowChars + 0.5}ch` };
  const windowSlot = "0".repeat(maxWindowChars);
  useEffect(() => () => {
    const pointer = drag.current;
    if (pointer?.frame) cancelAnimationFrame(pointer.frame);
    if (pointer && pointer.target !== pointer.last) {
      void options.commit(providerId, modelId, pointer.target);
    }
    clearTimeout(timer.current);
  }, []);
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
  useEffect(() => {
    if (!dragging) return;
    const cancel = () => finishDrag();
    window.addEventListener("blur", cancel);
    return () => window.removeEventListener("blur", cancel);
  }, [dragging]);
  const hint = due ? t("chat.contextCompactNext") : critical ? t("chat.contextOverLimit")
    : percent === minPercent ? t("chat.contextFloor") : undefined;
  return <>
    <span ref={slider} className="composer-model-option-ctx model-context-scrub" role="slider" tabIndex={0}
      aria-label={`${modelId} · ${t("chat.usageContextWindow")}`} title={t("chat.contextScrubHelp")}
      aria-valuemin={minPercent} aria-valuemax={100} aria-valuenow={percent}
      aria-valuetext={hint ? `${label} · ${hint}` : label} data-capped={capped || undefined}
      data-adjusting={dragging || adjusting || undefined} data-dragging={dragging || undefined}
      onPointerDown={event => {
        if (event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          id: event.pointerId,
          start: event.clientX,
          startPercent: percent,
          last: percent,
          version: 0,
          target: percent,
          frame: 0,
        };
        slider.current?.focus({ preventScroll: true });
        setAdjusting(false);
        setDragging(true);
      }}
      onPointerMove={event => {
        const pointer = drag.current;
        if (!pointer || pointer.id !== event.pointerId) return;
        if (event.pointerType === "mouse" && (event.buttons & 1) === 0) {
          finishDrag(pointer.id);
          return;
        }
        const next = Math.max(minPercent, Math.min(100,
          pointer.startPercent + Math.round((event.clientX - pointer.start) / 2.2)));
        if (next === pointer.target && next === pointer.last) return;
        pointer.target = next;
        if (pointer.frame) return;
        pointer.frame = window.requestAnimationFrame(() => {
          const active = drag.current;
          if (!active || active !== pointer) return;
          pointer.frame = 0;
          commitDrag(pointer);
        });
      }}
      onPointerUp={event => finishDrag(event.pointerId)}
      onPointerCancel={event => finishDrag(event.pointerId)}
      onLostPointerCapture={event => finishDrag(event.pointerId)}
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
    >
      <span className="model-context-scrub-frame">
        <IconGauge size={11} className="model-context-total-icon" aria-hidden="true" />
        <span className="model-context-value-sep" aria-hidden="true">|</span>
        <span className="model-context-scrub-value">
          <span className="model-context-scrub-rest">
            {capped ? <>
              <span className="model-context-value-window" style={windowStyle}>{windowValue}</span>
              <span className="model-context-total-slash" aria-hidden="true">/</span>
              <s className="model-context-total-ceiling">{ceilingValue}</s>
            </> : <>
              <span className="model-context-value-percent">{percent}%</span>
              <span className="model-context-value-sep" aria-hidden="true">|</span>
              <span className="model-context-value-window" style={windowStyle}>{ceilingValue}</span>
            </>}
          </span>
          <span className="model-context-scrub-hover">
            <span className="model-context-value-percent">{percent}%</span>
            <span className="model-context-value-sep" aria-hidden="true">|</span>
            <span className="model-context-value-window" style={windowStyle}>{windowValue}</span>
          </span>
          <span className="model-context-scrub-rest model-context-scrub-ghost" aria-hidden="true">
            <span className="model-context-value-window" style={windowStyle}>{windowSlot}</span>
            <span className="model-context-total-slash">/</span>
            <s className="model-context-total-ceiling">{ceilingValue}</s>
          </span>
          <span className="model-context-scrub-hover model-context-scrub-ghost" aria-hidden="true">
            <span className="model-context-value-percent">100%</span>
            <span className="model-context-value-sep">|</span>
            <span className="model-context-value-window" style={windowStyle}>{windowSlot}</span>
          </span>
        </span>
      </span>
    </span>
    {(dragging || capped) && <span className="model-context-track" aria-hidden="true" data-dragging={dragging || undefined}>
      <span style={{ width: `${percent}%` }} />
      {dragging && <>
        <i style={{ width: `${MIN_ADJUSTABLE_CONTEXT_WINDOW * 100 / ceiling}%` }} />
        <b style={{ left: `${Math.min(100, options.used * 100 / ceiling)}%` }} />
      </>}
    </span>}
    {hud && createPortal(<div className="model-context-hud" role="status" data-level={critical ? "critical" : due ? "warning" : undefined}>
      <strong className="model-context-hud-value">
        <span className="model-context-hud-live">
          <span className="model-context-value-percent">{percent}%</span>
          <span className="model-context-value-sep"> · </span>
          <span className="model-context-value-window" style={windowStyle}>{windowValue}</span>
          <span className="model-context-hud-total"> / {ceilingValue}</span>
        </span>
        <span className="model-context-hud-ghost" aria-hidden="true">
          <span className="model-context-value-percent">100%</span>
          <span className="model-context-value-sep"> · </span>
          <span className="model-context-value-window" style={windowStyle}>{windowSlot}</span>
          <span className="model-context-hud-total"> / {ceilingValue}</span>
        </span>
      </strong>{hint && <span>{hint}</span>}
    </div>, hud)}
  </>;
}
