import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const t = (key) => key;
const file = new URL("../src/features/chat/transcript/ResendConfirmDialog.tsx", import.meta.url);
const source = readFileSync(file, "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  fileName: file.pathname,
});
const imports = {
  react: React,
  "react/jsx-runtime": jsxRuntime,
  "react-i18next": { useTranslation: () => ({ t }) },
  "../../../lib/blocking-overlay": { useBlockingOverlay: () => {} },
  "../../../lib/portal-visibility": { portalToBody: (node) => node },
  "../../../components/ui": {
    Button: ({ children, variant, ...props }) =>
      React.createElement("button", { ...props, "data-variant": variant }, children),
    OverlayBackdrop: ({ children, ...props }) =>
      React.createElement("div", props, children),
  },
};
const module = { exports: {} };
new Function("require", "exports", "module", outputText)((id) => {
  assert.ok(Object.hasOwn(imports, id), `unmocked dialog dependency: ${id}`);
  return imports[id];
}, module.exports, module);
const { ResendConfirmDialog } = module.exports;

test("closed confirmation renders nothing and keeps the action untouched", () => {
  let confirmed = 0;
  const html = renderToStaticMarkup(
    React.createElement(ResendConfirmDialog, {
      open: false,
      onConfirm: () => { confirmed += 1; },
      onCancel: () => {},
    }),
  );
  assert.equal(html, "");
  assert.equal(confirmed, 0);
});

test("open confirmation names the permanent loss before confirming", () => {
  const html = renderToStaticMarkup(
    React.createElement(ResendConfirmDialog, {
      open: true,
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /chat\.resendConfirmTitle/);
  assert.match(html, /chat\.resendConfirmBody/);
  assert.match(html, /chat\.resendConfirmAction/);
  assert.match(html, /common\.cancel/);
  // Cancel renders before the destructive confirm and the dialog wires both.
  assert.ok(html.indexOf("common.cancel") < html.indexOf("chat.resendConfirmAction"));
});

test("renderer triggers only dispatch after the confirmation is accepted", () => {
  const messageRow = readFileSync(
    new URL("../src/features/chat/transcript/MessageRow.tsx", import.meta.url),
    "utf8",
  );
  const assistantTurn = readFileSync(
    new URL("../src/features/chat/transcript/AssistantTurn.tsx", import.meta.url),
    "utf8",
  );
  const chatSurface = readFileSync(
    new URL("../src/components/ChatSurface.tsx", import.meta.url),
    "utf8",
  );

  // Edit-resend opens the dialog; only confirmRetryEdit calls editUserMessage.
  assert.match(messageRow, /setConfirmingEdit\(true\)/);
  assert.doesNotMatch(
    messageRow,
    /requestRetryEdit = \(\) => \{[^}]*editUserMessage\(/,
  );
  assert.match(
    messageRow,
    /confirmRetryEdit = async \(\) => \{[\s\S]*?editUserMessage\(message\.id, next, message\.attachments\)/,
  );

  // Regenerate opens the dialog; only confirmRegenerate calls the store action.
  assert.match(assistantTurn, /setConfirmingRegenerate\(true\)/);
  assert.doesNotMatch(
    assistantTurn,
    /onClick=\{\(\) => void retryAssistantMessage/,
  );
  assert.match(
    assistantTurn,
    /confirmRegenerate = \(\) => \{[\s\S]*?retryAssistantMessage\(actionMessage\.id\)/,
  );

  // Error-banner retry opens the dialog; only confirm calls retryLastPrompt.
  assert.match(chatSurface, /setConfirmingRetry\(true\)/);
  assert.doesNotMatch(chatSurface, /onClick=\{\(\) =>\s*void useAppStore\.getState\(\)\.retryLastPrompt\(\)/);
  assert.match(chatSurface, /setConfirmingRetry\(false\);[\s\S]*?retryLastPrompt\(\)/);
});
