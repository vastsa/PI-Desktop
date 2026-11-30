import { describe, expect, it } from "vitest";
import { parseContextCardItems, validateManifest } from "./index.js";

const declaration = { id: "tasks", title: { en: "Tasks", "zh-CN": "任务" }, previewCount: 2, order: -1, onAction: "open" };
const manifest = (groups: unknown, permissions: unknown = ["ui.contextCards"]) => validateManifest({
  id: "test.cards", schemaVersion: 1, name: "Cards", version: "0.1.0", main: "main.js", permissions,
  contributes: { contextCards: groups },
});

describe("context cards", () => {
  it("accepts plain data and localized declarations with only their own permission", () => {
    expect(manifest([declaration]).ok).toBe(true);
    expect(manifest([], []).ok).toBe(true);
    for (const permissions of [[], ["ui.panel", "renderer.extension"], "ui.contextCards"]) {
      expect(manifest([declaration], permissions).ok).toBe(false);
    }
  });
  it("strictly validates declarations and their bounds", () => {
    for (const update of [{ title: " " }, { title: { en: "Hello" } }, { title: "a\nb" },
      { title: "中".repeat(86) }, { title: { ...declaration.title, href: "link" } }, { order: 10_001 },
      { order: 0.1 }, { previewCount: 0 }, { previewCount: 11 }, { onAction: { command: "run" } },
      { html: "<h1>" }, { style: { color: "red" } }, { id: "a/../b" }, { onAction: "a".repeat(65) }]) {
      expect(manifest([{ ...declaration, ...update }]).ok).toBe(false);
    }
    for (const groups of [null, {}, [declaration, declaration], Array.from({ length: 9 }, (_, i) => ({ id: `g${i}`, title: "T" }))]) {
      expect(manifest(groups).ok).toBe(false);
    }
  });
  it("copies valid JSON rows and rejects coercion, accessors and over-budget results", () => {
    const ok = { id: "32:a.b-c", title: "<b>literal</b>", detail: "one\ntwo", status: "completed", onSelect: "show" };
    const [copy] = parseContextCardItems([ok]);
    expect(copy).toEqual(ok);
    expect(copy).not.toBe(ok);
    expect(parseContextCardItems([])).toEqual([]);
    let accessed = false;
    const accessor = { id: "x", get title() { accessed = true; return "x"; } };
    for (const rows of [undefined, {}, new Array(1), [accessor], [ok, ok], [{ ...ok, status: null }], [{ ...ok, status: "pending" }],
      [{ ...ok, detail: undefined }], [{ ...ok, detail: [1] }], [{ ...ok, onSelect: { command: "open" } }],
      [{ ...ok, id: "a/b" }], [{ ...ok, [Symbol()]: true }], [{ ...ok, script: "code" }], [{ ...ok, toJSON: () => ok }],
      [{ ...ok, status: "running", title: "🟢".repeat(65) }], [{ ...ok, detail: "中".repeat(342) }],
      Array.from({ length: 101 }, (_, i) => ({ id: `${i}`, title: "title" })),
      Array.from({ length: 80 }, (_, i) => ({ id: `${i}`, title: "title", detail: "x".repeat(1024) }))]) {
      expect(() => parseContextCardItems(rows)).toThrow("Invalid context card items");
    }
    expect(accessed).toBe(false);
  });
});
