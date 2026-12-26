import { createAsyncContinuationServices as createServices } from "@pi-desktop/host-runtime";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";

export { createSubagentContinuationCoordinator, sessionHasPendingBackgroundWork } from "@pi-desktop/host-runtime";

export function createAsyncContinuationServices(deps: Omit<Parameters<typeof createServices>[0], "onCircuitBreakerTripped"> & {
  sendToast: (message: string) => void;
  getLocale: () => string;
}) {
  return createServices({
    ...deps,
    onCircuitBreakerTripped: () => deps.sendToast(catalogs[resolveLocale(deps.getLocale())].taskDock.toastCircuitBreakerTripped),
  });
}
