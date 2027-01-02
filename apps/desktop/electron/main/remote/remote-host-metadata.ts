import { RACP_WS_PATH, type RemoteHostTransport } from "@pi-desktop/shared";
import type { RemoteHostRecord } from "./remote-host-registry.js";

/** The pinned identity of a Host reached over the Noise channel; malformed pins never fall back to plaintext. */
export function noiseMetadataOf(record: RemoteHostRecord): { hostId: string; hostPublicKey: string } | null {
  const noise = record.metadata?.noise as { hostId?: unknown; hostPublicKey?: unknown } | undefined;
  if (noise === undefined) return null;
  if (typeof noise?.hostId !== "string" || !noise.hostId.trim() || typeof noise.hostPublicKey !== "string" || !noise.hostPublicKey.trim()) {
    throw new Error("the saved Host key is damaged; pair again");
  }
  return { hostId: noise.hostId, hostPublicKey: noise.hostPublicKey };
}

/** Pre-upgrade SSH records stay readable on disk so the user can re-pair or remove them cleanly. */
export function isLegacySshRecord(record: RemoteHostRecord): boolean {
  return record.metadata?.transport === "ssh";
}

export function deviceIdOf(record: RemoteHostRecord): string | null {
  const deviceId = record.metadata?.deviceId;
  return typeof deviceId === "string" && deviceId.trim() ? deviceId.trim() : null;
}

export function serverMetadataOf(record: RemoteHostRecord): { serverVersion?: string; serverKind?: string } {
  const version = record.metadata?.lastServerVersion;
  const kind = record.metadata?.lastServerKind;
  return {
    ...(typeof version === "string" && version.trim() ? { serverVersion: version.trim() } : {}),
    ...(typeof kind === "string" && kind.trim() ? { serverKind: kind.trim() } : {}),
  };
}

/** Ordered list of RACP-WS endpoints to try, preferred address first. */
export function endpointsOf(record: RemoteHostRecord): string[] {
  const saved = Array.isArray(record.metadata?.endpoints)
    ? record.metadata.endpoints.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : [];
  const all = [record.url, ...saved].map((entry) => entry.trim()).filter(Boolean);
  return [...new Set(all)];
}

export function transportOf(_record: RemoteHostRecord): RemoteHostTransport {
  return "direct";
}

/**
 * Parse a user-typed RACP-WS address such as `192.168.1.5:3712`,
 * `https://box.example.com`, or `wss://box.example.com/v1/racp/ws`.
 * Returns `null` when the input is not a valid WebSocket endpoint.
 */
export function parseEndpointInput(text: string): string | null {
  const value = text.trim();
  if (!value || /[\s\u0000-\u001f]/.test(value)) return null;
  const withScheme = /^wss?:\/\//i.test(value)
    ? value
    : /^https?:\/\//i.test(value)
      ? value.replace(/^http/i, "ws")
      : `ws://${value}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "ws:" && parsed.protocol !== "wss:") || !parsed.hostname) return null;
  const pathname = parsed.pathname === "/" && !value.endsWith("/") ? RACP_WS_PATH : parsed.pathname;
  return `${parsed.protocol}//${parsed.host}${pathname}${parsed.search}`;
}
