import { describe, expect, it } from "vitest";
import { EXPERT_REVISION_LOOP_GUARD_THRESHOLD } from "@pi-desktop/shared";
import { loopGuardRevisionCount } from "./ExpertConfirmationCard";

describe("loopGuardRevisionCount", () => {
  it("prefers an explicit structured revisionCount field when provided", () => {
    expect(
      loopGuardRevisionCount({
        title: "Custom title #99",
        summary: "Step 1 of 3 failed",
        revisionCount: 768,
      }),
    ).toBe(768);
  });

  it("extracts exact count from Host loop-guard title and summary templates even with noisy numbers in reason", () => {
    expect(
      loopGuardRevisionCount({
        title: "Suspected revision loop (512 revisions)",
        summary:
          'Expert "Rust Reviewer" has requested **512** consecutive revisions in this turn.\n\nLatest reason: PR #999 failed 3 times.',
      }),
    ).toBe(512);

    expect(
      loopGuardRevisionCount({
        title: "Custom localized header",
        summary:
          'Expert "Release Guard" has requested **256** consecutive revisions in this turn.\n\nLatest reason: issue #42 retry 2',
      }),
    ).toBe(256);
  });

  it("ignores unrelated numbers in arbitrary free text and falls back to the default threshold", () => {
    expect(
      loopGuardRevisionCount({
        title: "Check #42 warning (step 2)",
        summary: "Found **3** warnings across 14 files in 230ms.",
      }),
    ).toBe(EXPERT_REVISION_LOOP_GUARD_THRESHOLD);

    expect(
      loopGuardRevisionCount({
        title: "Suspected loop without count",
        summary: "No numbers anywhere in this message.",
      }),
    ).toBe(EXPERT_REVISION_LOOP_GUARD_THRESHOLD);
  });
});
