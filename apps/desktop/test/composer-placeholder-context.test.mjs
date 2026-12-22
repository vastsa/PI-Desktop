import { readComposerSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const [composer, composerInput, composerStyles, english, chinese, builtinCommands] =
  await Promise.all([
    readComposerSource(),
    read("../src/features/chat/composer/ComposerInput.tsx"),
    read("../src/styles/composer.css"),
    read("../../../packages/i18n/src/locales/en/index.ts"),
    read("../../../packages/i18n/src/locales/zh-CN/index.ts"),
    read("../electron/main/builtin-commands.ts"),
  ]);

test("composer rotates functional guidance while idle and shows metrics while running", () => {
  assert.match(composer, /useComposerPlaceholder\(/);
  assert.match(composer, /useComposerPlaceholder\(/);
  assert.match(composer, /chat\.placeholderPluginShortcut/);
  assert.match(composer, /chat\.placeholderRuntimeMetrics/);
  assert.match(composer, /composerPlaceholder\.compactIndex/);
  assert.match(composer, /placeholderRotating=\{!isRunning && !revisionPlan\}/);
  assert.match(composerInput, /composer-placeholder-rotation/);
  assert.match(composerInput, /data-placeholder-index/);
});
test("placeholder changes fade without duplicating the native accessible value", () => {
  assert.match(composerStyles, /\.composer-input-stage\s*\{/);
  assert.match(composerStyles, /\.composer-placeholder\s*\{/);
  assert.match(composerStyles, /animation:\s*composer-placeholder-fade-in/);
  assert.match(composerStyles, /@keyframes composer-placeholder-fade-in/);
  assert.match(composerStyles, /opacity:\s*0\s*!important/);
});

test("both shipped locales provide welcome, command, file, and shortcut guidance", () => {
  assert.match(english, /placeholderHint:\s*"Type \/ for commands · @ for files"/);
  assert.match(english, /placeholderHomeHint:\s*"Type \/ for commands · @ for files"/);
  assert.match(english, /placeholderShortcut:\s*"Shift\+Enter for newline · Use Send to submit"/);
  assert.match(chinese, /placeholderHint:\s*"输入 \/ 使用命令 · @ 引用文件"/);
  assert.match(chinese, /placeholderHomeHint:\s*"输入 \/ 使用命令 · @ 引用文件"/);
  assert.match(chinese, /placeholderShortcut:\s*"Shift\+Enter 换行 · 点击发送提交"/);
});

test("the slash hint keeps the core task and session command aliases available", () => {
  for (const alias of ["plan", "goal", "new", "compact", "fast"]) {
    assert.match(builtinCommands, new RegExp(`slash: "${alias}"`), alias);
  }
  for (const removed of ["agent-mode", "ptc-mode", "plan-mode", "goal-mode"]) {
    assert.doesNotMatch(builtinCommands, new RegExp(`slash: "${removed}"`), removed);
  }
});
