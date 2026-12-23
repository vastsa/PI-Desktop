/**
 * Pure rules for the app-level modal overlays: the startup guide and the
 * Settings dialog. Only one is on screen at a time, in the fixed priority
 * guide > settings; Settings waits until the guide is gone.
 *
 * Release notes are not part of this set: they are a non-modal surface
 * (features/updates) that steps aside while a dialog here is open.
 */

export type AppOverlay = "guide" | "settings";

export function resolveAppOverlay(pending: {
  guide: boolean;
  settings: boolean;
}): AppOverlay | null {
  if (pending.guide) return "guide";
  if (pending.settings) return "settings";
  return null;
}

// ---------------------------------------------------------------------------
// Startup guide

/** Bump to show the guide again to everyone after it gains new steps. */
export const STARTUP_GUIDE_VERSION = 1;

export type StartupGuideStep = "model" | "launcher";

export type StartupGuidePlan = {
  /** New users have no usable chat model yet; returning users already do. */
  audience: "new" | "returning";
  steps: readonly StartupGuideStep[];
};

/**
 * The guide for the user's current state: users who have not configured a
 * usable model yet get the (skippable) model step first.
 */
export function startupGuideFor(hasUsableModel: boolean): StartupGuidePlan {
  return hasUsableModel
    ? { audience: "returning", steps: ["launcher"] }
    : { audience: "new", steps: ["model", "launcher"] };
}

/**
 * The guide a launch shows automatically, or null once this guide version was
 * finished or skipped. Decided once per launch: configuring a model during
 * the guide must not switch the audience underneath the user.
 */
export function planStartupGuide(input: {
  completedVersion: number;
  hasUsableModel: boolean;
}): StartupGuidePlan | null {
  if (input.completedVersion >= STARTUP_GUIDE_VERSION) return null;
  return startupGuideFor(input.hasUsableModel);
}
