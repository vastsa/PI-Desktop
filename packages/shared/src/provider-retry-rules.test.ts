import { describe, expect, it } from "vitest";
import {
  isValidProviderRetryRules,
  matchesProviderRetryRule as matches,
  normalizeProviderRetryRules,
} from "./provider-retry-rules.js";

const rule = { providerId: "pool", statusCode: 402, keyword: "insufficient credits" };

describe("provider retry rules", () => {
  it("keeps additional retries off without explicit rules", () => {
    expect(matches(undefined, "pool", 402, rule.keyword)).toBe(false);
    expect(matches([], "pool", 402, rule.keyword)).toBe(false);
    expect(isValidProviderRetryRules([])).toBe(true);
  });

  it("requires the exact provider and every supplied condition", () => {
    expect(matches([rule], "pool", 402, "Error: INSUFFICIENT CREDITS")).toBe(true);
    expect(matches([rule], "other", 402, rule.keyword)).toBe(false);
    expect(matches([rule], "pool", 401, rule.keyword)).toBe(false);
    expect(matches([rule], "pool", undefined, `402 ${rule.keyword}`)).toBe(false);
    expect(matches([rule], "pool", 402, "wrong message")).toBe(false);
  });

  it("allows either condition alone and treats keywords as literal text", () => {
    const rules = normalizeProviderRetryRules([
      { providerId: "pool", statusCode: 402 },
      { providerId: " pool ", keyword: "  [quota].*  " },
    ]);
    expect(matches(rules, "pool", 402, "")).toBe(true);
    expect(matches(rules, "pool", undefined, "[quota].* exhausted")).toBe(true);
    expect(matches(rules, "pool", 401, "quota exhausted")).toBe(false);
  });

  it("rejects malformed input without broadening an individual rule", () => {
    for (const value of [undefined, true, {}, [null], [rule, {}], [Array(2)], Array(33).fill(rule),
      ...[{ providerId: "pool" }, { ...rule, providerId: " " }, { ...rule, statusCode: 399 },
        { ...rule, statusCode: 600 }, { ...rule, statusCode: 402.1 }, { ...rule, statusCode: "402" },
        { ...rule, keyword: "  " }, { ...rule, keyword: "😀".repeat(101) }, { ...rule, glob: true },
      ].map((entry) => [entry]),
    ]) {
      expect(isValidProviderRetryRules(value)).toBe(false);
      expect(normalizeProviderRetryRules(value)).toEqual([]);
    }
    expect(isValidProviderRetryRules(Array(32).fill(rule))).toBe(true);
  });
});
