/**
 * Suppresses React 19 development-mode DevTools Performance Tracks measures
 * unless explicitly opted in.
 *
 * In `react-dom-client.development.js`, `logComponentRender()` serializes full
 * untruncated string props into `detail.devtools.properties` and passes them to
 * `performance.measure("\u200b" + name, options)` without ever calling
 * `performance.clearMeasures()`. During long streaming updates, Blink retains
 * every structured-cloned `detail` buffer in `WTF::Partitions::BufferPartition`
 * outside the V8 heap until the renderer hits PartitionAlloc OOM.
 */

const REACT_COMPONENTS_TRACK = "Components \u269b";
const REACT_SCHEDULER_TRACK_GROUP = "Scheduler \u269b";
const REACT_MEASURE_PREFIX = "\u200b";

/**
 * Set `globalThis.__PI_ENABLE_REACT_PERF_MEASURES__ = true` before startup when
 * deliberately capturing React DevTools performance tracks in development.
 */
export const ENABLE_REACT_PERF_MEASURES_FLAG =
  "__PI_ENABLE_REACT_PERF_MEASURES__";

const installedGuards = new WeakMap<object, { restore: () => void }>();

export function isReactDevToolsMeasure(
  name: string,
  startOrMeasureOptions?: string | PerformanceMeasureOptions,
): boolean {
  if (!startOrMeasureOptions || typeof startOrMeasureOptions !== "object") {
    return false;
  }
  const detail = (startOrMeasureOptions as PerformanceMeasureOptions).detail;
  if (!detail || typeof detail !== "object") {
    return false;
  }
  const devtools = (detail as { devtools?: unknown }).devtools;
  if (!devtools || typeof devtools !== "object") {
    return false;
  }
  const { track, trackGroup } = devtools as {
    track?: unknown;
    trackGroup?: unknown;
  };
  return (
    track === REACT_COMPONENTS_TRACK ||
    trackGroup === REACT_SCHEDULER_TRACK_GROUP ||
    (typeof name === "string" && name.startsWith(REACT_MEASURE_PREFIX))
  );
}

export function installDevReactMeasureGuard(
  perf: Pick<Performance, "measure"> | undefined = globalThis.performance,
  env: Record<string, unknown> = globalThis as Record<string, unknown>,
): () => void {
  if (!perf || typeof perf.measure !== "function") {
    return () => {};
  }
  const existing = installedGuards.get(perf);
  if (existing) {
    return existing.restore;
  }

  const originalMeasure = perf.measure;
  const assignMeasure = (fn: Performance["measure"]): void => {
    try {
      perf.measure = fn;
    } catch {
      Object.defineProperty(perf, "measure", {
        value: fn,
        configurable: true,
        writable: true,
      });
    }
  };

  function guardedMeasure(
    this: Performance,
    ...args: Parameters<Performance["measure"]>
  ): PerformanceMeasure {
    if (
      env[ENABLE_REACT_PERF_MEASURES_FLAG] !== true &&
      isReactDevToolsMeasure(args[0], args[1])
    ) {
      // React 19 dev call sites discard the returned PerformanceMeasure.
      return undefined as unknown as PerformanceMeasure;
    }
    return originalMeasure.apply(this, args);
  }

  assignMeasure(guardedMeasure as Performance["measure"]);

  const restore = (): void => {
    if (perf.measure === guardedMeasure) {
      assignMeasure(originalMeasure);
    }
    installedGuards.delete(perf);
  };
  installedGuards.set(perf, { restore });
  return restore;
}
