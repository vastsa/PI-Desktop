import { describe, expect, it } from "vitest";
import { compareSemver, isNewerVersion } from "./semver.js";

describe("semver comparison", () => {
  it("orders stable, prerelease, and numeric prerelease identifiers", () => {
    expect(compareSemver("0.26.0", "0.26.0")).toBe(0);
    expect(compareSemver("v0.26.0", "0.26.0")).toBe(0);
    expect(compareSemver("0.26.0", "0.26.0-beta.7")).toBe(1);
    expect(compareSemver("0.26.0-beta.10", "0.26.0-beta.2")).toBe(1);
    expect(compareSemver("0.26.0-beta.7", "0.26.0-beta.8")).toBe(-1);
    expect(compareSemver("0.27.0-beta.1", "0.26.9")).toBe(1);
    expect(compareSemver("not-a-version", "0.26.0")).toBeNull();
  });

  it("reports whether a candidate version is strictly newer", () => {
    expect(isNewerVersion("0.26.0-beta.8", "0.26.0-beta.7")).toBe(true);
    expect(isNewerVersion("0.26.0", "0.26.0-beta.7")).toBe(true);
    expect(isNewerVersion("0.26.0-beta.7", "0.26.0-beta.7")).toBe(false);
    expect(isNewerVersion("0.25.0", "0.26.0-beta.7")).toBe(false);
    expect(isNewerVersion(undefined, "0.26.0")).toBe(false);
  });
});
