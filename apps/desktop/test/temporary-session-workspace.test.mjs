import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [chatSurface, en, zh] = await Promise.all([
  read("../src/components/ChatSurface.tsx"),
  read("../../../packages/i18n/src/locales/en/index.ts"),
  read("../../../packages/i18n/src/locales/zh-CN/index.ts"),
]);

const extractChatSection = (source) => {
  const match = source.match(/\n  chat: \{[\s\S]*?\n  \},/);
  assert.ok(match, "expected top-level chat section in locale file");
  return match[0];
};

test("temporary empty home has a distinct session state without project actions", () => {
  assert.match(chatSurface, /activeSessionId[\s\S]*sessions\.find/);
  assert.match(
    chatSurface,
    /const isTemporarySession = Boolean\([\s\S]*!activeSession\.projectPath\?\.trim\(\)/,
  );
  assert.match(chatSurface, /data-home-session-kind/);
  assert.match(chatSurface, /t\("chat\.emptyTitleTemporaryScoped"/);
  assert.doesNotMatch(
    chatSurface,
    /empty-hero-subtitle|emptySubtitle(?:Temporary)?/,
  );
  assert.match(
    chatSurface,
    /heroProject \? \([\s\S]*?\) : isTemporarySession \? \([\s\S]*?temporaryTitleParts/,
  );
  const enChat = extractChatSection(en);
  const zhChat = extractChatSection(zh);
  assert.match(enChat, /emptyTitleTemporary:/);
  assert.doesNotMatch(enChat, /emptySubtitle(?:Temporary)?:/);
  assert.match(zhChat, /emptyTitleTemporary:/);
  assert.doesNotMatch(zhChat, /emptySubtitle(?:Temporary)?:/);
});
