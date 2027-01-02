import { expect, it } from "vitest";
import { validateManifest } from "../src/index.js";
import cases from "./declarative-manifests.json" with { type: "json" };

// host-core reads the same cases and checks the referenced files on disk.
for (const kind of ["valid", "invalid"] as const) {
  for (const patch of cases[kind]) {
    it(`treats ${JSON.stringify(patch)} as ${kind}`, () => {
      const result = validateManifest({ ...cases.base, ...patch });
      expect(result.ok, result.error).toBe(kind === "valid");
    });
  }
}
