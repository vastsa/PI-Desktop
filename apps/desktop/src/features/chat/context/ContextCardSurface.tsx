import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { IconListChecks } from "../../../components/icons";
import { Panel, TooltipButton } from "../../../components/ui";

/** Breakpoint belongs to the available message area, not the app window. */
const DOCK_MIN_WIDTH = 880;

export function ContextCardSurface({ children }: { children: (leave: () => void) => ReactNode }) {
  const { t } = useTranslation();
  const title = t("chat.contextCard.title");
  const id = useId();
  const host = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const transferFocus = useRef(false);
  const [wide, setWide] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const pane = host.current?.parentElement;
    if (!pane) return;
    let previous: boolean | undefined;
    const measure = () => {
      const wideEnough = pane.clientWidth >= DOCK_MIN_WIDTH;
      if (wideEnough === previous) return;
      transferFocus.current = previous !== undefined && !!host.current?.contains(document.activeElement);
      previous = wideEnough;
      setWide(wideEnough);
      if (wideEnough) setOpen(false);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!transferFocus.current) return;
    transferFocus.current = false;
    if (document.activeElement === document.body || host.current?.contains(document.activeElement)) {
      (wide ? panel.current : trigger.current)?.focus({ preventScroll: true });
    }
  }, [wide]);
  const close = useCallback((restore: boolean) => {
    setOpen(false);
    if (restore) trigger.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (open && !wide) panel.current?.focus({ preventScroll: true });
  }, [open, wide]);
  useEffect(() => {
    if (wide || !open) return;
    const outside = (event: Event) => {
      if (!(event.target instanceof Node) || host.current?.contains(event.target)) return;
      close(false);
      if (event.type === "pointerdown") requestAnimationFrame(() => {
        if (document.activeElement === document.body) trigger.current?.focus({ preventScroll: true });
      });
    };
    const escape = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && event.key === "Escape") {
        event.preventDefault();
        close(true);
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open, wide, close]);
  return <div ref={host} className="session-context-slot" data-layout={wide ? "inline" : "compact"}>
    {!wide && <TooltipButton ref={trigger} type="button" className="session-context-trigger" tooltip={title}
      aria-expanded={open} aria-controls={open ? id : undefined} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
      <IconListChecks size={16} /></TooltipButton>}
    {(wide || open) && <div ref={panel} id={id} className="session-context-surface" tabIndex={wide ? 0 : -1}
      role={wide ? "complementary" : "dialog"} aria-label={title}>
      <Panel className="session-context-card"><h2>{title}</h2>{children(() => { if (open) close(true); })}</Panel>
    </div>}
  </div>;
}
