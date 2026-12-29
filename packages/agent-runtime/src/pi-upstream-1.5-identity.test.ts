import { getIdentityHeaders, mergeClientIdentity, PI_ATTRIBUTION } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { DESKTOP_AGENT_IDENTITY } from "./agent-identity.js";

describe("Pi client identity", () => {
  it("sends only pi-ai's detailed User-Agent, without Pi attribution or a pi client token", () => {
    // pi-agent-core's default identity since 1.11.0: attribution plus its own client token.
    const identity = mergeClientIdentity(
      { attribution: PI_ATTRIBUTION, client: "pi-agent-core" },
      DESKTOP_AGENT_IDENTITY,
    );

    expect(identity?.attribution).toBeNull();
    for (const target of [
      { provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
      { provider: "nvidia", baseUrl: "https://integrate.api.nvidia.com/v1" },
      { provider: "opencode", baseUrl: "https://opencode.ai/zen/v1" },
      { provider: "anthropic", baseUrl: "https://api.anthropic.com" },
      // pi's own services would otherwise receive the `pi-agent-core` client token.
      { provider: "radius", baseUrl: "https://radius.pi.dev/v1" },
    ]) {
      const headers = getIdentityHeaders(target, identity);
      expect(Object.keys(headers)).toEqual(["User-Agent"]);
      expect(headers["User-Agent"]).toMatch(/^pi\/1\.11\.0 \([^)]*\)$/);
    }
  });
});
