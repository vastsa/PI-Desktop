import type { TrustedExtensionSpec } from "@pi-desktop/shared";

export function extensionIdentity(spec: TrustedExtensionSpec): string {
  return JSON.stringify([spec.id, spec.pluginId, spec.pluginRuntimeId, spec.contextStrategies]);
}
