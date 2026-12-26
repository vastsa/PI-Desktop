import { imageGenerationBindings } from "@pi-desktop/shared";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { providerServesChatModels } from "../../components/settings/default-model";
import { useAppStore } from "../../stores/app-store";
import { useAppDialogLayer } from "../app/app-dialog-layer";
import {
  planStartupGuide,
  resolveAppOverlay,
  STARTUP_GUIDE_VERSION,
  startupGuideFor,
  type StartupGuidePlan,
} from "./app-overlay-model";
import {
  loadStartupGuideCompletedVersion,
  saveStartupGuideCompletedVersion,
} from "./app-overlay-preferences";
import { useStartupGuideRequest } from "./startup-guide-request";
import type { StartupGuideExit } from "./StartupGuideDialog";

// The dialogs carry the Settings destinations and a Markdown renderer; keep
// them out of the startup bundle until one is actually shown.
const SettingsDialog = lazy(() =>
  import("../settings/SettingsDialog").then((module) => ({ default: module.SettingsDialog })),
);
const StartupGuideDialog = lazy(() =>
  import("./StartupGuideDialog").then((module) => ({ default: module.StartupGuideDialog })),
);

/** Whether any configured provider can run a chat model right now. */
function useHasUsableModel(): boolean {
  const providers = useAppStore((s) => s.providers);
  const providerModels = useAppStore((s) => s.providerModels);
  const imageGeneration = useAppStore((s) => s.settings?.imageGeneration);
  const imageGenerationModels = useAppStore((s) => s.settings?.imageGenerationModels);
  return useMemo(() => {
    const images = imageGenerationBindings(imageGenerationModels, imageGeneration);
    return providers.some((provider) =>
      providerServesChatModels(provider, images, providerModels),
    );
  }, [providers, providerModels, imageGeneration, imageGenerationModels]);
}

type ActiveGuide = { plan: StartupGuidePlan; source: "auto" | "manual" };

/**
 * Owns the app-level modal overlays and shows at most one of them, by
 * priority: startup guide > Settings. A Settings request made while the guide
 * is up stays pending (`settingsOpen`) and opens once it is gone.
 *
 * The automatic guide is decided once, when the shell first becomes
 * interactive (`active`), so the audience cannot change mid-guide. A replay
 * requested from Settings shows the guide for the user's current state and
 * never touches the first-launch marker.
 *
 * Release notes live in their own surface (features/updates): they are not a
 * modal, so they do not compete here — they step aside while one of these
 * dialogs is up and come back afterwards.
 */
export function AppOverlayHost({ active }: { active: boolean }) {
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);
  const replayRequested = useStartupGuideRequest((s) => s.requested);
  const clearReplay = useStartupGuideRequest((s) => s.clear);
  const suppressed = useStartupGuideRequest((s) => s.suppressed);
  const hasUsableModel = useHasUsableModel();
  const [decided, setDecided] = useState(false);
  const [guide, setGuide] = useState<ActiveGuide | null>(null);

  useEffect(() => {
    if (!active || decided) return;
    setDecided(true);
    // Screenshot capture and automation drive a fixed scene; first-run hints
    // would cover it.
    if (window.__PI_CAPTURE__ || suppressed) return;
    const plan = planStartupGuide({
      completedVersion: loadStartupGuideCompletedVersion(),
      hasUsableModel,
    });
    if (plan) setGuide({ plan, source: "auto" });
  }, [active, decided, hasUsableModel, suppressed]);

  // Suppression may arrive after the decision: drop what is showing without
  // recording it as seen.
  useEffect(() => {
    if (!suppressed) return;
    setGuide((current) => (current?.source === "auto" ? null : current));
  }, [suppressed]);

  useEffect(() => {
    if (!replayRequested) return;
    clearReplay();
    setGuide((current) => current ?? { plan: startupGuideFor(hasUsableModel), source: "manual" });
  }, [replayRequested, clearReplay, hasUsableModel]);

  const overlay = active
    ? resolveAppOverlay({ guide: guide !== null, settings: settingsOpen })
    : null;

  // These two dialogs own the screen while they are up. The release update
  // cards step aside for them and come back on the same card afterwards.
  const setDialogOpen = useAppDialogLayer((state) => state.setDialogOpen);
  useEffect(() => {
    setDialogOpen(overlay !== null);
  }, [overlay, setDialogOpen]);
  useEffect(() => () => setDialogOpen(false), [setDialogOpen]);

  const exitGuide = useCallback((exit: StartupGuideExit) => {
    if (guide?.source === "auto") saveStartupGuideCompletedVersion(STARTUP_GUIDE_VERSION);
    setGuide(null);
    if (exit === "openShortcuts") setSettingsTab("shortcuts");
  }, [guide?.source, setSettingsTab]);

  let dialog = null;
  if (overlay === "guide" && guide) {
    dialog = (
      <StartupGuideDialog
        plan={guide.plan}
        hasUsableModel={hasUsableModel}
        onExit={exitGuide}
      />
    );
  } else if (overlay === "settings") {
    dialog = <SettingsDialog onClose={closeSettings} />;
  }
  return dialog ? <Suspense fallback={null}>{dialog}</Suspense> : null;
}
