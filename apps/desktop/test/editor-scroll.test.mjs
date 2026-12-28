import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const helper = pathToFileURL(
  fileURLToPath(new URL("../src/features/chat/composer/editor-scroll.ts", import.meta.url)),
).href;

test("caret scrolling adjusts both viewport boundaries", () => {
  const script = `
    import assert from "node:assert/strict";
    import { scrollEditorCaretIntoView } from ${JSON.stringify(helper)};
    const rect = (top, bottom) => ({ top, bottom });
    const editor = (bounds, scrollTop = 80) => ({
      clientHeight: bounds.bottom - bounds.top,
      scrollTop,
      getBoundingClientRect: () => bounds,
    });
    const above = editor(rect(100, 240));
    scrollEditorCaretIntoView(above, { getBoundingClientRect: () => rect(68, 88) });
    assert.equal(above.scrollTop, 48);
    const below = editor(rect(100, 240));
    scrollEditorCaretIntoView(below, { getBoundingClientRect: () => rect(232, 260) });
    assert.equal(below.scrollTop, 100);
    const visible = editor(rect(100, 240));
    scrollEditorCaretIntoView(visible, { getBoundingClientRect: () => rect(140, 160) });
    assert.equal(visible.scrollTop, 80);
    const unmeasurable = editor(rect(100, 240));
    scrollEditorCaretIntoView(unmeasurable, { getBoundingClientRect: () => rect(0, 0) });
    assert.equal(unmeasurable.scrollTop, 80);
    const fractional = editor(rect(100, 240));
    scrollEditorCaretIntoView(fractional, { getBoundingClientRect: () => rect(220.25, 240.25) });
    assert.equal(fractional.scrollTop, 81);
  `;
  execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
    stdio: "inherit",
  });
});
