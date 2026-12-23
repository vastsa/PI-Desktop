import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export const PaneVisibility = createContext(true);

const targets = new Map<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

export function observeSlot(element: Element, notify: (visible: boolean) => void) {
  observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries) targets.get(entry.target)?.(entry.isIntersecting);
  }, { rootMargin: "160px" });
  targets.set(element, notify);
  observer.observe(element);
  return () => {
    targets.delete(element);
    observer?.unobserve(element);
    if (!targets.size) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}

export function VisibleSlot({ children }: { children: ReactNode }) {
  const active = useContext(PaneVisibility);
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined");
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !active || typeof IntersectionObserver === "undefined") return;
    return observeSlot(element, (visible) => {
      if (visible) element.style.minHeight = "";
      else if (element.offsetHeight) element.style.minHeight = `${element.offsetHeight}px`;
      setNear(visible);
    });
  }, [active]);
  return <div ref={ref}>{active && near ? children : null}</div>;
}
