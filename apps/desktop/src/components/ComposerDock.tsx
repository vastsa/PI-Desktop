import { useEffect, useRef, type ReactNode } from "react";
import { ModeRunStatusBar } from "../features/modes/ModeRunStatusBar";
import { TaskDock } from "./TaskDock";

/** The transcript reserves the measured height of this entire stack, including both overlays. */
export function ComposerDock({ variant, sessionId, localToolsAllowed, children }: {
  variant: "home" | "docked";
  sessionId?: string | null;
  localToolsAllowed: boolean;
  children: ReactNode;
}) {
  const dockRef = useRef<HTMLDivElement>(null);
  const publishedHeight = useRef(-1);

  useEffect(() => {
    const dock = dockRef.current;
    if (!dock) return;
    const publish = () => {
      const height = Math.round(dock.getBoundingClientRect().height);
      // Avoid invalidating document style for an unchanged reserve.
      if (height === publishedHeight.current) return;
      publishedHeight.current = height;
      document.documentElement.style.setProperty("--composer-dock-height", `${height}px`);
    };
    publish();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(publish);
    observer.observe(dock);
    return () => observer.disconnect();
  }, [variant]);

  return (
    <div ref={dockRef} className={`composer-dock composer-dock-${variant}`} data-composer-dock={variant}>
      <div className="composer-stack">
        {sessionId ? <ModeRunStatusBar sessionId={sessionId} /> : null}
        {sessionId && localToolsAllowed ? <TaskDock sessionId={sessionId} /> : null}
        {children}
      </div>
    </div>
  );
}
