import { PI_ATTRIBUTION, type ClientIdentity } from "@earendil-works/pi-ai";

/**
 * Match pi-coding-agent's `getClientIdentity()` for the pinned Pi release.
 * Kept local because pi-coding-agent is a runtime dependency for native Pi
 * sessions, while the desktop agent loop should not import the CLI package.
 */
export const DESKTOP_AGENT_IDENTITY: ClientIdentity = {
  userAgent: "detailed",
  version: "1.11.0",
  client: "pi-coding-agent",
  attribution: PI_ATTRIBUTION,
};
