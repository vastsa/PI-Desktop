import type { ClientIdentity } from "@earendil-works/pi-ai";

/**
 * Preserve pi-ai's detailed User-Agent without opting requests into pi attribution headers
 * or naming a pi client (pi-agent-core's default `pi-agent-core` token since Pi 1.11).
 */
export const DESKTOP_AGENT_IDENTITY: ClientIdentity = { attribution: null, client: "" };
