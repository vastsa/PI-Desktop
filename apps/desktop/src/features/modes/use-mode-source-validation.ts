import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ModeDocumentValidation } from "@pi-desktop/shared";
import type { ModeBundleDraft } from "./mode-bundle-model";
import { modesApi } from "./modes-api";

type Draft = string | ModeBundleDraft;

/** A blur and the subsequent Save can share a read-only check, never a write. */
export function useModeSourceValidation(
  document: { id: string } | null,
  draft: Draft | null,
  previewLegacy: boolean,
  localProblem: string | undefined,
) {
  const key = useMemo(() => ({ document, draft, localProblem }), [document, draft, localProblem]);
  const active = useRef<typeof key | null>(null);
  const task = useRef<Promise<ModeDocumentValidation> | null>(null);
  const notified = useRef(false);
  const [answer, setAnswer] = useState<{ key: typeof key; result: ModeDocumentValidation | null } | null>(null);
  useLayoutEffect(() => {
    active.current = key;
    return () => { active.current = null; task.current = null; notified.current = false; };
  }, [key]);

  const check = useCallback(async (notifyOnce = false) => {
    const { document, draft, localProblem } = key;
    if (active.current !== key || !document || draft === null || (notifyOnce && notified.current)) return null;
    if (notifyOnce) notified.current = true;
    try {
      task.current ??= localProblem
        ? Promise.resolve({ ok: false, errors: [localProblem], warnings: [] })
        : modesApi.validate(typeof draft === "string" ? { id: document.id, source: draft, format: "legacy" } : { id: document.id, ...draft });
      const result = await task.current;
      if (active.current !== key) return null;
      setAnswer({ key, result });
      return result;
    } catch (error) {
      if (active.current !== key) return null;
      task.current = null;
      notified.current = false;
      setAnswer({ key, result: null });
      throw error;
    }
  }, [key]);

  useEffect(() => {
    if (previewLegacy) void check().catch((error: unknown) => console.warn("[modes] validation failed", error));
  }, [check, previewLegacy]);

  const current = answer?.key === key ? answer : null;
  return {
    check,
    validation: current?.result ?? null,
    pending: previewLegacy && !!document && draft !== null && !current,
    record: (result: ModeDocumentValidation) => {
      if (active.current !== key) return;
      task.current = Promise.resolve(result);
      setAnswer({ key, result });
    },
  };
}
