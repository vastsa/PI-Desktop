import { describe, expect, it } from "vitest";
import {
  MAX_BROWSER_ELEMENT_MARKUP_CHARS,
  MAX_BROWSER_ELEMENT_NOTE_CHARS,
  browserElementFileName,
  parseBrowserElementAttachment,
} from "./browser-element-attachment.js";

describe("browser element attachment", () => {
  it("accepts the relayed shape and rejects anything else", () => {
    const valid = { sessionId: "session_1-a", markup: "<!-- Picked element -->\n<p>x</p>\n", note: "" };
    expect(parseBrowserElementAttachment(valid)).toEqual(valid);
    expect(parseBrowserElementAttachment({ ...valid, extra: true })).toEqual(valid);
    for (const invalid of [
      null,
      "text",
      { ...valid, sessionId: "../escape" },
      { ...valid, sessionId: "" },
      { ...valid, markup: "" },
      { ...valid, markup: 1 },
      { ...valid, markup: "x".repeat(MAX_BROWSER_ELEMENT_MARKUP_CHARS + 1) },
      { ...valid, note: undefined },
      { ...valid, note: "x".repeat(MAX_BROWSER_ELEMENT_NOTE_CHARS + 1) },
    ]) {
      expect(parseBrowserElementAttachment(invalid)).toBeUndefined();
    }
  });

  it("names the file date_time_label.html in local time", () => {
    expect(browserElementFileName("界面选择", new Date(2026, 0, 2, 3, 4, 5))).toBe("2026-01-02_03-04-05_界面选择.html");
    expect(browserElementFileName("page-selection", new Date(2026, 11, 31, 23, 59, 9)))
      .toBe("2026-12-31_23-59-09_page-selection.html");
  });
});
