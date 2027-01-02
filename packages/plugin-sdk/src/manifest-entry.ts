import policy from "./declarative-manifest.json" with { type: "json" };
import type { PluginManifest } from "./index.js";

/** The installer and SDK use the same closed set, including top-level fields. */
export function manifestEntryError(manifest: Partial<PluginManifest>): string | undefined {
  if ("main" in manifest) {
    if (typeof manifest.main !== "string" || !manifest.main.trim()) {
      return "manifest.main must be a non-empty string";
    }
    return relativePathError(manifest.main, "manifest.main");
  }
  const { contributes, permissions } = manifest;
  if (
    manifest.schemaVersion !== 1 || !contributes || typeof contributes !== "object" ||
    Array.isArray(contributes) || !Object.keys(contributes).length
  ) {
    return "manifest.main is required unless the plugin only contributes skills or agent extensions";
  }
  const extra = Object.keys(manifest).find((key) => !policy.fields.includes(key));
  if (extra !== undefined) return `manifest.${extra} requires a main entry`;
  if (!manifest.name?.trim() || !manifest.version?.trim()) {
    return "manifest.name and manifest.version must be non-blank";
  }
  if (manifest.description !== undefined && typeof manifest.description !== "string") {
    return "manifest.description must be a string";
  }
  if (manifest.author !== undefined && typeof manifest.author !== "string") {
    return "manifest.author must be a string for plugins without main";
  }
  const required = new Set<string>();
  for (const [key, entries] of Object.entries(contributes)) {
    if (!Object.hasOwn(policy.permissions, key)) return `contributes.${key} requires a main entry`;
    if (!Array.isArray(entries) || !entries.length) return `contributes.${key} must be a non-empty array`;
    required.add(policy.permissions[key as keyof typeof policy.permissions]);
  }
  if (
    !Array.isArray(permissions) || permissions.some((p) => !required.has(p)) ||
    new Set(permissions).size !== required.size
  ) {
    return `Without main, declare only the required permissions: ${[...required].join(", ")}`;
  }
  return undefined;
}

export function relativePathError(value: string, field: string): string | undefined {
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\")) {
    return `${field} must not be an absolute path`;
  }
  if (value.split(/[\\/]/).includes("..")) {
    return `${field} must not contain ".."`;
  }
  return undefined;
}
