import { describe, expect, it } from "vitest";
import {
  applyLeadingTaskChip,
  canBackspaceLeadingTaskChip,
  detectInlineTaskCommand,
  enforceLeadingTaskChipPosition,
  findLeadingTaskChip,
  normalizeDraftTaskChipInput,
  removeLeadingTaskChipWithCaret,
  stripTaskChipFromDraft,
} from "./task-chip";
import { createFileReference, nextChipToken } from "./editor";
import {
  EXPERT_CHIP_MAX_CHARS,
  expertAvatarInitial,
  formatExpertChipName,
} from "../../experts/ComposerExpertPicker";

describe("composer leading task chip (`/plan`, `/goal`)", () => {
  it("pins the task chip at index 0 while preserving exact caret in single-line text", () => {
    const res = applyLeadingTaskChip({
      value: "hello world",
      references: [],
      cursor: 5, // between "hello" and " world"
      taskKind: "plan",
      label: "Plan",
      sessionId: "",
    });
    expect(res.value.startsWith(res.token)).toBe(true);
    expect(res.value.slice(1)).toBe("hello world");
    expect(res.cursor).toBe(6);
    expect(res.value.slice(1, res.cursor)).toBe("hello");
    expect(res.value.slice(res.cursor)).toBe(" world");
    expect(findLeadingTaskChip(res.value, res.references)).toMatchObject({
      kind: "plan",
      index: 0,
      token: res.token,
    });
  });

  it("preserves exact caret in multiline text when activating from line 2", () => {
    const text = "first line\nsecond line";
    const caretOnLine2 = "first line\nsec".length; // 14
    const res = applyLeadingTaskChip({
      value: text,
      references: [],
      cursor: caretOnLine2,
      taskKind: "goal",
      label: "Goal",
      sessionId: "s1",
    });
    expect(res.value.startsWith(res.token)).toBe(true);
    expect(res.value.slice(1, res.cursor)).toBe("first line\nsec");
    expect(res.value.slice(res.cursor)).toBe("ond line");
  });

  it("replaces plan <-> goal mutually exclusively at index 0 without shifting caret", () => {
    const first = applyLeadingTaskChip({
      value: "refactor auth module",
      references: [],
      cursor: 8, // "refactor| auth module"
      taskKind: "plan",
      label: "Plan",
      sessionId: "",
    });
    const second = applyLeadingTaskChip({
      value: first.value,
      references: first.references,
      cursor: first.cursor,
      taskKind: "goal",
      label: "Goal",
      sessionId: "",
    });
    expect(second.references.filter((r) => r.kind === "task")).toHaveLength(1);
    expect(second.value.startsWith(second.token)).toBe(true);
    expect(second.value.slice(1)).toBe("refactor auth module");
    expect(second.cursor).toBe(9);
    expect(second.value.slice(1, second.cursor)).toBe("refactor");
  });

  it("detects inline `/plan ` and `/goal ` (and ignores legacy `-mode` aliases, URLs, and paths)", () => {
    expect(detectInlineTaskCommand("/plan ", 6)).toEqual({ taskKind: "plan", start: 0, end: 6 });
    expect(detectInlineTaskCommand("hello /goal world", 12)).toEqual({
      taskKind: "goal",
      start: 6,
      end: 12,
    });
    expect(detectInlineTaskCommand("line1\n/plan line2", 12)).toEqual({
      taskKind: "plan",
      start: 6,
      end: 12,
    });
    expect(detectInlineTaskCommand("光标不能改变/goal ", 12)).toEqual({
      taskKind: "goal",
      start: 6,
      end: 12,
    });
    expect(detectInlineTaskCommand("\uE005/plan ", 7)).toEqual({
      taskKind: "plan",
      start: 1,
      end: 7,
    });
    // Legacy `-mode` suffixes are removed and must NOT trigger task chips!
    expect(detectInlineTaskCommand("/plan-mode ", 11)).toBeNull();
    expect(detectInlineTaskCommand("/goal-mode ", 11)).toBeNull();
    // Must NEVER trigger on URLs or ASCII file paths!
    expect(detectInlineTaskCommand("https://example.com/plan ", 25)).toBeNull();
    expect(detectInlineTaskCommand("src/goal ", 9)).toBeNull();
    expect(detectInlineTaskCommand("hello/plan ", 11)).toBeNull();
  });

  it("converts inline `/plan ` mid-sentence to row-1 col-1 chip with zero caret shift", () => {
    const normalized = normalizeDraftTaskChipInput({
      value: "alpha /plan beta",
      references: [],
      cursor: 12, // right after "/plan " before "beta"
      sessionId: "",
      labels: { plan: "Plan", goal: "Goal" },
    });
    expect(normalized.changed).toBe(true);
    const chip = findLeadingTaskChip(normalized.value, normalized.references);
    expect(chip).not.toBeNull();
    expect(chip?.index).toBe(0);
    expect(chip?.kind).toBe("plan");
    expect(normalized.value.slice(1)).toBe("alpha beta");
    expect(normalized.value.slice(1, normalized.cursor)).toBe("alpha ");
    expect(normalized.value.slice(normalized.cursor)).toBe("beta");
  });

  it("floats a displaced task chip back to index 0 while preserving caret", () => {
    const token = nextChipToken();
    const ref = createFileReference("plan", "Plan", "", { kind: "task", token });
    // User somehow typed "xy" before the chip -> cursor sits at 2 right before the chip
    const fixed = enforceLeadingTaskChipPosition(`xy${token}rest`, [ref], 2);
    expect(fixed.changed).toBe(true);
    expect(fixed.value).toBe(`${token}xyrest`);
    expect(fixed.cursor).toBe(3); // after chip + "xy", right before "rest"
  });

  it("supports Backspace deletion only when caret is collapsed at index 1 immediately after the chip", () => {
    const applied = applyLeadingTaskChip({
      value: "ship it",
      references: [],
      cursor: 0,
      taskKind: "goal",
      label: "Goal",
      sessionId: "",
    });
    expect(canBackspaceLeadingTaskChip(applied.value, applied.references, 1, 1)?.kind).toBe("goal");
    expect(canBackspaceLeadingTaskChip(applied.value, applied.references, 2, 2)).toBeNull();
    expect(canBackspaceLeadingTaskChip(applied.value, applied.references, 1, 3)).toBeNull();
    expect(canBackspaceLeadingTaskChip(applied.value, applied.references, 0, 0)).toBeNull();

    const removedAt1 = removeLeadingTaskChipWithCaret(applied.value, applied.references, 1);
    expect(removedAt1.removed).toBe(true);
    expect(removedAt1.value).toBe("ship it");
    expect(removedAt1.cursor).toBe(0);
    expect(removedAt1.references).toEqual([]);

    // Removing via × or + toggle while caret is mid-text keeps logical caret!
    const removedMid = removeLeadingTaskChipWithCaret(applied.value, applied.references, 5);
    expect(removedMid.value).toBe("ship it");
    expect(removedMid.cursor).toBe(4); // "ship| it"
  });

  it("strips task chip cleanly on submission while keeping other references", () => {
    const fileToken = nextChipToken();
    const fileRef = createFileReference("src/app.ts", "app.ts", "", { kind: "file", token: fileToken });
    const applied = applyLeadingTaskChip({
      value: `review ${fileToken} carefully`,
      references: [fileRef],
      cursor: 6,
      taskKind: "plan",
      label: "Plan",
      sessionId: "",
    });
    const stripped = stripTaskChipFromDraft(applied.value, applied.references);
    expect(stripped.taskKind).toBe("plan");
    expect(stripped.value).toBe(`review ${fileToken} carefully`);
    expect(stripped.references).toEqual([fileRef]);
  });
});

describe("ComposerExpertPicker chip formatting", () => {
  it("clamps Expert names to at most 5 characters and derives single-char avatar initial", () => {
    expect(EXPERT_CHIP_MAX_CHARS).toBe(5);
    expect(formatExpertChipName("安全专家")).toBe("安全专家");
    expect(formatExpertChipName("安全审计专家")).toBe("安全审计专…");
    expect(formatExpertChipName("Rust Reviewer")).toBe("Rust…");
    expect(formatExpertChipName("SecOps")).toBe("SecOp…");
    expect(formatExpertChipName("Alpha")).toBe("Alpha");
    expect(expertAvatarInitial("Rust Reviewer")).toBe("R");
    expect(expertAvatarInitial("安全审计专家")).toBe("安");
    expect(expertAvatarInitial("   ")).toBe("");
  });
});
