import { describe, expect, it } from "vitest";
import { normalizePublicUrl, publicRacpEndpoint } from "./lan-webui.js";

describe("normalizePublicUrl", () => {
  it("normalizes bare HTTPS domains, https://, wss://, ports, and /v1/racp/ws", () => {
    expect(normalizePublicUrl("pi.example.com")).toBe("https://pi.example.com");
    expect(normalizePublicUrl("  PI.Example.COM/  ")).toBe("https://pi.example.com");
    expect(normalizePublicUrl("https://pi.example.com:443")).toBe("https://pi.example.com");
    expect(normalizePublicUrl("https://pi.example.com:8443/")).toBe("https://pi.example.com:8443");
    expect(normalizePublicUrl("https://pi.example.com/v1/racp/ws")).toBe("https://pi.example.com");
    expect(normalizePublicUrl("wss://pi.example.com/v1/racp/ws")).toBe("https://pi.example.com");
    expect(normalizePublicUrl("wss://pi.example.com:8443")).toBe("https://pi.example.com:8443");
    expect(normalizePublicUrl("https://[2001:db8::1]:8443")).toBe("https://[2001:db8::1]:8443");
    expect(publicRacpEndpoint("https://pi.example.com")).toBe("wss://pi.example.com/v1/racp/ws");
    expect(publicRacpEndpoint("https://pi.example.com:8443")).toBe("wss://pi.example.com:8443/v1/racp/ws");
  });

  it("rejects plaintext, credentials, subpaths, query strings, fragments, and invalid inputs", () => {
    for (const invalid of [
      "",
      "   ",
      "http://pi.example.com",
      "ws://pi.example.com/v1/racp/ws",
      "ftp://pi.example.com",
      "javascript:alert(1)",
      "https://user:pass@pi.example.com",
      "https://pi.example.com/subpath",
      "https://pi.example.com?token=1",
      "https://pi.example.com#frag",
      "pi.example.com extra",
      "https://pi.example.com/" + "a".repeat(600),
    ]) {
      expect(normalizePublicUrl(invalid), invalid).toBeNull();
    }
  });
});
