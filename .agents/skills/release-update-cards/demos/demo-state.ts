/*
  Shared plumbing for the demo stages.

  A scene beat commits a plain JSON patch. Everything a demo paints is therefore
  read from `state` through these helpers, and a demo that owns a real control
  (a button that writes settings, a slider that commits a level) keeps a local
  mirror of only that part. Incoming state always wins: a later beat can restate
  the truth, and the local mirror can never fight it.
*/
import { useEffect, useRef, useState } from "react";
import type { DemoState } from "./fixtures";

export function readString(state: DemoState, key: string, fallback: string): string {
  const value = state[key];
  return typeof value === "string" ? value : fallback;
}

export function readNumber(state: DemoState, key: string, fallback: number): number {
  const value = state[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function readBoolean(state: DemoState, key: string, fallback: boolean): boolean {
  const value = state[key];
  return typeof value === "boolean" ? value : fallback;
}

/**
 * A local mirror seeded from the beat's state.
 *
 * The mirror is what a real control changes; the next beat's patch replaces it
 * wholesale, so a scene can always re-take control without a stale value
 * surviving a re-mount. The comparison is on JSON, which is enough for the
 * flat records a scene carries.
 */
export function useDrivenState<T>(incoming: T): [T, (next: T) => void] {
  const key = JSON.stringify(incoming) ?? "";
  const [local, setLocal] = useState<T>(incoming);
  const seen = useRef(key);
  useEffect(() => {
    if (seen.current === key) return;
    seen.current = key;
    setLocal(incoming);
    // `incoming` is fully described by `key`; depending on it would reset the
    // mirror on every parent render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return [local, setLocal];
}

/** A CSS selector inside this stage, resolved from the demo's own root. */
export function findIn(root: HTMLElement | null, selector: string): HTMLElement | null {
  if (!root) return null;
  const node = root.querySelector(selector);
  return node instanceof HTMLElement ? node : null;
}
