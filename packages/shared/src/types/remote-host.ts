/**
 * Renderer-facing shape of one paired RACP-WS Host (another PI-Desktop or a
 * headless `aiuo-host`). The device token that authenticates the connection stays
 * inside Electron main — the renderer only sees the routing key, label,
 * addresses, live connection state, and negotiated RACP metadata.
 *
 * Companion of `RemoteHostRecord` inside main (which additionally carries
 * `deviceToken`).
 */
import type { RacpProjectSummary, RacpRole, RacpSessionMode, RacpPermissionMode } from "../racp.js";
import type { SessionSummary } from "./sessions.js";
import type { AskToolRequest, ToolPermissionRequest } from "./agent.js";

/** Every paired Host speaks RACP-WS directly (Noise encrypted or loopback). */
export type RemoteHostTransport = "direct";

export type RemoteHostConnectionStatus =
  | "connected"
  | "connecting"
  | "reconnecting"
  | "disconnected"
  | "action-required";

export type RemoteHostSummary = {
  hostKey: string;
  label: string;
  url: string;
  connected: boolean;
  /** Additive display state; absent on summaries produced by older desktop versions. */
  status?: RemoteHostConnectionStatus;
  transport?: RemoteHostTransport;
  /** All known RACP-WS endpoints for this Host, preferred address first. */
  endpoints?: string[];
  /** Negotiated server version from `connection/initialize`, when connected. */
  serverVersion?: string;
  /** Negotiated server kind (e.g. `"desktop"` or `"aiuo-host"`), when connected. */
  serverKind?: string;
  /** Roles granted to this device by the Host, when connected. */
  roles?: RacpRole[];
  /** True only for a pre-upgrade SSH record kept on disk until the user re-pairs or removes it. */
  legacySsh?: boolean;
};

/**
 * Input for `remoteHostPair`. Accepts either a full `aiuo://pair#...` Noise
 * pairing code (from PI-Desktop or `aiuo-host pair`) or a loopback RACP URL
 * paired with a single-use `ppt1.` pairing token.
 */
export type RemoteHostPairRequest = {
  /** `aiuo://pair#...` pairing code, or a loopback RACP endpoint URL. */
  url: string;
  /** Single-use `ppt1.` token when `url` is a loopback endpoint rather than a pairing code. */
  pairingToken?: string;
  /** Human label; the Host records it against the minted device. */
  label: string;
  /** Optional stable routing key; absent means the desktop derives one. */
  hostKey?: string;
};

export type RemoteHostPairResult = {
  host: RemoteHostSummary;
};

export type RemoteHostUpdateRequest = {
  hostKey: string;
  /** New display label, if renaming. */
  label?: string;
  /** Replacement RACP-WS address or `host:port`; the Host's pinned public key still has to match. */
  endpoint?: string;
};

export type RemoteHostUpdateResult = {
  host: RemoteHostSummary;
};

export type RemoteHostRemoveRequest = {
  hostKey: string;
};

/** Remote filesystem paths are interpreted by the Host, never by Desktop. */
export type RemoteHostProjectsRequest = { hostKey: string };
export type RemoteHostProjectsResult = { projects: RacpProjectSummary[] };
/** Remote Host paths are display/selection data, never local workspace targets. */
export type RemoteHostBrowseProjectsRequest = { hostKey: string; path?: string };
export type RemoteHostBrowseProjectsResult = {
  path: string;
  parent?: string;
  entries: { name: string; path: string }[];
};
export type RemoteHostRegisterProjectRequest = { hostKey: string; path: string };
export type RemoteHostRegisterProjectResult = { project: RacpProjectSummary & { path?: string } };
export type RemoteHostSessionsRequest = { hostKey: string };
export type RemoteHostSessionsResult = { sessions: SessionSummary[] };
export type RemoteHostCreateSessionRequest = {
  hostKey: string;
  projectId?: string;
  title?: string;
  mode?: RacpSessionMode;
  permissionMode?: RacpPermissionMode;
};
export type RemoteHostCreateSessionResult = { session: SessionSummary };
export type RemoteHostReconnectRequest = { hostKey: string };

/** Main-to-renderer reconciliation only; never a remote mutation request. */
export type RemoteInteractionUpdate = { sessionId: string } & (
  | { kind: "snapshot"; permissions: ToolPermissionRequest[]; asks: AskToolRequest[] }
  | { kind: "resolved"; requestKind: "permission" | "ask"; requestId: string }
);
