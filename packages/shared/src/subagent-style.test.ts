import { describe, expect, it } from "vitest";
import { isSubagentStyle, resolveSubagentStyle } from "./subagent-style.js";

describe("subagent style", () => {
  it("accepts the two supported settings values", () => {
    expect(isSubagentStyle("transcript")).toBe(true);
    expect(isSubagentStyle("rows")).toBe(true);
    expect(isSubagentStyle("bar")).toBe(false);
  });

  it("reads the retired bar as single rows without changing saved settings", () => {
    const settings = Object.freeze({ subagentStyle: "bar" });
    expect(resolveSubagentStyle(settings)).toBe("rows");
    expect(resolveSubagentStyle({ subagentStyle: "rows" })).toBe("rows");
  });

  it("keeps the topology for missing, explicit or unknown styles", () => {
    expect(resolveSubagentStyle()).toBe("transcript");
    expect(resolveSubagentStyle({ subagentStyle: "transcript" })).toBe("transcript");
    expect(resolveSubagentStyle({ subagentStyle: "unknown" })).toBe("transcript");
  });
});
