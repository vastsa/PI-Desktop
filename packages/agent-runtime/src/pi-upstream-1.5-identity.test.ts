import {
  formatUserAgent,
  getIdentityHeaders,
  mergeClientIdentity,
  PI_ATTRIBUTION,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { DESKTOP_AGENT_IDENTITY } from "./agent-identity.js";

describe("Pi client identity", () => {
  it("matches pi-coding-agent's identity and attribution behavior", () => {
    const identity = mergeClientIdentity(
      { attribution: PI_ATTRIBUTION },
      DESKTOP_AGENT_IDENTITY,
    );

    expect(identity).toEqual({
      userAgent: "detailed",
      version: "1.11.0",
      client: "pi-coding-agent",
      attribution: PI_ATTRIBUTION,
    });
    expect(formatUserAgent(identity)).toMatch(/^pi\/1\.11\.0 \(/);
    expect(formatUserAgent(identity)).toMatch(/ pi-coding-agent$/);

    const thirdParty = [
      {
        target: { provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
        attribution: {
          "HTTP-Referer": "https://pi.dev",
          "X-OpenRouter-Title": "pi",
          "X-OpenRouter-Categories": "cli-agent",
        },
      },
      {
        target: { provider: "nvidia", baseUrl: "https://integrate.api.nvidia.com/v1" },
        attribution: { "X-BILLING-INVOKE-ORIGIN": "Pi" },
      },
      {
        target: { provider: "opencode", baseUrl: "https://opencode.ai/zen/v1" },
        attribution: { "x-opencode-client": "pi" },
      },
    ];
    for (const { target, attribution } of thirdParty) {
      const headers = getIdentityHeaders(target, identity);
      expect(headers).toEqual({
        "User-Agent": expect.stringMatching(/^pi\/1\.11\.0 \(/),
        ...attribution,
      });
      expect(headers["User-Agent"]).not.toContain("pi-coding-agent");
    }

    const firstParty = getIdentityHeaders(
      { provider: "radius", baseUrl: "https://pi.dev/api" },
      identity,
    );
    expect(firstParty).toEqual({
      "User-Agent": expect.stringMatching(/^pi\/1\.11\.0 \(.* pi-coding-agent$/),
    });
  });
});
