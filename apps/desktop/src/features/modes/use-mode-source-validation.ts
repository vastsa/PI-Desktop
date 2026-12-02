import { useEffect, useMemo, useRef, useState } from "react";
import type { ModeDocumentValidation } from "@pi-desktop/shared";
import type { ModeBundleDraft } from "./mode-bundle-model";
import { modesApi } from "./modes-api";

export const MODE_VALIDATION_DELAY_MS = 400;

type Draft = string | ModeBundleDraft;

export function validateModeDraft(id: string, draft: Draft) {
  return modesApi.validate(typeof draft === "string" ? { id, source: draft, format: "legacy" } : { id, ...draft });
}

/** Legacy compatibility is checked while editing; Save checks the full submitted draft. */
export function useModeSourceValidation(
  document: { id: string } | null,
  draft: Draft | null,
  preview: boolean,
  delayMs: number = MODE_VALIDATION_DELAY_MS,
) {
  // Identity distinguishes reopening a document or reverting to the same text.
  const key = useMemo(() => ({ document, draft }), [document, draft]);
  const [answer, setAnswer] = useState<{ key: typeof key; result: ModeDocumentValidation | null } | null>(null);
  const sequence = useRef(0);

  useEffect(() => {
    if (!preview || !document || draft === null) return;
    const ticket = ++sequence.current;
    const timer = window.setTimeout(() => {
      if (ticket !== sequence.current) return;
      void validateModeDraft(document.id, draft).then(
        (result) => {
          if (ticket === sequence.current) setAnswer({ key, result });
        },
        (error: unknown) => {
          if (ticket !== sequence.current) return;
          console.warn("[modes] validation failed", error);
          setAnswer({ key, result: null });
        },
      );
    }, delayMs);
    return () => {
      sequence.current += 1;
      window.clearTimeout(timer);
    };
  }, [document, draft, key, preview, delayMs]);

  const current = answer?.key === key ? answer : null;
  return {
    validation: current?.result ?? null,
    pending: preview && !!document && draft !== null && !current,
    record: (result: ModeDocumentValidation) => {
      // A preview already in flight cannot supersede a Save result.
      sequence.current += 1;
      setAnswer({ key, result });
    },
  };
}
