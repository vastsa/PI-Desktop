import { describe, expect, it } from "vitest";
import { parseFileLineRange, parseFileLineReference } from "./file-line-reference.js";

describe("file line selection bounds", () => {
  it("accepts a bounded selection at the largest supported line number", () => {
    expect(parseFileLineRange({ start: 2_147_483_646, end: 2_147_483_647, mtimeMs: 1234, size: 24, selectionSha256: "a".repeat(64) }))
      .toEqual({ start: 2_147_483_646, end: 2_147_483_647, mtimeMs: 1234, size: 24, selectionSha256: "a".repeat(64) });
    expect(parseFileLineRange({ start: 85, end: 4084, mtimeMs: 1234, size: 24, selectionSha256: "a".repeat(64) })).toEqual({ start: 85, end: 4084, mtimeMs: 1234, size: 24, selectionSha256: "a".repeat(64) });
  });

  it.each([
    { start: 1, end: 2 },
    { start: 1, end: 2, mtimeMs: NaN, size: 24, selectionSha256: "a".repeat(64) },
    { start: 1, end: 2, mtimeMs: 1234, size: 2 * 1024 * 1024 + 1, selectionSha256: "a".repeat(64) },
    { start: 1, end: 9e15, mtimeMs: 1234, size: 24, selectionSha256: "a".repeat(64) },
    { start: 2_147_483_648, end: 2_147_483_648, mtimeMs: 1234, size: 24, selectionSha256: "a".repeat(64) },
    { start: 85, end: 4085, mtimeMs: 1234, size: 24, selectionSha256: "a".repeat(64) },
    { start: 0, end: 1, mtimeMs: 1234, size: 24, selectionSha256: "a".repeat(64) },
    { start: 2, end: 1, mtimeMs: 1234, size: 24, selectionSha256: "a".repeat(64) },
    { start: 1, end: 1.5, mtimeMs: 1234, size: 24, selectionSha256: "a".repeat(64) },
  ])("rejects an unsupported selection $start:$end without relabelling it", (range) => {
    expect(parseFileLineRange(range)).toBeUndefined();
    expect(parseFileLineReference({ ...range, path: "/project/a.ts", workspace: "/project" })).toBeUndefined();
  });
});
