import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { useAppStore } from "../../../stores/app-store";

const empty: ReadonlySet<string> = new Set();
const Context = createContext<{ open: ReadonlySet<string>; toggle: (id: string) => void } | null>(null);

/** A checkpoint may move from tail to history. Its choice lasts for this visit,
 * not for the lifetime of a retained pane or a transcript reading bookmark. */
export function CompactionDisclosureProvider({ visibleSessionId, children }: {
  visibleSessionId?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(empty);
  useLayoutEffect(() => {
    setOpen(empty);
    if (!visibleSessionId) return;
    // Selecting the already-visible session starts a new visit without hiding
    // its pane. Reset on selection, not when the asynchronous detail read lands.
    return useAppStore.subscribe((state, previous) => {
      if (state.selectingSessionId === visibleSessionId && previous.selectingSessionId !== visibleSessionId) {
        setOpen(empty);
      }
    });
  }, [visibleSessionId]);
  const toggle = useCallback((id: string) => {
    setOpen((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const value = useMemo(() => ({ open, toggle }), [open, toggle]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useCompactionDisclosure(id: string) {
  const choices = useContext(Context);
  if (!choices) throw new Error("Compaction disclosure requires a transcript visit");
  return { open: choices.open.has(id), toggle: () => choices.toggle(id) };
}
