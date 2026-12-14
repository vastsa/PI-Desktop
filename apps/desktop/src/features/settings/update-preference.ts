import type { AppSettings, UpdateChannel, UpdatePreference } from "@pi-desktop/shared";

export function isUpdatePreference(value: unknown): value is UpdatePreference {
  return value === "automatic" || value === "manual";
}

export async function persistUpdatePreference(
  value: string,
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>,
): Promise<boolean> {
  if (!isUpdatePreference(value)) return false;
  await saveSettings({ updatePreference: value });
  return true;
}

/** Release channel of an install; `stable` keeps the historical behavior. */
export const DEFAULT_UPDATE_CHANNEL: UpdateChannel = "stable";

export function isUpdateChannel(value: unknown): value is UpdateChannel {
  return value === "stable" || value === "beta";
}

export async function persistUpdateChannel(
  value: string,
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>,
): Promise<boolean> {
  if (!isUpdateChannel(value)) return false;
  await saveSettings({ updateChannel: value });
  return true;
}
