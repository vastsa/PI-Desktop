import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const LOCALE_IDS = ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "tr", "pt-BR"];

const [store, api] = await Promise.all([
  read("../src/stores/slices/project-slice.ts"),
  read("../src/lib/api.ts"),
]);

const deleteSessionBlock =
  store.match(/deleteSession: async \(id\) => \{[\s\S]*?\n    \},/)?.[0] ?? "";

test("a delete the host did not perform never clears local state", () => {
  assert.ok(deleteSessionBlock, "deleteSession must exist");

  // `invoke` unwraps the IPC envelope, so the payload is the host's answer.
  assert.match(api, /deleteSession: \(id: string\) => invoke<\{ ok: boolean \}>\(/);

  const hostAnswer = deleteSessionBlock.indexOf("result?.ok === false");
  const clear = deleteSessionBlock.indexOf("clearLocalSessionState(");
  assert.ok(hostAnswer >= 0, "the host answer must be inspected");
  assert.ok(clear > hostAnswer, "the host answer must be read before clearing");

  // The refusal path returns before any local purge: otherwise the session
  // vanishes from the sidebar and the project archive while the inventory
  // still holds it, and the next refresh brings it back.
  const between = deleteSessionBlock.slice(hostAnswer, clear);
  assert.match(between, /return;/, "the refusal must return before clearing");

  // Clearing local state before clearing session-scoped readings leaves a
  // deleted id behind in every map the next render reads.
  const cleared = store.match(/function clearLocalSessionState\([\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(cleared, "clearLocalSessionState must exist");
  for (const field of ["transcriptViews", "sessionTodos"]) {
    assert.match(cleared, new RegExp(`${field}: withoutRecordKey\\(state\\.${field}, id\\)`));
  }
});

test("the delete refusal is translated in every shipped locale", async () => {
  for (const locale of LOCALE_IDS) {
    const catalog = await read(`../../../packages/i18n/src/locales/${locale}/index.ts`);
    assert.match(
      catalog,
      /"?sessionDeleteNotPersisted"?: "/,
      `${locale} must translate the delete refusal`,
    );
  }
});
