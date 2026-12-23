/** Idle Quit's in-memory activity probe. Retained idle runtimes do not count. */
export function getSidecarHealth(
  runtimes: ReadonlyMap<string, { getStatus(): { isRunning: boolean } }>,
  scheduler: { hasAnyActiveOrPending(): boolean },
  nativeTurnActive: boolean,
) {
  return {
    ok: true,
    runtimes: runtimes.size,
    busy: nativeTurnActive || scheduler.hasAnyActiveOrPending() ||
      [...runtimes.values()].some((runtime) => runtime.getStatus().isRunning),
  };
}
